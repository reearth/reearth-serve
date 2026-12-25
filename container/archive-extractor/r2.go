package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awshttp "github.com/aws/aws-sdk-go-v2/aws/transport/http"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	smithy "github.com/aws/smithy-go"
	smithyhttp "github.com/aws/smithy-go/transport/http"
)

// isS3NotFound reports whether err represents a missing S3/R2 object.
// NoSuchKey covers GET on a missing key; NotFound covers HEAD (which
// doesn't carry a typed error). Anything else — 5xx, throttling, network
// failures — returns false so the caller can distinguish transient faults.
func isS3NotFound(err error) bool {
	if err == nil {
		return false
	}
	var nsk *types.NoSuchKey
	if errors.As(err, &nsk) {
		return true
	}
	var nf *types.NotFound
	if errors.As(err, &nf) {
		return true
	}
	var apiErr smithy.APIError
	if errors.As(err, &apiErr) {
		if apiErr.ErrorCode() == "NoSuchKey" || apiErr.ErrorCode() == "NotFound" {
			return true
		}
	}
	var httpErr *smithyhttp.ResponseError
	if errors.As(err, &httpErr) && httpErr.HTTPStatusCode() == http.StatusNotFound {
		return true
	}
	return false
}

// Verify R2Client implements both ObjectStorage and ReaderAtStorage.
var (
	_ ObjectStorage   = (*R2Client)(nil)
	_ ReaderAtStorage = (*R2Client)(nil)
)

// R2Client wraps the S3-compatible API for Cloudflare R2.
type R2Client struct {
	client *s3.Client
	bucket string
	// Without TLS the SDK signs the hash of a body, so it has to read it twice.
	plainHTTP bool
}

// R2Config holds the configuration for connecting to an S3-compatible object
// store (R2 in production, but MinIO/S3/GCS work the same way).
type R2Config struct {
	Endpoint        string
	AccessKeyID     string
	SecretAccessKey string
	// SessionToken belongs to temporary keys; empty for a lasting key.
	SessionToken string
	Bucket       string
	// Region is the signing region; empty means "auto" (what R2 expects).
	Region string
	// PathStyle addresses buckets as <endpoint>/<bucket> instead of using a
	// virtual host. R2 and MinIO want this on.
	PathStyle bool
}

// NewR2Client creates a new R2 client using S3-compatible API.
func NewR2Client(ctx context.Context, cfg R2Config) (*R2Client, error) {
	region := cfg.Region
	if region == "" {
		region = defaultRegion
	}
	awsCfg, err := config.LoadDefaultConfig(ctx,
		config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(
			cfg.AccessKeyID, cfg.SecretAccessKey, cfg.SessionToken,
		)),
		config.WithRegion(region),
		config.WithHTTPClient(stallTimeoutHTTPClient()),
	)
	if err != nil {
		return nil, fmt.Errorf("failed to load AWS config: %w", err)
	}

	endpoint := cfg.Endpoint
	client := s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		o.BaseEndpoint = &endpoint
		o.UsePathStyle = cfg.PathStyle
		// Disable CRC32 checksum — R2 does not support AWS SDK v2's default checksum validation
		o.RequestChecksumCalculation = aws.RequestChecksumCalculationWhenRequired
		o.ResponseChecksumValidation = aws.ResponseChecksumValidationWhenRequired
	})

	return &R2Client{client: client, bucket: cfg.Bucket, plainHTTP: strings.HasPrefix(cfg.Endpoint, "http://")}, nil
}

// objectStoreStallTimeout bounds how long any single object-store connection
// may go without moving a byte. Extraction runs for hours under a deadline-less
// context, so an overall timeout cannot work; without this a connection that
// stalls mid-body blocks its goroutine forever, checkpoints stop, and the job
// sits in `extracting` until the cron's stuck-job threshold.
const objectStoreStallTimeout = 2 * time.Minute

func stallTimeoutHTTPClient() *awshttp.BuildableClient {
	dialer := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}
	return awshttp.NewBuildableClient().WithTransportOptions(func(tr *http.Transport) {
		// Pin HTTP/1.1 so each connection carries one request. Over HTTP/2 the
		// parallel uploads would share a connection, and one stalled stream
		// would go unnoticed while the others keep it busy.
		tr.ForceAttemptHTTP2 = false
		tr.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
		tr.ResponseHeaderTimeout = objectStoreStallTimeout
		tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			conn, err := dialer.DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			return &stallTimeoutConn{Conn: conn, timeout: objectStoreStallTimeout}, nil
		}
	})
}

// stallTimeoutConn pushes the connection deadline forward on every read and
// write, so it only fires when no progress is made for `timeout`. It sets both
// directions at once: the transport's response reader blocks for the whole of a
// long upload, and the writes must keep extending that pending read.
type stallTimeoutConn struct {
	net.Conn
	timeout time.Duration
}

func (c *stallTimeoutConn) Read(b []byte) (int, error) {
	_ = c.SetDeadline(time.Now().Add(c.timeout))
	return c.Conn.Read(b)
}

func (c *stallTimeoutConn) Write(b []byte) (int, error) {
	_ = c.SetDeadline(time.Now().Add(c.timeout))
	return c.Conn.Write(b)
}

func (r *R2Client) GetObject(ctx context.Context, key string) (io.ReadCloser, error) {
	out, err := r.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: &r.bucket,
		Key:    &key,
	})
	if err != nil {
		if isS3NotFound(err) {
			return nil, fmt.Errorf("get object %s: %w", key, ErrObjectNotFound)
		}
		return nil, fmt.Errorf("failed to get object %s: %w", key, err)
	}
	return newObjectBody(out), nil
}

func (r *R2Client) GetObjectRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error) {
	rangeHeader := fmt.Sprintf("bytes=%d-%d", offset, offset+length-1)
	out, err := r.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: &r.bucket,
		Key:    &key,
		Range:  &rangeHeader,
	})
	if err != nil {
		if httpErr := (*smithyhttp.ResponseError)(nil); errors.As(err, &httpErr) && httpErr.HTTPStatusCode() == http.StatusRequestedRangeNotSatisfiable {
			err = errors.Join(errRangeNotServed, err)
		}
		return nil, fmt.Errorf("failed to get object range %s [%d-%d]: %w", key, offset, offset+length-1, err)
	}
	// A store that ignores the range sends the object from its beginning.
	if offset > 0 && !strings.HasPrefix(aws.ToString(out.ContentRange), fmt.Sprintf("bytes %d-", offset)) {
		_ = out.Body.Close()
		return nil, fmt.Errorf("object range %s [%d-%d]: %w", key, offset, offset+length-1, errRangeNotServed)
	}
	return newObjectBody(out), nil
}

// objectBody is a body that knows which version of the object it reads.
type objectBody struct {
	io.ReadCloser
	info objectInfo
}

func (b objectBody) objectInfo() objectInfo { return b.info }

func newObjectBody(out *s3.GetObjectOutput) objectBody {
	info := objectInfo{size: -1, etag: aws.ToString(out.ETag)}
	if out.ContentLength != nil {
		info.size = *out.ContentLength
	}
	// A ranged read reports "bytes first-last/size".
	if _, size, ok := strings.Cut(aws.ToString(out.ContentRange), "/"); ok {
		info.size = -1
		if n, err := strconv.ParseInt(size, 10, 64); err == nil {
			info.size = n
		}
	}
	return objectBody{ReadCloser: out.Body, info: info}
}

func (r *R2Client) HeadObject(ctx context.Context, key string) (int64, error) {
	out, err := r.client.HeadObject(ctx, &s3.HeadObjectInput{
		Bucket: &r.bucket,
		Key:    &key,
	})
	if err != nil {
		if isS3NotFound(err) {
			return 0, fmt.Errorf("head object %s: %w", key, ErrObjectNotFound)
		}
		return 0, fmt.Errorf("failed to head object %s: %w", key, err)
	}
	if out.ContentLength == nil {
		return 0, fmt.Errorf("content length is nil for %s", key)
	}
	return *out.ContentLength, nil
}

func (r *R2Client) PutObject(ctx context.Context, key string, body io.Reader, contentLength int64, contentType string, opts *PutOptions) error {
	if contentLength < 0 {
		return r.putObjectMultipart(ctx, key, body, contentLength, contentType, opts)
	}
	if _, seekable := body.(io.Seeker); r.plainHTTP && !seekable {
		// One byte more than declared, to notice a body that is too long.
		body = io.LimitReader(body, contentLength+1)
		if contentLength > multipartPartSize {
			return r.putObjectMultipart(ctx, key, body, contentLength, contentType, opts)
		}
		buf := bytes.NewBuffer(make([]byte, 0, contentLength+bytes.MinRead))
		n, err := io.Copy(buf, body)
		if err != nil {
			return fmt.Errorf("failed to read body for %s: %w", key, err)
		}
		if n != contentLength {
			return errBodyLength(key, contentLength)
		}
		body = bytes.NewReader(buf.Bytes())
	}

	input := &s3.PutObjectInput{
		Bucket:        &r.bucket,
		Key:           &key,
		Body:          body,
		ContentType:   &contentType,
		ContentLength: &contentLength,
	}
	if opts != nil && opts.ContentEncoding != "" {
		input.ContentEncoding = &opts.ContentEncoding
	}
	input.Metadata = opts.metadata()
	if _, err := r.client.PutObject(ctx, input); err != nil {
		return fmt.Errorf("failed to put object %s: %w", key, err)
	}
	return nil
}

func errBodyLength(key string, contentLength int64) error {
	return fmt.Errorf("body for %s is not the declared %d bytes", key, contentLength)
}

// metadata holds what file delivery needs to answer a byte range of a file that
// is stored compressed. The name is a stored format, which the core reads too.
func (o *PutOptions) metadata() map[string]string {
	if o == nil || o.OriginalSize <= 0 {
		return nil
	}
	return map[string]string{"original-size": strconv.FormatInt(o.OriginalSize, 10)}
}

const (
	multipartPartSize = 10 * 1024 * 1024 // 10MB per part
	maxMultipartParts = 10_000           // the most R2 and S3 accept
)

// putObjectMultipart uploads body in parts. A negative contentLength means that
// the length is not known.
func (r *R2Client) putObjectMultipart(ctx context.Context, key string, body io.Reader, contentLength int64, contentType string, opts *PutOptions) error {
	createInput := &s3.CreateMultipartUploadInput{
		Bucket:      &r.bucket,
		Key:         &key,
		ContentType: &contentType,
	}
	if opts != nil && opts.ContentEncoding != "" {
		createInput.ContentEncoding = &opts.ContentEncoding
	}
	createInput.Metadata = opts.metadata()
	createOut, err := r.client.CreateMultipartUpload(ctx, createInput)
	if err != nil {
		return fmt.Errorf("failed to create multipart upload for %s: %w", key, err)
	}
	uploadID := createOut.UploadId

	var completedParts []types.CompletedPart
	partNumber := int32(1)
	total := int64(0)

	// Read the next part into a Buffer that grows with actual content rather
	// than pre-allocating multipartPartSize per call. Phase B fans out up to
	// MaxConcurrency goroutines and each previously held a fixed 10 MiB buffer
	// regardless of payload size, so 48 × 10 MiB > the 256 MiB container limit
	// and the runtime OOM-killed the extractor before it could log anything —
	// the job stayed in `extracting` with fileCount=0 forever.
	for {
		var buf bytes.Buffer
		n, copyErr := io.CopyN(&buf, body, multipartPartSize)
		if copyErr != nil && copyErr != io.EOF {
			_ = r.abortMultipartUpload(ctx, key, uploadID)
			return fmt.Errorf("failed to read body for %s: %w", key, copyErr)
		}
		total += n
		if n > 0 {
			// Take a fresh address per iteration. Reusing &partNumber across
			// loop iterations would let `partNumber++` below mutate every
			// CompletedPart we have already appended, causing R2 to see only
			// the final value (e.g. "part N+1") on CompleteMultipartUpload
			// and reject the request with InvalidPart.
			pn := partNumber
			partLen := n
			uploadOut, err := r.client.UploadPart(ctx, &s3.UploadPartInput{
				Bucket:        &r.bucket,
				Key:           &key,
				UploadId:      uploadID,
				PartNumber:    &pn,
				Body:          bytes.NewReader(buf.Bytes()),
				ContentLength: &partLen,
			})
			if err != nil {
				_ = r.abortMultipartUpload(ctx, key, uploadID)
				return fmt.Errorf("failed to upload part %d for %s: %w", partNumber, key, err)
			}
			completedParts = append(completedParts, types.CompletedPart{
				PartNumber: &pn,
				ETag:       uploadOut.ETag,
			})
			partNumber++
		}
		if copyErr == io.EOF || n < multipartPartSize {
			break
		}
	}

	if contentLength >= 0 && total != contentLength {
		_ = r.abortMultipartUpload(ctx, key, uploadID)
		return errBodyLength(key, contentLength)
	}

	if len(completedParts) == 0 {
		// Empty body — abort multipart and do a regular zero-length PUT
		_ = r.abortMultipartUpload(ctx, key, uploadID)
		zero := int64(0)
		_, err := r.client.PutObject(ctx, &s3.PutObjectInput{
			Bucket:        &r.bucket,
			Key:           &key,
			Body:          bytes.NewReader(nil),
			ContentType:   &contentType,
			ContentLength: &zero,
		})
		return err
	}

	_, err = r.client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{
		Bucket:   &r.bucket,
		Key:      &key,
		UploadId: uploadID,
		MultipartUpload: &types.CompletedMultipartUpload{
			Parts: completedParts,
		},
	})
	if err != nil {
		return fmt.Errorf("failed to complete multipart upload for %s: %w", key, err)
	}
	return nil
}

func (r *R2Client) abortMultipartUpload(ctx context.Context, key string, uploadID *string) error {
	_, err := r.client.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{
		Bucket:   &r.bucket,
		Key:      &key,
		UploadId: uploadID,
	})
	return err
}

func (r *R2Client) DeleteObject(ctx context.Context, key string) error {
	if _, err := r.client.DeleteObject(ctx, &s3.DeleteObjectInput{
		Bucket: &r.bucket,
		Key:    &key,
	}); err != nil {
		return fmt.Errorf("failed to delete object %s: %w", key, err)
	}
	return nil
}

// NewReaderAt creates an io.ReaderAt for the given key using Range requests.
func (r *R2Client) NewReaderAt(ctx context.Context, key string) (io.ReaderAt, error) {
	return &R2ReaderAt{
		client: r.client,
		bucket: r.bucket,
		key:    key,
		ctx:    ctx,
	}, nil
}
