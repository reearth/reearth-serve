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
// for a directory.
type outcome struct {
	files  int
	bytes  int64
	errors int
}

func newRunProgress(w *ExtractionWorker, cp *JobCheckpoint, inOrder bool) *runProgress {
	// This run extracts every entry above the resume index again, so an error
	// recorded for one of them may no longer hold.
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
	p.cp.ErrorCount += o.errors
}

func (p *runProgress) directory(idx int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.settle(idx, outcome{})
}

// stored records an uploaded entry. The error is errAssetExpired when the run
// must stop.
func (p *runProgress) stored(ctx context.Context, e ArchiveEntry, hashes entryHashes) error {
	fe := FileEntry{
		Path:        e.NormalizedPath,
		Size:        e.Size,
		ContentType: DetectContentType(e.NormalizedPath),
		Hash:        hashes.md5,
	}
	fe.setSHA256(hashes.sha256)
	if ShouldCompress(e.NormalizedPath, e.Size) {
		fe.ContentEncoding = "gzip"
	}

	p.mu.Lock()
	p.storedCount++
	p.settle(e.Index, outcome{files: 1, bytes: e.Size})
	if err := p.w.manifest.Add(ctx, fe, &p.chunkIndex); err != nil {
		log.Printf("failed to add manifest entry: %v", err)
	}
	cp, due := p.takeCheckpoint(ctx, p.storedCount%p.w.cfg.CheckpointEvery == 0)
	p.mu.Unlock()
	if !due {
		return nil
	}
	return p.publish(ctx, cp)
}

// failed records a failed or skipped entry. It never counts toward
// CheckpointEvery: a checkpoint holds the kept errors, so one per N failures
// would write the same list again and again.
func (p *runProgress) failed(ctx context.Context, e EntryError) error {
	p.mu.Lock()
	p.cp.keepError(e)
	p.settle(e.Index, outcome{errors: 1})
	p.w.manifest.AddFailed(ctx, e.Path, &p.chunkIndex)
	cp, due := p.takeCheckpoint(ctx, false)
	p.mu.Unlock()
	if !due {
		return nil
	}
	return p.publish(ctx, cp)
}

// stopAtRetryLimit saves the progress of a run that stops at the retry limit.
func (p *runProgress) stopAtRetryLimit(ctx context.Context) error {
	p.mu.Lock()
	p.cp.RetryLimitStops++
	cp, _ := p.takeCheckpoint(ctx, true)
	p.mu.Unlock()
	return p.publish(ctx, cp)
}

// takeCheckpoint returns a copy of the checkpoint when one is due. The copy is
// nil when the manifest chunk it would point to could not be written.
// The caller holds mu and releases it before the slow I/O in publish. Holding
// the mutex across those calls previously froze every other upload goroutine
// when the Worker API hung. The chunk write does happen under mu.
func (p *runProgress) takeCheckpoint(ctx context.Context, countDue bool) (cp *JobCheckpoint, due bool) {
	if !countDue && p.w.now().Sub(p.lastStatusAt) < statusUpdateInterval {
		return nil, false
	}
	// Flush the in-memory manifest buffer (even partially full) before the
	// checkpoint records ManifestChunksWritten. A checkpoint that claims more
	// progress than the persisted manifest chunks loses every buffered entry
	// on restart (observed: a resumed 595-file extraction finished with a
	// 406-line manifest).
	err := p.w.manifest.FlushChunk(ctx, &p.chunkIndex)
	// Taken after the write: a write that stalls past the interval would
	// otherwise leave the next entry with a checkpoint due at once.
	p.lastStatusAt = p.w.now()
	if err != nil {
		log.Printf("no checkpoint saved: %v", err)
		return nil, true
	}
	p.cp.ManifestChunksWritten = p.chunkIndex
	snapshot := *p.cp
	snapshot.Errors = slices.Clone(p.cp.Errors)
	return &snapshot, true
}

// publish saves cp, if there is one, and updates the job's status. It reports
// counts only once they are saved: a run that resumes from an older checkpoint
// would otherwise raise them again without new files.
func (p *runProgress) publish(ctx context.Context, cp *JobCheckpoint) error {
	var saved outcome
	if cp != nil {
		if err := p.w.checkpoint.Save(ctx, cp); err != nil {
			log.Printf("no checkpoint saved: %v", err)
		} else {
			saved = outcome{files: cp.ProcessedCount, bytes: cp.ProcessedBytes}
			log.Printf("checkpoint: %d/%d files processed, %d errors", cp.ProcessedCount, cp.TotalEntries, cp.ErrorCount)
		}
	}
	_ = p.w.updateJobStatus(ctx, "running", saved.files, saved.bytes)
	if !p.w.checkAssetExists(ctx) {
		log.Printf("asset %s no longer exists (TTL expired), aborting extraction", p.w.cfg.AssetID)
		return errAssetExpired
	}
	return nil
}
