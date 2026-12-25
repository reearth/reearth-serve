package main

import (
	"context"
	"errors"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

var errInjected = errors.New("injected storage failure")

func isManifestChunk(key string) bool { return strings.Contains(key, "/_manifest_chunks/") }

// The cleanup cron reads a higher file count as progress and gives the job its
// retries back, so runs that repeat the same entries must not raise it.
func TestStoredEntriesAboveTheResumeIndexAreNotCounted(t *testing.T) {
	const entries, stoppedRuns = 152, 3
	names := entryNames(entries)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", names))
	cfg.WorkerAPIURL = ts.URL
	cfg.MaxConcurrency = 2

	for range stoppedRuns {
		ctx, stop := context.WithCancel(context.Background())
		storage.onPut = func(ctx context.Context, name string) error {
			switch name {
			case names[0]:
				<-ctx.Done()
			case names[entries-1]:
				stop()
			}
			return ctx.Err()
		}
		if err := NewExtractionWorker(storage, cfg).Run(ctx); !errors.Is(err, context.Canceled) {
			t.Fatalf("Run error = %v, want context.Canceled", err)
		}
	}
	if got := len(storage.checkpoints); got != stoppedRuns {
		t.Fatalf("%d checkpoints from %d stopped runs", got, stoppedRuns)
	}
	for _, cp := range storage.checkpoints {
		if cp.LastProcessedIndex != -1 || cp.ProcessedCount != 0 || cp.ProcessedBytes != 0 {
			t.Errorf("checkpoint at index %d has %d files and %d bytes, want none below the resume index",
				cp.LastProcessedIndex, cp.ProcessedCount, cp.ProcessedBytes)
		}
	}
	for _, body := range srv.bodies {
		if n, ok := body["fileCount"]; ok {
			t.Errorf("status reported %v files although entry 0 never finished", n)
		}
	}

	storage.onPut = nil
	if err := NewExtractionWorker(storage, cfg).Run(context.Background()); err != nil {
		t.Fatalf("resumed Run: %v", err)
	}
	last := srv.last()
	if n, _ := last["fileCount"].(float64); n != entries {
		t.Errorf("completed with %v files, want %d", n, entries)
	}
	if n, _ := last["extractedSize"].(float64); int(n) != entries*len(names[0]) {
		t.Errorf("completed with %v bytes, want %d", n, entries*len(names[0]))
	}
}

func TestNoCheckpointWhenTheManifestChunkIsNotWritten(t *testing.T) {
	names := entryNames(10)
	for _, format := range []string{"zip", "tar"} {
		t.Run(format, func(t *testing.T) {
			srv := &statusServer{}
			ts := httptest.NewServer(srv)
			defer ts.Close()
			storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
			cfg := storeArchive(t, storage, format, buildArchive(t, format, names))
			cfg.WorkerAPIURL = ts.URL
			cfg.MaxConcurrency = 1
			clock := &fakeClock{}
			storage.onPut = func(context.Context, string) error {
				clock.advance(statusUpdateInterval)
				return nil
			}
			storage.onAccess = func(key string) error {
				if isManifestChunk(key) {
					return errInjected
				}
				return nil
			}

			if err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background()); !errors.Is(err, errInjected) {
				t.Fatalf("first Run error = %v, want the injected failure", err)
			}
			const beforeExtraction = 2
			if got := len(srv.statuses()) - beforeExtraction; got < 1 {
				t.Error("no status update while the manifest could not be written")
			}
			for _, body := range srv.bodies {
				if n, ok := body["fileCount"]; ok {
					t.Errorf("status reported %v files that no checkpoint holds", n)
				}
			}

			storage.onAccess = nil
			if err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background()); err != nil {
				t.Fatalf("resumed Run: %v", err)
			}
			if got := len(readManifest(t, storage.MemoryStorage, "A")); got != len(names) {
				t.Errorf("manifest has %d entries, want %d", got, len(names))
			}
		})
	}
}

func TestCountsAreReportedOnlyOnceSaved(t *testing.T) {
	names := entryNames(10)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", names))
	cfg.WorkerAPIURL = ts.URL
	cfg.MaxConcurrency = 1
	clock := &fakeClock{}
	down := false
	storage.onPut = func(context.Context, string) error {
		down = true
		clock.advance(statusUpdateInterval)
		return nil
	}
	storage.onAccess = func(key string) error {
		if down && strings.HasSuffix(key, "/_checkpoint.json") {
			return errInjected
		}
		return nil
	}
	if err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background()); !errors.Is(err, errInjected) {
		t.Fatalf("Run error = %v, want the injected failure", err)
	}
	for _, body := range srv.bodies {
		if n, ok := body["fileCount"]; ok {
			t.Errorf("status reported %v files that no checkpoint holds", n)
		}
	}
}

func TestStalledManifestWriteIsNotRepeatedAtOnce(t *testing.T) {
	const entries = 97
	names := entryNames(entries)
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", names))
	cfg.MaxConcurrency = 1
	clock := &fakeClock{}
	storage.onPut = func(_ context.Context, name string) error {
		if name == names[0] {
			clock.advance(statusUpdateInterval)
			return nil
		}
		return errInjected
	}
	stalls := 0
	storage.onAccess = func(key string) error {
		if isManifestChunk(key) {
			stalls++
			clock.advance(3 * statusUpdateInterval)
			return errInjected
		}
		return nil
	}

	if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background()); !errors.Is(err, errInjected) {
		t.Fatalf("Run error = %v, want the injected failure", err)
	}
	const atCheckpoint, atEnd = 1, 1
	if stalls != atCheckpoint+atEnd {
		t.Errorf("manifest chunk written %d times, want %d", stalls, atCheckpoint+atEnd)
	}
}

// The status update is what tells the cleanup cron that the run is alive.
func TestStatusIsUpdatedWhileEntriesFail(t *testing.T) {
	const entries, perUpload = 60, 20 * time.Second
	for _, format := range []string{"zip", "tar"} {
		t.Run(format, func(t *testing.T) {
			srv := &statusServer{}
			ts := httptest.NewServer(srv)
			defer ts.Close()
			storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
			cfg := storeArchive(t, storage, format, buildArchive(t, format, entryNames(entries)))
			cfg.WorkerAPIURL = ts.URL
			cfg.MaxConcurrency = 1
			clock := &fakeClock{}
			storage.onPut = func(context.Context, string) error {
				clock.advance(perUpload)
				return errInjected
			}
			if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background()); !errors.Is(err, errNothingStored) {
				t.Fatalf("Run error = %v, want that nothing was stored", err)
			}
			const beforeExtraction = 2
			want := int(entries * perUpload / (statusUpdateInterval + perUpload))
			if got := len(srv.statuses()) - beforeExtraction; got < want {
				t.Errorf("%d status updates while entries failed, want at least %d", got, want)
			}
		})
	}
}

func TestCheckpointsReportTheFilesSoFar(t *testing.T) {
	const entries = 5
	for _, format := range []string{"zip", "tar"} {
		t.Run(format, func(t *testing.T) {
			srv := &statusServer{}
			ts := httptest.NewServer(srv)
			defer ts.Close()
			storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
			cfg := storeArchive(t, storage, format, buildArchive(t, format, entryNames(entries)))
			cfg.WorkerAPIURL = ts.URL
			cfg.MaxConcurrency = 1
			clock := &fakeClock{}
			storage.onPut = func(context.Context, string) error {
				clock.advance(statusUpdateInterval)
				return nil
			}
			if err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background()); err != nil {
				t.Fatalf("Run: %v", err)
			}
			var got []float64
			for _, body := range srv.bodies {
				if n, ok := body["fileCount"].(float64); ok && body["status"] == "running" {
					got = append(got, n)
				}
			}
			if want := []float64{1, 2, 3, 4, 5}; !slices.Equal(got, want) {
				t.Errorf("running updates reported %v files, want %v", got, want)
			}
		})
	}
}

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
	storage.onAccess = func(key string) error {
		if !strings.HasSuffix(key, "/_entry_list.jsonl") {
			return nil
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
