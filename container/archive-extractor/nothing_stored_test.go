package main

import (
	"context"
	"errors"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
)

// beforeStartingOver is the last checkpoint that still held the failed files.
func beforeStartingOver(t *testing.T, checkpoints []JobCheckpoint) JobCheckpoint {
	t.Helper()
	n := len(checkpoints)
	if n < 2 || checkpoints[n-1].Phase != "entries_listing" || checkpoints[n-1].ErrorCount != 0 {
		t.Fatalf("checkpoints = %+v, want the last one to start over", checkpoints)
	}
	return checkpoints[n-2]
}

func TestNextRunExtractsAnArchiveWhoseUploadsAllFailed(t *testing.T) {
	const entries = 30
	names := entryNames(entries)
	for _, format := range []string{"zip", "tar"} {
		for name, cannotStartOver := range map[string]bool{"checkpoint saved": false, "checkpoint not saved": true} {
			t.Run(format+"/"+name, func(t *testing.T) {
				captureLog(t)
				srv := &statusServer{}
				ts := httptest.NewServer(srv)
				defer ts.Close()
				storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
				cfg := storeArchive(t, storage, format, buildArchive(t, format, names))
				cfg.WorkerAPIURL = ts.URL
				run := func() error {
					return (&fakeClock{}).use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background())
				}

				storage.onPut = func(context.Context, string) error { return errInjected }
				const loaded, listed, completing = 1, 1, 1
				var checkpointAccesses atomic.Int32
				storage.onAccess = func(key string) error {
					if strings.HasSuffix(key, "/_checkpoint.json") && checkpointAccesses.Add(1) > loaded+listed+completing && cannotStartOver {
						return errInjected
					}
					return nil
				}
				if err := run(); !errors.Is(err, errNothingStored) || !strings.Contains(err.Error(), "the first of 30: "+names[0]) {
					t.Fatalf("first Run error = %v, want that nothing was stored", err)
				}
				if got := srv.last()["status"]; got != "running" {
					t.Errorf("last status of the first run = %v, want no completion", got)
				}

				storage.onPut, storage.onAccess = nil, nil
				if cannotStartOver {
					if err := run(); !errors.Is(err, errNothingStored) {
						t.Fatalf("second Run error = %v, want that nothing was stored", err)
					}
				}
				if err := run(); err != nil {
					t.Fatalf("last Run: %v", err)
				}
				last := srv.last()
				if last["status"] != "completed" || last["error"] != nil || last["fileCount"] != float64(entries) {
					t.Errorf("last report = %v, want %d files and no error", last, entries)
				}
				if got := len(readManifest(t, storage.MemoryStorage, "A")); got != entries {
					t.Errorf("manifest has %d entries, want %d", got, entries)
				}
			})
		}
	}
}

func TestCompletionWithLostFilesReportsTheTotal(t *testing.T) {
	names := entryNames(3)
	captureLog(t)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", names))
	cfg.WorkerAPIURL = ts.URL
	storage.onPut = func(_ context.Context, name string) error {
		if name == names[1] {
			return errInjected
		}
		return nil
	}
	if err := (&fakeClock{}).use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	last := srv.last()
	if last["status"] != "completed" || last["fileCount"] != 2.0 || last["failedFiles"] != 1.0 || last["totalFiles"] != 3.0 {
		t.Errorf("last report = %v, want 2 of 3 files and 1 failed", last)
	}
	assertJobError(t, srv, 1, 3, names[1])
}

// "reporting" is what an earlier version left when its completion did not arrive.
func TestStartingOverKeepsTheIndexAndRemovesTheManifest(t *testing.T) {
	ctx := context.Background()
	for _, phase := range []string{"completing", "reporting"} {
		t.Run(phase, func(t *testing.T) {
			captureLog(t)
			storage := NewMemoryStorage()
			cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", entryNames(2)))
			w := NewExtractionWorker(storage, cfg)
			chunk, manifest := "assets/A/_archive/_manifest_chunks/000000.jsonl", "assets/A/_archive/_manifest.jsonl"
			for _, key := range []string{chunk, manifest} {
				if err := storage.PutObject(ctx, key, strings.NewReader(""), 0, "", nil); err != nil {
					t.Fatal(err)
				}
			}
			index := &containerReport{EntryCount: 2}
			if err := w.checkpoint.Save(ctx, &JobCheckpoint{
				Phase: phase, LastProcessedIndex: 1, TotalEntries: 2, ManifestChunksWritten: 1, RetryLimitStops: 3,
				Errors: []EntryError{{Index: 0, Path: "a", Error: "boom"}}, ErrorCount: 2, Container: index, IndexAttempts: 1,
			}); err != nil {
				t.Fatal(err)
			}

			if err := w.Run(ctx); !errors.Is(err, errNothingStored) {
				t.Fatalf("Run error = %v, want that nothing was stored", err)
			}
			cp, err := w.checkpoint.Load(ctx)
			if err != nil {
				t.Fatal(err)
			}
			want := JobCheckpoint{Phase: "entries_listing", LastProcessedIndex: -1, RetryLimitStops: 3, Container: index, IndexAttempts: 1}
			if !reflect.DeepEqual(*cp, want) {
				t.Errorf("checkpoint = %+v, want %+v", *cp, want)
			}
			for _, key := range []string{chunk, manifest} {
				if _, ok := storage.GetData(key); ok {
					t.Errorf("%s is still stored", key)
				}
			}
			if err := NewExtractionWorker(storage, cfg).Run(ctx); err != nil {
				t.Fatalf("next Run: %v", err)
			}
			if got := len(readManifest(t, storage, "A")); got != 2 {
				t.Errorf("manifest has %d entries, want 2", got)
			}
		})
	}
}

func TestArchiveWithoutFilesCompletes(t *testing.T) {
	for name, archive := range map[string][]byte{
		"empty":   buildZipArchive(nil),
		"folders": buildZipArchive(map[string]string{"a/": "", "b/": ""}),
	} {
		t.Run(name, func(t *testing.T) {
			mem := NewMemoryStorage()
			assertExtracted(t, runArchive(t, mem, "a", "a.zip", archive, ExtractionConfig{}), mem, "a", 0)
		})
	}
}
