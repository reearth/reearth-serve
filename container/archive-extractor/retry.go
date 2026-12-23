package main

import (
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

// retryBudget holds the retries that all workers of a run share.
type retryBudget struct {
	limit int

	mu      sync.Mutex
	taken   int
	reached bool
}

func (b *retryBudget) take() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.taken < b.limit {
		b.taken++
		return true
	}
	if !b.reached {
		b.reached = true
		log.Printf("retry limit of %d reached", b.limit)
	}
	return false
}

// giveBack returns the retries of an entry that succeeded, so that a large
// archive with ordinary dropped connections does not use up the limit.
func (b *retryBudget) giveBack(n int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.taken -= n
}
