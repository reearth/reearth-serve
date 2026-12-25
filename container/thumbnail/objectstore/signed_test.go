package objectstore

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

const signature = "0123456789abcdefsignature"

// answering is a store that gives every request one status, with an error
// document that repeats the URL.
func answering(t *testing.T, status int) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(status)
		_, _ = io.WriteString(w, "<Error><Code>NoSuchKey</Code><Message>"+r.URL.String()+"</Message></Error>")
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

func unreachable(t *testing.T) string {
	t.Helper()
	srv := httptest.NewServer(http.NotFoundHandler())
	srv.Close()
	return srv.URL
}

// gets reads a secret key through both ways of reaching the store.
func gets(t *testing.T, endpoint string) map[string]error {
	t.Helper()
	_, signed := SignedURLs{SourceURL: endpoint + "/bkt/secret-key?X-Amz-Signature=" + signature}.Get(context.Background())
	client := s3.New(s3.Options{
		BaseEndpoint: aws.String(endpoint), Region: "auto", UsePathStyle: true, RetryMaxAttempts: 1,
		Credentials: credentials.NewStaticCredentialsProvider("test", "test", ""),
	})
	_, keyed := client.GetObject(context.Background(), &s3.GetObjectInput{Bucket: aws.String("bkt"), Key: aws.String("secret-key")})
	return map[string]error{"signed": signed, "keyed": CleanError(keyed)}
}

func TestOnlyA404IsNotFound(t *testing.T) {
	for status, want := range map[int]bool{404: true, 403: false, 500: false, 503: false} {
		for mode, err := range gets(t, answering(t, status)) {
			if err == nil || errors.Is(err, ErrNotFound) != want {
				t.Errorf("%d %s: error = %v, not found = %v", status, mode, err, !want)
			}
		}
	}
}

func TestErrorsCarryNoKeyURLOrStoreDocument(t *testing.T) {
	for name, endpoint := range map[string]string{
		"404": answering(t, 404), "403": answering(t, 403), "unreachable": unreachable(t),
	} {
		for mode, err := range gets(t, endpoint) {
			if err == nil {
				t.Fatalf("%s %s: no error", name, mode)
			}
			for _, secret := range []string{signature, "X-Amz", "secret-key", "bkt", "<Error>", "http://"} {
				if strings.Contains(err.Error(), secret) {
					t.Errorf("%s %s: %q carries %q", name, mode, err, secret)
				}
			}
		}
	}
}

func TestCleanErrorHidesAnUnknownError(t *testing.T) {
	if CleanError(nil) != nil {
		t.Error("no error became one")
	}
	cause := errors.New("connection refused")
	if got := CleanError(&url.Error{Op: "Get", URL: "https://x/secret-key", Err: cause}); got != cause {
		t.Errorf("error = %v, want the cause alone", got)
	}
	if got := CleanError(errors.New("secret-key")); strings.Contains(got.Error(), "secret-key") {
		t.Errorf("error = %v", got)
	}
}
