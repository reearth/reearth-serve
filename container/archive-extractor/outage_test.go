package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"path"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// These tests run in a synctest bubble, so delays, outages and cron intervals
// take virtual time.

type handlerTransport struct{ http.Handler }

func (h handlerTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec.Result(), nil
}

// testJob starts runs the way the cleanup cron does: retriggerPendingJobs and
// effectiveRetryCount in core/cleanup/handler.ts.
type testJob struct {
	storage    *hookStorage
	cfg        ExtractionConfig
	retryLimit int
	goesOn     bool // when the store refuses uploads
	srv        statusServer
	runErrs    []error
}

const (
	cronInterval   = 10 * time.Minute
	cronMaxRetries = 5
)

// run returns false when the cron gave up.
func (j *testJob) run() bool {
	started := time.Now()
	j.cfg.WorkerAPIURL = "http://worker"
	retries, countAtRetry := 0, 0.0
	for {
		w := NewExtractionWorker(j.storage, j.cfg)
		w.httpClient = &http.Client{Transport: handlerTransport{&j.srv}}
		w.retryLimit = j.retryLimit
		if j.goesOn {
			withoutStop(w)
		}
		err := w.Run(context.Background())
		if err == nil {
			return true
		}
		j.runErrs = append(j.runErrs, err)

		count := j.reportedCount()
		if count > countAtRetry {
			retries = 0
		}
		if retries >= cronMaxRetries {
			return false
		}
		retries, countAtRetry = retries+1, count
		time.Sleep(cronInterval - time.Since(started)%cronInterval)
	}
}

func (j *testJob) reportedCount() float64 {
	j.srv.mu.Lock()
	defer j.srv.mu.Unlock()
	for i := len(j.srv.bodies) - 1; i >= 0; i-- {
		if n, ok := j.srv.bodies[i]["fileCount"].(float64); ok {
			return n
		}
	}
	return 0
}

// lost is the number of failed entries that the completed job reports.
func (j *testJob) lost(t *testing.T, entries int) int {
	t.Helper()
	last := j.srv.last()
	if last["status"] != "completed" {
		t.Fatalf("last status = %v, want completed", last)
	}
	msg, ok := last["error"].(string)
	if !ok {
		return 0
	}
	var lost, total int
	if _, err := fmt.Sscanf(msg, "%d of %d entries failed", &lost, &total); err != nil || total != entries {
		t.Fatalf("completion error = %q", msg)
	}
	return lost
}

func TestArchiveOfBadEntriesCompletesWithItsOneGoodFileAfterTheFourthRun(t *testing.T) {
	const bad, retryLimit = 1000, 200
	captureLog(t)
	synctest.Test(t, func(t *testing.T) {
		storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
		job := &testJob{storage: storage, retryLimit: retryLimit}
		job.cfg = storeArchive(t, storage, "zip", buildUnsupportedZip(t, bad, "z.bin"))
		if !job.run() {
			t.Fatalf("cron gave up after %d runs, last error: %v", len(job.runErrs), job.runErrs[len(job.runErrs)-1])
		}
		if got := len(job.runErrs); got != maxRetryLimitStops {
			t.Errorf("%d runs stopped before the job completed, want %d", got, maxRetryLimitStops)
		}
		for i, err := range job.runErrs {
			if !strings.Contains(err.Error(), "retry limit reached: 200 retries used") {
				t.Errorf("run %d error = %v, want the retry limit", i+1, err)
			}
		}
		if got := job.lost(t, bad+1); got != bad {
			t.Errorf("job reports %d failed entries, want %d", got, bad)
		}
	})
}

// The runs that stop at the retry limit must not use up all runs of the cron, or
// the job never says what is wrong with the files.
func TestArchiveOfBadEntriesFailsOnTheirErrorAfterTheRetryLimit(t *testing.T) {
	const entries, retryLimit = 1000, 200
	captureLog(t)
	synctest.Test(t, func(t *testing.T) {
		storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
		job := &testJob{storage: storage, retryLimit: retryLimit}
		job.cfg = storeArchive(t, storage, "zip", buildUnsupportedZip(t, entries))
		if job.run() {
			t.Fatal("the job completed without a file")
		}
		for i, err := range job.runErrs {
			want := "retry limit reached: 200 retries used"
			if i >= maxRetryLimitStops {
				want = "no file could be extracted; the first of 1000: 00000.bin: extract:"
			}
			if !strings.Contains(err.Error(), want) {
				t.Errorf("run %d error = %v, want %q", i+1, err, want)
			}
		}
		if got := len(job.runErrs); got != cronMaxRetries+1 {
			t.Errorf("%d runs before the cron gave up, want %d", got, cronMaxRetries+1)
		}
	})
}

func TestOutageLosesNoMoreFilesThanUnlimitedRetries(t *testing.T) {
	const entries, request = 30_000, 50 * time.Millisecond
	captureLog(t)
	archive := buildArchive(t, "zip", entryNames(entries))
	uploads := func(key string) bool { return strings.Contains(key, "/files/") }
	wholeStore := func(string) bool { return true }
	// Outside the outage, one file in a hundred fails its first upload, and one in
	// a thousand its second too. The faults belong to files, not to the count of
	// all uploads: that count depends on the order of the uploads, and could hit
	// one file on each of its attempts, which loses it without any outage.
	faults := map[string]int{}
	for i, name := range entryNames(entries) {
		switch {
		case i%1000 == 0:
			faults["assets/A/files/"+name] = 2
		case i%100 == 0:
			faults["assets/A/files/"+name] = 1
		}
	}

	for _, tc := range []struct {
		name     string
		affected func(key string) bool
		length   time.Duration
		wantNone bool
		stop     error
	}{
		{"uploads for 12 minutes", uploads, 12 * time.Minute, true, errUploadsRefused},
		{"uploads for 40 minutes", uploads, 40 * time.Minute, false, errUploadsRefused},
		{"whole store for 12 minutes", wholeStore, 12 * time.Minute, true, errRetryLimitReached},
		{"whole store for 40 minutes", wholeStore, 40 * time.Minute, true, errRetryLimitReached},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			lostWith := func(retryLimit int) (lost int) {
				synctest.Test(t, func(t *testing.T) {
					storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
					job := &testJob{storage: storage, retryLimit: retryLimit, goesOn: retryLimit == math.MaxInt}
					job.cfg = storeArchive(t, storage, "zip", archive)
					outageStart := time.Now().Add(10 * time.Second)
					outageEnd := outageStart.Add(tc.length)
					var mu sync.Mutex
					attempts := map[string]int{}
					storage.onAccess = func(key string) error {
						// A chunk is written under the progress mutex, and virtual time
						// stands still while a goroutine waits for a mutex.
						if !isManifestChunk(key) {
							time.Sleep(request)
						}
						if now := time.Now(); tc.affected(key) && now.After(outageStart) && now.Before(outageEnd) {
							return errInjected
						}
						mu.Lock()
						defer mu.Unlock()
						if attempts[key]++; attempts[key] <= faults[key] {
							return errInjected
						}
						return nil
					}
					if !job.run() {
						t.Fatalf("cron gave up, run errors: %v", job.runErrs)
					}
					if retryLimit == extractRetryLimit && !errors.Is(errors.Join(job.runErrs...), tc.stop) {
						t.Errorf("run errors = %v, want one with %q", job.runErrs, tc.stop)
					}
					lost = job.lost(t, entries)
					// A file that a stopped run had stored past its checkpoint counts
					// as lost when the last run cannot store it again.
					if got := len(readManifest(t, storage.MemoryStorage, "A")); got < entries-lost || lost == 0 && got != entries {
						t.Errorf("manifest has %d entries with %d lost, want at least %d", got, lost, entries-lost)
					}
				})
				return lost
			}

			unlimited, limited := lostWith(math.MaxInt), lostWith(extractRetryLimit)
			t.Logf("lost %d files, %d with unlimited retries", limited, unlimited)
			if limited > unlimited {
				t.Errorf("lost %d files, %d with unlimited retries", limited, unlimited)
			}
			if tc.wantNone && limited != 0 {
				t.Errorf("lost %d files, want none", limited)
			}
		})
	}
}

func TestOutageOfUploadsLosesNoFile(t *testing.T) {
	const entries, before = 100, 30
	captureLog(t)
	for _, format := range []string{"zip", "tar"} {
		t.Run(format, func(t *testing.T) {
			archive := buildArchive(t, format, entryNames(entries))
			synctest.Test(t, func(t *testing.T) {
				storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
				job := &testJob{storage: storage, retryLimit: extractRetryLimit}
				job.cfg = storeArchive(t, storage, format, archive)
				var mu sync.Mutex
				uploads := 0
				var outageEnd time.Time
				storage.onPut = func(context.Context, string) error {
					time.Sleep(50 * time.Millisecond)
					mu.Lock()
					defer mu.Unlock()
					if uploads++; uploads == before+1 {
						outageEnd = time.Now().Add(2 * time.Minute)
					}
					if time.Now().Before(outageEnd) {
						return errInjected
					}
					return nil
				}
				if !job.run() {
					t.Fatalf("cron gave up, run errors: %v", job.runErrs)
				}
				if len(job.runErrs) != 1 || !errors.Is(job.runErrs[0], errUploadsRefused) {
					t.Errorf("run errors = %v, want one for refused uploads", job.runErrs)
				}
				if got := storage.checkpoints[len(storage.checkpoints)-1].RetryLimitStops; got != 1 {
					t.Errorf("the checkpoint counts %d stops, want 1", got)
				}
				if got := job.lost(t, entries); got != 0 {
					t.Errorf("lost %d files, want none", got)
				}
				if got := len(readManifest(t, storage.MemoryStorage, "A")); got != entries {
					t.Errorf("manifest has %d entries, want %d", got, entries)
				}
			})
		})
	}
}

func TestFilesRefusedAtTheEndOfARunAreStoredByTheNext(t *testing.T) {
	const entries = 5
	captureLog(t)
	for _, format := range []string{"zip", "tar"} {
		for _, before := range []int{0, 3} {
			t.Run(fmt.Sprintf("%s after %d files", format, before), func(t *testing.T) {
				archive := buildArchive(t, format, entryNames(entries))
				synctest.Test(t, func(t *testing.T) {
					storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
					job := &testJob{storage: storage, retryLimit: extractRetryLimit}
					job.cfg = storeArchive(t, storage, format, archive)
					outageEnd := time.Now().Add(2 * time.Minute)
					storage.onPut = func(_ context.Context, name string) error {
						if name >= entryNames(entries)[before] && time.Now().Before(outageEnd) {
							// The files before the outage are stored first.
							time.Sleep(time.Second)
							return errInjected
						}
						return nil
					}
					if !job.run() {
						t.Fatalf("cron gave up, run errors: %v", job.runErrs)
					}
					if len(job.runErrs) != 1 || !errors.Is(job.runErrs[0], errUploadsRefused) || !strings.Contains(job.runErrs[0].Error(), nextRun) {
						t.Errorf("run errors = %v, want one for refused uploads that says how it goes on", job.runErrs)
					}
					if got := job.lost(t, entries); got != 0 {
						t.Errorf("lost %d files, want none", got)
					}
					if got := len(readManifest(t, storage.MemoryStorage, "A")); got != entries {
						t.Errorf("manifest has %d entries, want %d", got, entries)
					}
				})
			})
		}
	}
}

func TestAssetGoneDuringTheLastUploadEndsTheJob(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if path.Base(r.URL.Path) == "exists" {
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()
	for name, uploadErr := range map[string]error{"stored": nil, "refused": errInjected} {
		t.Run(name, func(t *testing.T) {
			captureLog(t)
			storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
			cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", entryNames(1)))
			cfg.WorkerAPIURL = ts.URL
			clock := &fakeClock{}
			storage.onPut = func(context.Context, string) error {
				clock.advance(statusUpdateInterval)
				return uploadErr
			}
			if err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background()); !errors.Is(err, errAssetExpired) {
				t.Errorf("Run error = %v, want errAssetExpired", err)
			}
			if data, _ := storage.GetData("assets/A/_archive/_checkpoint.json"); bytes.Contains(data, []byte(`"completing"`)) {
				t.Errorf("checkpoint = %s, want the extraction unfinished", data)
			}
		})
	}
}

func TestLastFileRefusedForGoodIsCountedAfterThreeStops(t *testing.T) {
	const entries = 5
	captureLog(t)
	names := entryNames(entries)
	for _, format := range []string{"zip", "tar"} {
		t.Run(format, func(t *testing.T) {
			archive := buildArchive(t, format, names)
			synctest.Test(t, func(t *testing.T) {
				storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
				job := &testJob{storage: storage, retryLimit: extractRetryLimit}
				job.cfg = storeArchive(t, storage, format, archive)
				storage.onPut = func(_ context.Context, name string) error {
					if name == names[entries-1] {
						return errInjected
					}
					return nil
				}
				if !job.run() {
					t.Fatalf("cron gave up, run errors: %v", job.runErrs)
				}
				if got := len(job.runErrs); got != maxRetryLimitStops {
					t.Errorf("%d runs stopped, want %d: %v", got, maxRetryLimitStops, job.runErrs)
				}
				if got := job.lost(t, entries); got != 1 {
					t.Errorf("job reports %d lost files, want 1", got)
				}
			})
		})
	}
}

func TestUploadsRefusedForGoodAreCountedAfterThreeStops(t *testing.T) {
	const entries, good = 60, 10
	captureLog(t)
	names := entryNames(entries)
	for _, format := range []string{"zip", "tar"} {
		t.Run(format, func(t *testing.T) {
			archive := buildArchive(t, format, names)
			synctest.Test(t, func(t *testing.T) {
				storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
				job := &testJob{storage: storage, retryLimit: extractRetryLimit}
				job.cfg = storeArchive(t, storage, format, archive)
				storage.onPut = func(_ context.Context, name string) error {
					if name >= names[good] {
						return errInjected
					}
					return nil
				}
				if !job.run() {
					t.Fatalf("cron gave up, run errors: %v", job.runErrs)
				}
				if got := len(job.runErrs); got != maxRetryLimitStops {
					t.Errorf("%d runs stopped, want %d: %v", got, maxRetryLimitStops, job.runErrs)
				}
				if got := job.lost(t, entries); got != entries-good {
					t.Errorf("job reports %d lost files, want %d", got, entries-good)
				}
			})
		})
	}
}

func TestUploadStoredWhileStoppingLosesNothing(t *testing.T) {
	captureLog(t)
	w := NewExtractionWorker(NewMemoryStorage(), ExtractionConfig{AssetID: "A"})
	w.refusedLimit = 2
	cp := &JobCheckpoint{LastProcessedIndex: -1}
	p := newRunProgress(w, cp, false)
	ctx, refused := context.Background(), &refusedError{errInjected}
	if err := p.failed(ctx, EntryError{Index: 0}, refused); err != nil {
		t.Fatal(err)
	}
	if err := p.failed(ctx, EntryError{Index: 1}, refused); !errors.Is(err, errUploadsRefused) {
		t.Fatalf("error = %v, want errUploadsRefused", err)
	}
	if err := p.stored(ctx, ArchiveEntry{Index: 2, NormalizedPath: "c"}, entryHashes{}); err != nil {
		t.Fatal(err)
	}
	if cp.ErrorCount != 0 || cp.LastProcessedIndex != -1 {
		t.Errorf("checkpoint = %+v, want the refused files left for the next run", cp)
	}
}

func TestBadEntryBetweenRefusedUploadsLosesNoneOfThem(t *testing.T) {
	captureLog(t)
	w := NewExtractionWorker(NewMemoryStorage(), ExtractionConfig{AssetID: "A"})
	w.refusedLimit = 2
	cp := &JobCheckpoint{LastProcessedIndex: -1}
	p := newRunProgress(w, cp, true)
	ctx, refused := context.Background(), &refusedError{errInjected}
	for i, cause := range []error{refused, errEntryOutsideRoot} {
		if err := p.failed(ctx, EntryError{Index: i}, cause); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.failed(ctx, EntryError{Index: 2}, refused); !errors.Is(err, errUploadsRefused) {
		t.Fatalf("error = %v, want errUploadsRefused", err)
	}
	if cp.ErrorCount != 0 || cp.LastProcessedIndex != -1 {
		t.Errorf("checkpoint = %+v, want all three entries left for the next run", cp)
	}
}

func TestRefusedUploadsApartFromEachOtherDoNotStopTheRun(t *testing.T) {
	captureLog(t)
	w := NewExtractionWorker(NewMemoryStorage(), ExtractionConfig{AssetID: "A"})
	w.refusedLimit = 2
	cp := &JobCheckpoint{LastProcessedIndex: -1}
	p := newRunProgress(w, cp, false)
	ctx := context.Background()
	for i := 0; i < 10; i += 2 {
		if err := p.failed(ctx, EntryError{Index: i}, &refusedError{errInjected}); err != nil {
			t.Fatalf("entry %d: %v", i, err)
		}
		if err := p.stored(ctx, ArchiveEntry{Index: i + 1, NormalizedPath: "a"}, entryHashes{}); err != nil {
			t.Fatal(err)
		}
	}
	if cp.ErrorCount != 5 || cp.LastProcessedIndex != 9 {
		t.Errorf("checkpoint = %+v, want 5 failed entries of 10", cp)
	}
}

func TestLongPathHeldBackIsNotInTheManifest(t *testing.T) {
	captureLog(t)
	w := NewExtractionWorker(NewMemoryStorage(), ExtractionConfig{AssetID: "A"})
	p := newRunProgress(w, &JobCheckpoint{LastProcessedIndex: -1}, false)
	ctx := context.Background()
	for i, path := range []string{"a", strings.Repeat("b", maxKeyBytes+1)} {
		if err := p.failed(ctx, EntryError{Index: i, Path: path}, &refusedError{errInjected}); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.stored(ctx, ArchiveEntry{Index: 2, NormalizedPath: "c"}, entryHashes{}); err != nil {
		t.Fatal(err)
	}
	if got := w.manifest.chunk; len(got) != 2 || got[0].Path != "a" || got[1].Path != "c" {
		t.Errorf("manifest = %+v, want only the paths that a store accepts", got)
	}
}

func TestEntriesHeldBackAreBounded(t *testing.T) {
	captureLog(t)
	w := NewExtractionWorker(NewMemoryStorage(), ExtractionConfig{AssetID: "A"})
	cp := &JobCheckpoint{LastProcessedIndex: -1}
	p := newRunProgress(w, cp, false)
	ctx := context.Background()
	cause := error(&refusedError{errInjected})
	for i := range maxHeldBack {
		if err := p.failed(ctx, EntryError{Index: i}, cause); err != nil {
			t.Fatal(err)
		}
		cause = errEntryOutsideRoot
	}
	if cp.ErrorCount != maxHeldBack || len(p.heldBack) != 0 {
		t.Errorf("%d entries counted and %d held back, want %d and 0", cp.ErrorCount, len(p.heldBack), maxHeldBack)
	}
}

func TestOnlyTheStoreRefusesAnUpload(t *testing.T) {
	var refused *refusedError
	good := newStoredReader(strings.NewReader("data"), 4)
	_, _ = io.Copy(io.Discard, good)
	if !errors.As(good.uploadError("key", errInjected), &refused) {
		t.Error("an upload whose data was read does not count as refused")
	}
	broken := newStoredReader(errReader{}, 4)
	_, _ = io.Copy(io.Discard, broken)
	if errors.As(broken.uploadError("key", errInjected), &refused) {
		t.Error("an upload whose data could not be read counts as refused")
	}
	for _, data := range []string{"dat", "data+"} {
		wrong := newStoredReader(strings.NewReader(data), 4)
		_, _ = io.Copy(io.Discard, wrong)
		if errors.As(wrong.uploadError("key", errInjected), &refused) {
			t.Errorf("an upload with %d of 4 bytes counts as refused", len(data))
		}
	}
	if errors.As(good.uploadError(strings.Repeat("k", maxKeyBytes+1), errInjected), &refused) {
		t.Error("an upload with a key that no store accepts counts as refused")
	}
}

func TestRefusedUploadOfCompressedZipDataIsNotLost(t *testing.T) {
	captureLog(t)
	storage := &oneFileStorage{MemoryStorage: NewMemoryStorage(), uploads: 1}
	w := NewExtractionWorker(storage, ExtractionConfig{AssetID: "A"})
	content := []byte(strings.Repeat("<a/>", 1000))
	data := gzipMember(t, 6, content)
	raw := rawDeflate{data: data[len(gzipMemberHeader) : len(data)-gzipTrailerSize], crc: crc32.ChecksumIEEE(content)}
	_, _, err := w.transmuxUpload(context.Background(), raw, ArchiveEntry{
		NormalizedPath: "a.gml", Size: int64(len(content)), CompressedSize: int64(len(raw.data)),
	}, newOverageAllowance(ExtractionLimits{MaxTotalBytes: 1 << 30, MaxRatio: 100}, 1<<20))
	var refused *refusedError
	if !errors.As(err, &refused) {
		t.Errorf("error = %v, want a refused upload", err)
	}
}

func TestStopOnRefusedUploadsIsNeverPermanentAndShort(t *testing.T) {
	captureLog(t)
	w := NewExtractionWorker(NewMemoryStorage(), ExtractionConfig{AssetID: "A"})
	w.refusedLimit = 1
	p := newRunProgress(w, &JobCheckpoint{LastProcessedIndex: -1}, false)
	ctx := context.Background()
	if err := p.failed(ctx, EntryError{Index: 0}, &refusedError{errInjected}); !errors.Is(err, errUploadsRefused) {
		t.Fatalf("error = %v, want errUploadsRefused", err)
	}
	err := p.failed(ctx, EntryError{Index: 1}, fmt.Errorf("%w: %s", errArchiveLimit, strings.Repeat("x", 50_000)))
	if errors.Is(err, errArchiveLimit) || len(err.Error()) > 2*errorTextCap {
		t.Errorf("error of %d bytes, refused for good: %t; want a short one that is not", len(err.Error()), errors.Is(err, errArchiveLimit))
	}
}
