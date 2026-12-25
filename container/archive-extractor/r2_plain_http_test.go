package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

type storedObject struct {
	size                         int64
	contentType, contentEncoding string
}

// s3Stub keeps objects like a store and refuses a body whose hash is not signed.
type s3Stub struct {
	mu      sync.Mutex
	objects map[string]storedObject
	open    map[string]storedObject // multipart uploads that did not end
	parts   int
}

func (s *s3Stub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	defer s.mu.Unlock()
	hash := sha256.Sum256(body)
	if r.Header.Get("X-Amz-Content-Sha256") != hex.EncodeToString(hash[:]) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	key, q := r.URL.Path, r.URL.Query()
	described := storedObject{contentType: r.Header.Get("Content-Type"), contentEncoding: r.Header.Get("Content-Encoding")}
	w.Header().Set("ETag", `"etag"`)
	switch {
	case q.Has("uploads"):
		s.open[key] = described
		_, _ = fmt.Fprint(w, "<InitiateMultipartUploadResult><UploadId>id</UploadId></InitiateMultipartUploadResult>")
	case r.Method == http.MethodPut && q.Has("uploadId"):
		upload := s.open[key]
		upload.size += int64(len(body))
		s.open[key] = upload
		s.parts++
	case r.Method == http.MethodPost:
		s.objects[key] = s.open[key]
		delete(s.open, key)
		_, _ = fmt.Fprint(w, "<CompleteMultipartUploadResult/>")
	case r.Method == http.MethodDelete:
		delete(s.open, key)
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodPut:
		described.size = int64(len(body))
		s.objects[key] = described
	}
}

func plainHTTPClient(t *testing.T) (*R2Client, *s3Stub) {
	t.Helper()
	stub := &s3Stub{objects: map[string]storedObject{}, open: map[string]storedObject{}}
	server := httptest.NewServer(stub)
	t.Cleanup(server.Close)
	client, err := NewR2Client(context.Background(), R2Config{
		Endpoint: server.URL, AccessKeyID: "id", SecretAccessKey: "secret", Bucket: "bucket", PathStyle: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	return client, stub
}

// unseekable is a stream like the ones the archive readers return.
func unseekable(size int64) io.Reader {
	return io.MultiReader(io.LimitReader(zeros{}, size))
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

func TestPlainHTTPUploadsAStream(t *testing.T) {
	for _, size := range []int64{0, 1, multipartPartSize, multipartPartSize + 1, 2*multipartPartSize + 5} {
		client, stub := plainHTTPClient(t)
		err := client.PutObject(context.Background(), "k", unseekable(size), size, "text/css", &PutOptions{ContentEncoding: "gzip"})
		if err != nil {
			t.Fatalf("%d bytes: %v", size, err)
		}
		want := storedObject{size: size, contentType: "text/css", contentEncoding: "gzip"}
		if got := stub.objects["/bucket/k"]; got != want {
			t.Errorf("%d bytes: stored %+v, want %+v", size, got, want)
		}
		if multipart := stub.parts > 0; multipart != (size > multipartPartSize) {
			t.Errorf("%d bytes: multipart = %t", size, multipart)
		}
	}
}

func TestPlainHTTPRefusesAnotherLengthThanDeclared(t *testing.T) {
	for _, declared := range []int64{0, 100, multipartPartSize, multipartPartSize + 1, 3 * multipartPartSize} {
		for _, size := range []int64{declared - 1, declared + 1, declared + multipartPartSize} {
			if size < 0 {
				continue
			}
			client, stub := plainHTTPClient(t)
			if err := client.PutObject(context.Background(), "k", unseekable(size), declared, "text/css", nil); err == nil {
				t.Errorf("declared %d, sent %d: no error", declared, size)
			}
			if len(stub.objects) != 0 || len(stub.open) != 0 {
				t.Errorf("declared %d, sent %d: left objects %v and uploads %v", declared, size, stub.objects, stub.open)
			}
		}
	}
}

func TestPlainHTTPReportsAFailingStream(t *testing.T) {
	broken := errors.New("broken entry")
	for _, declared := range []int64{10, 2 * multipartPartSize} {
		client, stub := plainHTTPClient(t)
		// The error comes with the last declared byte.
		body := io.MultiReader(unseekable(declared), &failingReader{broken})
		if err := client.PutObject(context.Background(), "k", body, declared, "text/css", nil); !errors.Is(err, broken) {
			t.Errorf("declared %d: got %v", declared, err)
		}
		if len(stub.objects) != 0 || len(stub.open) != 0 {
			t.Errorf("declared %d: left objects %v and uploads %v", declared, stub.objects, stub.open)
		}
	}
}

type failingReader struct{ err error }

func (f *failingReader) Read([]byte) (int, error) { return 0, f.err }

func TestPlainHTTPSendsASeekableBodyAsItIs(t *testing.T) {
	client, stub := plainHTTPClient(t)
	body := bytes.NewReader([]byte(strings.Repeat("x", multipartPartSize+1)))
	if err := client.PutObject(context.Background(), "k", body, body.Size(), "text/css", nil); err != nil {
		t.Fatal(err)
	}
	if stub.parts != 0 {
		t.Error("a seekable body was sent in parts")
	}
}
