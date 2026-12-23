package main

import (
	"context"
	"errors"
	"log"
	"slices"
	"sync"
	"time"
)

var errAssetExpired = errors.New("asset expired during extraction")

// runProgress is the one place where a finished entry changes the checkpoint.
// Both extraction paths report every stored, failed and skipped entry to it.
type runProgress struct {
	w *ExtractionWorker
	// inOrder means entries settle in archive order, and directories are not
	// reported.
	inOrder bool

	mu           sync.Mutex
	cp           *JobCheckpoint
	chunkIndex   int
	lastStatusAt time.Time
	storedCount  int             // files stored by this run
	settled      map[int]outcome // settled indexes above cp.LastProcessedIndex
}

// outcome is what a settled entry adds to the checkpoint's counts. It is zero
// for a directory and for a failed or skipped entry.
type outcome struct {
	files int
	bytes int64
}

func newRunProgress(w *ExtractionWorker, cp *JobCheckpoint, inOrder bool) *runProgress {
	// This run extracts every entry above the resume index again, so an error
	// recorded for one of them would be counted twice.
	cp.Errors = slices.DeleteFunc(cp.Errors, func(e EntryError) bool {
		return e.Index > cp.LastProcessedIndex
	})
	return &runProgress{
		w:            w,
		inOrder:      inOrder,
		cp:           cp,
		chunkIndex:   cp.ManifestChunksWritten,
		lastStatusAt: w.now(),
		settled:      make(map[int]outcome),
	}
}

// settle moves the resume index. Goroutines complete out of index order, so
// the highest finished index is NOT safe to persist as LastProcessedIndex: a
// crash would make resume skip lower-indexed entries that were still in
// flight (observed as files missing after a deploy-rollout resume). Only the
// contiguous prefix of settled indexes is persisted. The counts cover the same
// prefix, because the next run stores and counts the entries above it again.
// The caller holds mu.
func (p *runProgress) settle(idx int, o outcome) {
	if p.inOrder {
		p.advance(idx, o)
		return
	}
	if idx <= p.cp.LastProcessedIndex {
		return
	}
	p.settled[idx] = o
	for {
		next := p.cp.LastProcessedIndex + 1
		o, ok := p.settled[next]
		if !ok {
			return
		}
		delete(p.settled, next)
		p.advance(next, o)
	}
}

func (p *runProgress) advance(idx int, o outcome) {
	p.cp.LastProcessedIndex = idx
	p.cp.ProcessedCount += o.files
	p.cp.ProcessedBytes += o.bytes
}

func (p *runProgress) directory(idx int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.settle(idx, outcome{})
}

// stored records an uploaded entry. The error is errAssetExpired when the run
// must stop.
func (p *runProgress) stored(ctx context.Context, e ArchiveEntry, hash string) error {
	fe := FileEntry{
		Path:        e.NormalizedPath,
		Size:        e.Size,
		ContentType: DetectContentType(e.NormalizedPath),
		Hash:        hash,
	}
	if ShouldCompress(e.NormalizedPath, e.Size) {
		fe.ContentEncoding = "gzip"
	}

	p.mu.Lock()
	p.storedCount++
	p.settle(e.Index, outcome{files: 1, bytes: e.Size})
	if err := p.w.manifest.Add(ctx, fe, &p.chunkIndex); err != nil {
		log.Printf("failed to add manifest entry: %v", err)
	}
	due := p.takeCheckpoint(ctx, p.storedCount%p.w.cfg.CheckpointEvery == 0)
	p.mu.Unlock()
	return p.publish(ctx, due)
}

// failed records a failed or skipped entry. It never counts toward
// CheckpointEvery: a checkpoint holds the whole error list, so one per N
// failures would write a growing list again and again.
func (p *runProgress) failed(ctx context.Context, e EntryError) error {
	p.mu.Lock()
	p.cp.Errors = append(p.cp.Errors, e)
	p.settle(e.Index, outcome{})
	due := p.takeCheckpoint(ctx, false)
	p.mu.Unlock()
	return p.publish(ctx, due)
}

// takeCheckpoint returns a copy of the checkpoint when one is due, else nil.
// The caller holds mu and releases it before the slow I/O in publish. Holding
// the mutex across those calls previously froze every other upload goroutine
// when the Worker API hung.
func (p *runProgress) takeCheckpoint(ctx context.Context, countDue bool) *JobCheckpoint {
	if !countDue && p.w.now().Sub(p.lastStatusAt) < statusUpdateInterval {
		return nil
	}
	p.lastStatusAt = p.w.now()
	// Flush the in-memory manifest buffer (even partially full) before the
	// checkpoint records ManifestChunksWritten. A checkpoint that claims more
	// progress than the persisted manifest chunks loses every buffered entry
	// on restart (observed: a resumed 595-file extraction finished with a
	// 406-line manifest).
	if err := p.w.manifest.FlushChunk(ctx, &p.chunkIndex); err != nil {
		log.Printf("failed to flush manifest chunk at checkpoint: %v", err)
	}
	p.cp.ManifestChunksWritten = p.chunkIndex
	snapshot := *p.cp
	return &snapshot
}

func (p *runProgress) publish(ctx context.Context, cp *JobCheckpoint) error {
	if cp == nil {
		return nil
	}
	if err := p.w.checkpoint.Save(ctx, cp); err != nil {
		log.Printf("failed to save checkpoint: %v", err)
	}
	log.Printf("checkpoint: %d/%d files processed, %d errors", cp.ProcessedCount, cp.TotalEntries, len(cp.Errors))
	_ = p.w.updateJobStatus(ctx, "running", cp.ProcessedCount, cp.ProcessedBytes)
	if !p.w.checkAssetExists(ctx) {
		log.Printf("asset %s no longer exists (TTL expired), aborting extraction", p.w.cfg.AssetID)
		return errAssetExpired
	}
	return nil
}
