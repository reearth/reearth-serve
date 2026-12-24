package main

import (
	"archive/zip"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

// s3UploadStorage sends extracted files through the real S3 client over TLS.
type s3UploadStorage struct {
	*checkpointStorage
	client *R2Client
}

func newS3UploadStorage(t *testing.T) s3UploadStorage {
	t.Helper()
	mem := NewMemoryStorage()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.URL.Path, "/bucket/")
		if err := mem.PutObject(r.Context(), key, r.Body, r.ContentLength, r.Header.Get("Content-Type"), nil); err != nil {
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(srv.Close)
	return s3UploadStorage{
		checkpointStorage: &checkpointStorage{MemoryStorage: mem},
		client: &R2Client{bucket: "bucket", client: s3.New(s3.Options{
			BaseEndpoint:               aws.String(srv.URL),
			Region:                     defaultRegion,
			Credentials:                credentials.NewStaticCredentialsProvider("id", "test", ""),
			HTTPClient:                 srv.Client(),
			UsePathStyle:               true,
			RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired,
		})},
	}
}

func (s s3UploadStorage) PutObject(ctx context.Context, key string, body io.Reader, size int64, contentType string, opts *PutOptions) error {
	if strings.Contains(key, "/files/") {
		return s.client.PutObject(ctx, key, body, size, contentType, opts)
	}
	return s.checkpointStorage.PutObject(ctx, key, body, size, contentType, opts)
}

func TestOversizedEntryIsReportedThroughTheS3Client(t *testing.T) {
	for _, tc := range []struct {
		name  string
		entry rawEntry
		want  string
	}{
		{"declared 2048 bytes", deflatedZeros(t, "a.png", 2048, 1<<20), "larger than its declared 2048 bytes"},
		{"declared empty, deflated", deflatedZeros(t, "a.png", 0, 1), "larger than its declared 0 bytes"},
		{"declared empty, stored", rawEntry{name: "a.png", method: zip.Store, data: []byte("x")}, "larger than its declared 0 bytes"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			storage := newS3UploadStorage(t)
			err := runArchive(t, storage, "a", "a.zip", rawZip(t, tc.entry), ExtractionConfig{})
			assertExtracted(t, err, storage.MemoryStorage, "a", 0)
			if errs := entryErrors(storage.checkpointStorage); len(errs) != 1 || !strings.Contains(errs[0], tc.want) {
				t.Errorf("entry errors = %q, want %q", errs, tc.want)
			}
		})
	}
}

func TestEmptyEntryExtractsThroughTheS3Client(t *testing.T) {
	storage := newS3UploadStorage(t)
	archive := rawZip(t, deflatedZeros(t, "a.png", 0, 0), rawEntry{name: "b.png", method: zip.Store}, deflatedZeros(t, "c.png", 2048, 2048))
	err := runArchive(t, storage, "a", "a.zip", archive, ExtractionConfig{})
	assertExtracted(t, err, storage.MemoryStorage, "a", 3)
}
