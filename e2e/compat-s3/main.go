// Command compat-s3 drives Serve's S3 compatibility API (ADR-019) with the AWS
// SDK for Go and the Go CDK, and runs one named scenario. It exits non-zero
// when the scenario's expectation fails.
//
// Environment:
//
//	E2E_ENDPOINT         Serve's apex URL, e.g. http://localhost:8788
//	E2E_S3_ENDPOINT      the endpoint Serve issued the access key for
//	E2E_S3_REGION        its region
//	E2E_S3_BUCKET        the bucket the access key is bound to
//	E2E_S3_KEY_ID        the access key id
//	E2E_S3_SECRET        its secret
//	E2E_S3_VIEWER_ID     (refusals) an access key of the same bucket that may only read
//	E2E_S3_VIEWER_SECRET (refusals) its secret
//	E2E_S3_OTHER_BUCKET  (refusals) an existing bucket of another project
//
// The S3 host is a Host header on the e2e server's port, and its name need not
// resolve: every connection is dialled to E2E_ENDPOINT's address instead. A
// client that asks for https sends its request there in plain text, so the SDK
// signs the way it does over TLS, with the checksum in a trailer.
package main

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/smithy-go"
)

type key struct{ id, secret string }

type config struct {
	server      *url.URL
	endpoint    *url.URL
	region      string
	bucket      string
	key         key
	viewer      key
	otherBucket string
}

var scenarios = map[string]func(context.Context, config) error{
	"objects":   objects,
	"multipart": multipart,
	"presigned": presigned,
	"trailer":   trailer,
	"refusals":  refusals,
	"gocloud":   gocloud,
}

func main() {
	if len(os.Args) != 2 || scenarios[os.Args[1]] == nil {
		fmt.Fprintln(os.Stderr, "usage: compat-s3 <objects|multipart|presigned|trailer|refusals|gocloud>")
		os.Exit(2)
	}
	cfg, err := loadConfig()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	if err := scenarios[os.Args[1]](ctx, cfg); err != nil {
		fmt.Fprintln(os.Stderr, "FAIL:", err)
		os.Exit(1)
	}
}

func loadConfig() (config, error) {
	server, err := url.Parse(os.Getenv("E2E_ENDPOINT"))
	if err != nil {
		return config{}, err
	}
	endpoint, err := url.Parse(os.Getenv("E2E_S3_ENDPOINT"))
	if err != nil {
		return config{}, err
	}
	cfg := config{
		server:      server,
		endpoint:    endpoint,
		region:      os.Getenv("E2E_S3_REGION"),
		bucket:      os.Getenv("E2E_S3_BUCKET"),
		key:         key{os.Getenv("E2E_S3_KEY_ID"), os.Getenv("E2E_S3_SECRET")},
		viewer:      key{os.Getenv("E2E_S3_VIEWER_ID"), os.Getenv("E2E_S3_VIEWER_SECRET")},
		otherBucket: os.Getenv("E2E_S3_OTHER_BUCKET"),
	}
	if server.Host == "" || endpoint.Host == "" || cfg.bucket == "" || cfg.key.id == "" {
		return config{}, errors.New("E2E_ENDPOINT, E2E_S3_ENDPOINT, E2E_S3_BUCKET, E2E_S3_KEY_ID and E2E_S3_SECRET are required")
	}
	return cfg, nil
}

type plaintext struct{ next http.RoundTripper }

func (p plaintext) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.Scheme == "https" {
		req = req.Clone(req.Context())
		req.URL.Scheme = "http"
	}
	return p.next.RoundTrip(req)
}

func (c config) http() *http.Client {
	return &http.Client{Transport: plaintext{&http.Transport{
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, c.server.Host)
		},
		MaxIdleConnsPerHost: 8,
	}}}
}

func (c config) client(k key, opts ...func(*s3.Options)) *s3.Client {
	return s3.New(s3.Options{
		BaseEndpoint: aws.String(c.endpoint.String()),
		Region:       c.region,
		UsePathStyle: true,
		Credentials:  credentials.NewStaticCredentialsProvider(k.id, k.secret, ""),
		HTTPClient:   c.http(),
		// What config.LoadDefaultConfig sets, and s3.New alone does not.
		RequestChecksumCalculation: aws.RequestChecksumCalculationWhenSupported,
		ResponseChecksumValidation: aws.ResponseChecksumValidationWhenSupported,
	}, opts...)
}

func randomBytes(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}

func md5Of(b []byte) string {
	sum := md5.Sum(b)
	return hex.EncodeToString(sum[:])
}

func (c config) read(ctx context.Context, client *s3.Client, name string) ([]byte, *s3.GetObjectOutput, error) {
	out, err := client.GetObject(ctx, &s3.GetObjectInput{Bucket: &c.bucket, Key: &name, ChecksumMode: "ENABLED"})
	if err != nil {
		return nil, nil, fmt.Errorf("get %s: %w", name, err)
	}
	defer func() { _ = out.Body.Close() }()
	body, err := io.ReadAll(out.Body)
	return body, out, err
}

func (c config) expectBody(ctx context.Context, client *s3.Client, name string, want []byte) error {
	got, out, err := c.read(ctx, client, name)
	if err != nil {
		return err
	}
	if !bytes.Equal(got, want) {
		return fmt.Errorf("%s: %d bytes that differ from the %d written", name, len(got), len(want))
	}
	if etag := strings.Trim(aws.ToString(out.ETag), `"`); etag != md5Of(want) {
		return fmt.Errorf("%s: ETag %s is not the MD5 of its bytes", name, etag)
	}
	return nil
}

func expectCode(what string, err error, codes ...string) error {
	var api smithy.APIError
	if !errors.As(err, &api) {
		return fmt.Errorf("%s: want %v, got %v", what, codes, err)
	}
	for _, code := range codes {
		if api.ErrorCode() == code {
			fmt.Printf("%s: %s\n", what, code)
			return nil
		}
	}
	return fmt.Errorf("%s: want %v, got %s: %s", what, codes, api.ErrorCode(), api.ErrorMessage())
}
