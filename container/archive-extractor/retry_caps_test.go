package main

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestCapRefusalWhileExtractingATarIsNotAnEntryFailure(t *testing.T) {
	const byteCap, entryCap = 1000, 3
	const streamCap = byteCap + entryCap*tarOverheadPerEntry
	first := &tar.Header{Name: "first.bin", Size: 1}
	for _, tc := range []struct {
		name, format string
		listed       []byte
		replacement  []byte
	}{
		{"entry over the byte cap", "tar", zerosTar(t, first), zerosTar(t, first,
			&tar.Header{Name: "second.bin", Size: byteCap}, &tar.Header{Name: "third.bin", Size: 1})},
		{"stream cap inside an entry", "tar.gz", zerosTarGz(t, first), zerosTarGz(t, first,
			&tar.Header{Name: "second.bin", Size: byteCap - 1, PAXRecords: map[string]string{"SERVE.pad": strings.Repeat("a", streamCap-3000)}},
			&tar.Header{Name: "third.bin"})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := &statusServer{}
			ts := httptest.NewServer(srv)
			defer ts.Close()
			storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
			cfg := storeArchive(t, storage, tc.format, tc.listed)
			cfg.WorkerAPIURL = ts.URL
			cfg.Limits = ExtractionLimits{MaxTotalBytes: byteCap, MaxEntries: entryCap}
			reads := 0
			storage.onGet = func(key string, body io.ReadCloser) io.ReadCloser {
				if key != cfg.ArchiveKey {
					return body
				}
				if reads++; reads == 1 {
					return body
				}
				return io.NopCloser(bytes.NewReader(tc.replacement))
			}
			clock := &fakeClock{}
			storage.onPut = func(context.Context, string) error {
				clock.advance(statusUpdateInterval)
				return nil
			}

			err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background())
			if !errors.Is(err, errArchiveLimit) || errors.Is(err, errRetryLimitReached) {
				t.Errorf("Run error = %v, want errArchiveLimit alone", err)
			}
			if got := extractedFiles(storage.MemoryStorage, "A"); len(got) != 1 {
				t.Errorf("stored %v, want only the entry before the cap", got)
			}
			if got := len(clock.delays); got != 0 {
				t.Errorf("%d retries, want none", got)
			}
			if len(storage.checkpoints) != 1 {
				t.Fatalf("%d checkpoints, want the one after the first entry", len(storage.checkpoints))
			}
			if cp := storage.checkpoints[0]; cp.LastProcessedIndex != 0 || cp.ErrorCount != 0 || cp.RetryLimitStops != 0 {
				t.Errorf("checkpoint at %d with %d errors and %d stops, want 0, 0 and 0", cp.LastProcessedIndex, cp.ErrorCount, cp.RetryLimitStops)
			}
		})
	}
}

// The failed attempts of a.gml use up most of the allowance, so b.gml finds it
// empty and is denied a retry.
func TestEntryDeniedARetryGetsANewOverageAllowance(t *testing.T) {
	const mib = 1 << 20
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", rawZip(t,
		deflatedZeros(t, "a.gml", 2048, mib),
		deflatedZeros(t, "b.gml", 2048, mib),
	))
	cfg.WorkerAPIURL = ts.URL
	cfg.MaxConcurrency = 1
	cfg.Limits = ExtractionLimits{MaxTotalBytes: 7 * mib / 2}
	clock := &fakeClock{}

	w := clock.use(NewExtractionWorker(storage, cfg))
	w.retryLimit = extractEntryAttempts - 1
	err := w.Run(context.Background())
	if !errors.Is(err, errRetryLimitReached) || !strings.Contains(err.Error(), "MAX_EXTRACTED_BYTES") {
		t.Fatalf("first Run error = %v, want a stop on the used up allowance", err)
	}
	stop := storage.checkpoints[len(storage.checkpoints)-1]
	if stop.LastProcessedIndex != 0 || stop.ErrorCount != 1 || stop.RetryLimitStops != 1 {
		t.Errorf("checkpoint at %d with %d errors and %d stops, want 0, 1 and 1", stop.LastProcessedIndex, stop.ErrorCount, stop.RetryLimitStops)
	}

	w = clock.use(NewExtractionWorker(storage, cfg))
	w.now = func() time.Time {
		clock.advance(statusUpdateInterval)
		return clock.now()
	}
	if err := w.Run(context.Background()); !errors.Is(err, errNothingStored) || !strings.Contains(err.Error(), "the first of 2: a.gml") {
		t.Fatalf("resumed Run error = %v, want both entries to fail", err)
	}
	errs := storage.checkpoints[len(storage.checkpoints)-1].Errors
	if len(errs) != 2 || !strings.Contains(errs[1].Error, "larger than its declared 2048 bytes") {
		t.Errorf("entry errors = %v, want b.gml to fail on its own size", errs)
	}
}

func TestStopMessageCutsLongErrorText(t *testing.T) {
	storage := rejectingStorage{&checkpointStorage{MemoryStorage: NewMemoryStorage()}}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", []string{strings.Repeat("a", 50_000) + ".bin"}))
	w := NewExtractionWorker(storage, cfg)
	w.retryLimit = 0
	err := w.Run(context.Background())
	if !errors.Is(err, errRetryLimitReached) {
		t.Fatalf("Run error = %v, want the retry limit", err)
	}
	if msg := err.Error(); len(msg) > 2*errorTextCap || !strings.HasSuffix(msg, "key too long") {
		t.Errorf("Run error is %d bytes, want at most %d ending in the reason", len(msg), 2*errorTextCap)
	}
}
