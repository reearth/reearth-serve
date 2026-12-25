package main

import (
	"context"
	"errors"
	"log"
	"strings"
	"time"
)

const logWriteTimeout = time.Minute

// RunAndReport runs the extraction and reports how it ended. Nothing is stored
// after the final report: when the asset was deleted meanwhile, that report is
// what makes the Worker remove what the run left, and no later one arrives.
func (w *ExtractionWorker) RunAndReport(ctx context.Context, logs *logBuffer) error {
	w.beforeCompletion = func() { w.storeLog(ctx, logs) }
	err := w.Run(ctx)
	if err == nil {
		return nil
	}
	log.Printf("extraction failed: %v", err)
	if errors.Is(err, errCompletionNotReported) {
		// Extraction finished; only the callback failed. Reporting "failed"
		// would be wrong, and the checkpoint lets the re-enqueued job finish
		// phase C alone. The Worker may have recorded it all the same.
		return err
	}
	w.storeLog(ctx, logs)
	if reportErr := w.reportFailure(ctx, err, logs.String()); reportErr != nil {
		log.Printf("warning: failed to report job failure: %v", reportErr)
	}
	return err
}

// storeLog only warns when it fails: the log says nothing about the files.
func (w *ExtractionWorker) storeLog(ctx context.Context, logs *logBuffer) {
	ctx, cancel := context.WithTimeout(ctx, logWriteTimeout)
	defer cancel()
	key, text := w.cfg.keyRoot()+"/_archive/_log.txt", logs.String()
	if err := w.storage.PutObject(ctx, key, strings.NewReader(text), int64(len(text)), "text/plain", nil); err != nil {
		log.Printf("WARNING: failed to write log to R2: %v", err)
		return
	}
	log.Printf("Log written to R2: %s", key)
}
