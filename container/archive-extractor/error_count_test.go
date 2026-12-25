package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func assertJobError(t *testing.T, srv *statusServer, failed, total int, first string) {
	t.Helper()
	want := fmt.Sprintf("%d of %d entries failed to extract; first: %s", failed, total, first)
	if msg := lastJobError(srv); !strings.HasPrefix(msg, want) {
		t.Errorf("job error = %q, want prefix %q", msg, want)
	}
}

func TestErrorsPastTheKeptListAreCountedOnceOnResume(t *testing.T) {
	const entries, unfinished = 400, 200
	captureLog(t)
	names := entryNames(entries)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", names))
	cfg.WorkerAPIURL = ts.URL
	cfg.MaxConcurrency = 2

	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	clock := &fakeClock{}
	storage.onPut = func(ctx context.Context, name string) error {
		clock.advance(statusUpdateInterval)
		switch name {
		case names[unfinished]:
			<-ctx.Done()
		case names[entries-1]:
			stop()
		}
		return errInjected
	}
	if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("first Run error = %v, want context.Canceled", err)
	}
	saved := storage.checkpoints[len(storage.checkpoints)-1]
	if saved.LastProcessedIndex != unfinished-1 || saved.ErrorCount != unfinished || len(saved.Errors) != 100 {
		t.Fatalf("checkpoint at %d counts %d errors and keeps %d, want %d, %d and 100",
			saved.LastProcessedIndex, saved.ErrorCount, len(saved.Errors), unfinished-1, unfinished)
	}

	storage.onPut = func(_ context.Context, name string) error {
		if name == names[entries-1] {
			return nil
		}
		return errInjected
	}
	if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background()); err != nil {
		t.Fatalf("resumed Run: %v", err)
	}
	assertJobError(t, srv, entries-1, entries, names[0])
}

// Older checkpoints hold every error, in the order of completion, with no count.
func TestResumeFromACheckpointWithoutAnErrorCount(t *testing.T) {
	const entries, resumeIndex, failedBelow, failedAbove = 400, 199, 150, 150
	names := entryNames(entries)
	for _, format := range []string{"zip", "tar"} {
		t.Run(format, func(t *testing.T) {
			captureLog(t)
			srv := &statusServer{}
			ts := httptest.NewServer(srv)
			defer ts.Close()
			storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
			cfg := storeArchive(t, storage, format, buildArchive(t, format, names))
			cfg.WorkerAPIURL = ts.URL

			ctx, stop := context.WithCancel(context.Background())
			defer stop()
			storage.onPut = func(ctx context.Context, _ string) error {
				stop()
				return ctx.Err()
			}
			clock := &fakeClock{}
			if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(ctx); !errors.Is(err, context.Canceled) {
				t.Fatalf("first Run error = %v, want context.Canceled", err)
			}

			var errs []EntryError
			for i := range failedBelow {
				errs = append(errs, EntryError{Index: i, Path: names[i], Error: "boom"})
			}
			for i := range failedAbove {
				errs = append(errs, EntryError{Index: resumeIndex + 1 + i, Path: names[resumeIndex+1+i], Error: "boom"})
			}
			slices.Reverse(errs)
			failedInTwoRuns := errs[len(errs)-1]
			errs = append(errs, failedInTwoRuns)
			old, err := json.Marshal(map[string]any{
				"phase": "extracting", "lastProcessedIndex": resumeIndex, "totalEntries": entries,
				"processedCount": resumeIndex + 1 - failedBelow, "errors": errs,
			})
			if err != nil {
				t.Fatal(err)
			}
			key := cfg.keyRoot() + "/_archive/_checkpoint.json"
			if err := storage.PutObject(context.Background(), key, bytes.NewReader(old), int64(len(old)), "", nil); err != nil {
				t.Fatal(err)
			}

			storage.onPut = func(context.Context, string) error { return errInjected }
			if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background()); err != nil {
				t.Fatalf("resumed Run: %v", err)
			}
			assertJobError(t, srv, failedBelow+entries-resumeIndex-1, entries, names[0])
		})
	}
}

func TestFirstErrorIsTheLowestEntryNotTheEarliestFailure(t *testing.T) {
	const entries = 150
	captureLog(t)
	names := entryNames(entries)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", names))
	cfg.WorkerAPIURL = ts.URL
	cfg.MaxConcurrency = 2
	// Every earlier entry has settled by then, because the only other slot is
	// taken by entry 0.
	lastStarted := make(chan struct{})
	storage.onPut = func(_ context.Context, name string) error {
		switch name {
		case names[0]:
			<-lastStarted
		case names[entries-1]:
			select {
			case <-lastStarted:
			default:
				close(lastStarted)
			}
			return nil
		}
		return errInjected
	}
	clock := &fakeClock{}
	if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background()); err != nil {
		t.Fatalf("Run: %v", err)
	}
	assertJobError(t, srv, entries-1, entries, names[0])
}

// A checkpoint is written while other entries go on failing.
func TestTakenCheckpointDoesNotChangeWithLaterErrors(t *testing.T) {
	ctx := context.Background()
	w := NewExtractionWorker(NewMemoryStorage(), ExtractionConfig{AssetID: "A"})
	p := newRunProgress(w, &JobCheckpoint{LastProcessedIndex: -1}, false)
	// Five errors leave spare room in the slice, so the next one is inserted in place.
	for i := 6; i > 1; i-- {
		if err := p.failed(ctx, EntryError{Index: i}, errInjected); err != nil {
			t.Fatal(err)
		}
	}
	taken, _ := p.takeCheckpoint(ctx, true)
	before := slices.Clone(taken.Errors)
	if err := p.failed(ctx, EntryError{Index: 1}, errInjected); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(taken.Errors, before) {
		t.Errorf("taken checkpoint changed from %v to %v", before, taken.Errors)
	}
}

func TestSupersededEntryAdvancesTheResumeIndex(t *testing.T) {
	names := []string{"a.bin", "a.bin", "b.bin"}
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", names))
	cfg.WorkerAPIURL = ts.URL
	cfg.MaxConcurrency = 1
	clock := &fakeClock{}
	var attempted []string
	storage.onPut = func(_ context.Context, name string) error {
		attempted = append(attempted, name)
		clock.advance(statusUpdateInterval)
		return nil
	}
	if err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background()); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if want := []string{"a.bin", "b.bin"}; !slices.Equal(attempted, want) {
		t.Errorf("uploaded %v, want %v", attempted, want)
	}
	if last := storage.checkpoints[len(storage.checkpoints)-1]; last.LastProcessedIndex != 2 || last.ProcessedCount != 2 || last.ErrorCount != 0 {
		t.Errorf("checkpoint at %d with %d files and %d errors, want 2, 2 and 0", last.LastProcessedIndex, last.ProcessedCount, last.ErrorCount)
	}
}

func TestErrorOfAnEntryStoredByTheNextRunIsDropped(t *testing.T) {
	names := entryNames(10)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", names))
	cfg.WorkerAPIURL = ts.URL
	cfg.MaxConcurrency = 2

	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	clock := &fakeClock{}
	storage.onPut = func(ctx context.Context, name string) error {
		clock.advance(statusUpdateInterval)
		switch name {
		case names[0]:
			<-ctx.Done()
		case names[5]:
			stop()
		}
		return errInjected
	}
	if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("first Run error = %v, want context.Canceled", err)
	}
	if saved := storage.checkpoints[len(storage.checkpoints)-1]; len(saved.Errors) == 0 || saved.ErrorCount != 0 {
		t.Fatalf("checkpoint keeps %d errors and counts %d, want some and 0", len(saved.Errors), saved.ErrorCount)
	}

	storage.onPut = func(_ context.Context, name string) error {
		if name == names[9] {
			return errInjected
		}
		return nil
	}
	if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background()); err != nil {
		t.Fatalf("resumed Run: %v", err)
	}
	assertJobError(t, srv, 1, len(names), names[9])
}
