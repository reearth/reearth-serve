package main

import (
	"errors"
	"log"
	"sync"
)

// extractEntryAttempts bounds per-entry retries. Multi-GB entries hold their
// archive range-GET open for however long the decompress+reupload pipeline
// takes; R2 occasionally drops those long-lived connections mid-stream
// ("unexpected EOF" from flate), and without a retry the entry was recorded
// as a permanent error and silently missing from the extracted asset.
const extractEntryAttempts = 3

// extractRetryLimit bounds the retries that one run spends on entries that
// never succeed. A dropped connection and a truncated entry fail alike, so
// errors are counted and not classified. See ADR-010, follow-up 2026-12-24.
const extractRetryLimit = 10_000

// maxRetryLimitStops is how many runs of a job may stop at the retry limit.
// The run after them goes on without retries, so an archive with many bad
// entries still completes. It must stay below MAX_RETRIES in
// core/job/retry-budget.ts, or the cron gives up before that run.
const maxRetryLimitStops = 3

var errRetryLimitReached = errors.New("retry limit reached")

// refusedInARow is how many uploads the store may refuse, with none stored in
// between, before the run stops and leaves those files to the next run. Such
// stops count toward maxRetryLimitStops.
const refusedInARow = 20

// nextRun is what the error of a stopped run says about how the job goes on.
const nextRun = "unless the job is out of retries, the next run starts by itself and continues from the last checkpoint"

var errUploadsRefused = errors.New("the storage refuses uploads")

// retryBudget holds the retries that all workers of a run share.
type retryBudget struct {
	limit       int
	stopAtLimit bool

	mu    sync.Mutex
	taken int
	// deniedFor is the failure that was denied a retry first.
	deniedFor error
}

// take reports whether an entry that failed with err may be retried. Once the
// run is stopping it stays false, whatever is given back.
func (b *retryBudget) take(err error) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	stopping := b.stopAtLimit && b.deniedFor != nil
	if b.taken < b.limit && !stopping {
		b.taken++
		return true
	}
	if b.deniedFor == nil {
		b.deniedFor = err
		log.Printf("retry limit of %d reached", b.limit)
	}
	return false
}

// stop makes the run stop as it does at the limit.
func (b *retryBudget) stop(cause error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.deniedFor == nil {
		b.deniedFor = cause
	}
}

// giveBack returns the retries of an entry that succeeded, so that a large
// archive with ordinary dropped connections does not use up the limit.
func (b *retryBudget) giveBack(n int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.taken -= n
}

// stopCause returns the failure that made the run stop, or nil.
func (b *retryBudget) stopCause() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.stopAtLimit {
		return nil
	}
	return b.deniedFor
}
