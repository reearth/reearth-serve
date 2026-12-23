package main

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func runWithin(t *testing.T, limit time.Duration, w *ExtractionWorker) error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- w.Run(context.Background()) }()
	select {
	case err := <-done:
		return err
	case <-time.After(limit):
		t.Fatalf("Run did not end within %s", limit)
		return nil
	}
}

func TestEntryListThatCannotBeStoredEndsTheRun(t *testing.T) {
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", entryNames(3)))
	uploads := errors.New("uploads are down")
	missing := true
	storage.onAccess = func(key string) error {
		if !strings.HasSuffix(key, "/_entry_list.jsonl") {
			return nil
		}
		if missing {
			missing = false
			return ErrObjectNotFound
		}
		return uploads
	}
	if err := runWithin(t, 5*time.Second, NewExtractionWorker(storage, cfg)); !errors.Is(err, uploads) {
		t.Errorf("Run error = %v, want %v", err, uploads)
	}
}

func TestListingErrorIsReportedOverTheFailedUpload(t *testing.T) {
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	data := buildArchive(t, "tar", entryNames(3))
	cfg := storeArchive(t, storage, "tar", data[:1024+100])
	err := runWithin(t, 5*time.Second, NewExtractionWorker(storage, cfg))
	if err == nil || !strings.Contains(err.Error(), "failed to list entries: failed to read tar header at index 1") {
		t.Errorf("Run error = %v, want the listing error", err)
	}
}
