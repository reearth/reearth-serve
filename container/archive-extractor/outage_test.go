package main

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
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
	}{
		{"uploads for 12 minutes", uploads, 12 * time.Minute, false},
		{"uploads for 40 minutes", uploads, 40 * time.Minute, false},
		{"whole store for 12 minutes", wholeStore, 12 * time.Minute, true},
		{"whole store for 40 minutes", wholeStore, 40 * time.Minute, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			lostWith := func(retryLimit int) (lost int) {
				synctest.Test(t, func(t *testing.T) {
					storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
					job := &testJob{storage: storage, retryLimit: retryLimit}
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
					if retryLimit == extractRetryLimit && !errors.Is(errors.Join(job.runErrs...), errRetryLimitReached) {
						t.Errorf("run errors = %v, want one at the retry limit", job.runErrs)
					}
					lost = job.lost(t, entries)
					if got := len(readManifest(t, storage.MemoryStorage, "A")); got != entries-lost {
						t.Errorf("manifest has %d entries with %d lost, want %d", got, lost, entries-lost)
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
