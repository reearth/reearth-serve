package main

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// What a store may answer when a hash resumes, through the real S3 client.
func TestVerifyThroughTheS3Client(t *testing.T) {
	first, second := []byte(strings.Join(entryNames(2_000), "")[:10_000]), bytes.Repeat([]byte("b"), 2_000)
	serve := func(w http.ResponseWriter, r *http.Request, data []byte) {
		w.Header().Set("ETag", `"`+sha256Hex(data)+`"`)
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(data))
	}
	// cut sends the first bytes of what it announces and drops the connection.
	cut := func(w http.ResponseWriter, sent int) {
		w.Header().Set("ETag", `"`+sha256Hex(first)+`"`)
		w.Header().Set("Content-Length", "10000")
		_, _ = w.Write(first[:sent])
		_ = http.NewResponseController(w).Flush()
		panic(http.ErrAbortHandler)
	}
	for name, tc := range map[string]struct {
		answer func(w http.ResponseWriter, r *http.Request, request int)
		want   []byte // nil for a failure
	}{
		"replaced by a shorter object": {func(w http.ResponseWriter, r *http.Request, request int) {
			if request == 1 {
				cut(w, 3000)
			}
			serve(w, r, second)
		}, second},
		"the range is ignored once": {func(w http.ResponseWriter, r *http.Request, request int) {
			switch request {
			case 1:
				cut(w, 3000)
			case 2:
				cut(w, 2000)
			}
			serve(w, r, first)
		}, first},
		"the range comes without the size": {func(w http.ResponseWriter, r *http.Request, request int) {
			switch request {
			case 1:
				cut(w, 3000)
			case 2:
				w.Header().Set("ETag", `"`+sha256Hex(first)+`"`)
				w.Header().Set("Content-Range", "bytes 3000-9999/*")
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(first[3000:])
				return
			}
			serve(w, r, first)
		}, first},
		"an empty object": {func(w http.ResponseWriter, r *http.Request, _ int) { serve(w, r, nil) }, []byte{}},
		"no size": {func(w http.ResponseWriter, _ *http.Request, _ int) {
			w.Header().Set("ETag", `"e"`)
			_ = http.NewResponseController(w).Flush()
		}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			requests := 0
			store := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests++
				tc.answer(w, r, requests)
			}))
			defer store.Close()
			client, err := NewR2Client(context.Background(), R2Config{Endpoint: store.URL, AccessKeyID: "id", SecretAccessKey: "test", Bucket: "b", PathStyle: true})
			if err != nil {
				t.Fatal(err)
			}
			srv := &statusServer{}
			ts := httptest.NewServer(srv)
			defer ts.Close()

			err = fastVerifier(client, ts.URL).Run(context.Background())
			last := srv.last()
			if tc.want == nil {
				if err == nil || last["status"] != "failed" || !strings.Contains(err.Error(), "size") {
					t.Errorf("err = %v, last report = %v, want a failure for the missing size", err, last)
				}
				return
			}
			if err != nil || last["status"] != "completed" || last["sha256"] != sha256Hex(tc.want) {
				t.Errorf("err = %v, last report = %v, want the hash of %d bytes", err, last, len(tc.want))
			}
		})
	}
}
