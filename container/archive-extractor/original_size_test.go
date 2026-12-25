package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

func TestCompressedFilesAreStoredWithTheirOriginalSize(t *testing.T) {
	const size = 5000
	gzipped := PutOptions{ContentEncoding: "gzip", OriginalSize: size}
	stored := rawEntry{name: "stored.json", method: zip.Store, declared: size, data: bytes.Repeat([]byte("a"), size)}
	for _, tc := range []struct {
		filename string
		archive  []byte
		want     map[string]PutOptions
	}{
		{"a.zip", rawZip(t, deflatedZeros(t, "deflated.json", size, size), stored, deflatedZeros(t, "b.png", size, size)),
			map[string]PutOptions{"deflated.json": gzipped, "stored.json": gzipped, "b.png": {}}},
		{"a.tar", zerosTar(t, &tar.Header{Name: "c.json", Size: size}, &tar.Header{Name: "small.json", Size: 10}),
			map[string]PutOptions{"c.json": gzipped, "small.json": {}}},
	} {
		t.Run(tc.filename, func(t *testing.T) {
			storage := NewMemoryStorage()
			assertExtracted(t, runArchive(t, storage, "a", tc.filename, tc.archive, ExtractionConfig{}), storage, "a", len(tc.want))
			for path, want := range tc.want {
				if got := storage.Options("assets/a/files/" + path); got != want {
					t.Errorf("%s stored with %+v, want %+v", path, got, want)
				}
			}
		})
	}
}

func TestStoredEntryShorterThanDeclaredIsNotStored(t *testing.T) {
	storage := &checkpointStorage{MemoryStorage: NewMemoryStorage()}
	short := rawEntry{name: "a.json", method: zip.Store, declared: 4096, data: bytes.Repeat([]byte("a"), 2048)}
	err := runArchive(t, storage, "a", "a.zip", rawZip(t, short), ExtractionConfig{})
	assertExtracted(t, err, storage.MemoryStorage, "a", 0)
	if errs := entryErrors(storage); len(errs) != 1 || !strings.Contains(errs[0], "2048 bytes short of its declared 4096") {
		t.Errorf("entry errors = %q, want the short entry reported", errs)
	}
}

func TestOriginalSizeReachesTheObjectStore(t *testing.T) {
	var mu sync.Mutex
	sizes := map[string]string{}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Has("uploads") || !q.Has("uploadId") {
			mu.Lock()
			sizes[strings.TrimPrefix(r.URL.Path, "/bucket/")] = r.Header.Get("X-Amz-Meta-Original-Size")
			mu.Unlock()
		}
		switch {
		case q.Has("uploads"):
			_, _ = fmt.Fprint(w, "<InitiateMultipartUploadResult><UploadId>1</UploadId></InitiateMultipartUploadResult>")
		case r.Method == http.MethodPost:
			_, _ = fmt.Fprint(w, "<CompleteMultipartUploadResult></CompleteMultipartUploadResult>")
		default:
			w.Header().Set("ETag", `"e"`)
		}
	}))
	t.Cleanup(srv.Close)
	client := &R2Client{bucket: "bucket", client: s3.New(s3.Options{
		BaseEndpoint: aws.String(srv.URL), Region: defaultRegion, HTTPClient: srv.Client(), UsePathStyle: true,
		Credentials:                credentials.NewStaticCredentialsProvider("id", "test", ""),
		RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired,
	})}
	opts := &PutOptions{ContentEncoding: "gzip", OriginalSize: 5000}
	for key, put := range map[string]struct {
		length int64
		opts   *PutOptions
	}{"single": {3, opts}, "parts": {-1, opts}, "plain": {3, nil}} {
		if err := client.PutObject(context.Background(), key, strings.NewReader("abc"), put.length, "text/plain", put.opts); err != nil {
			t.Fatalf("%s: %v", key, err)
		}
	}
	if want := (map[string]string{"single": "5000", "parts": "5000", "plain": ""}); fmt.Sprint(sizes) != fmt.Sprint(want) {
		t.Errorf("original sizes sent = %v, want %v", sizes, want)
	}
}
