package main

import (
	"context"
	"io"
)

// reportingStorage keeps the job's status fresh while an archive is read.
// Listing, skipping entries on resume and one very large entry finish no entry
// for a long time, and a silent job is taken for a dead one.
type reportingStorage struct {
	ObjectStorage
	w *ExtractionWorker
}

func (s reportingStorage) GetObject(ctx context.Context, key string) (io.ReadCloser, error) {
	body, err := s.ObjectStorage.GetObject(ctx, key)
	return s.w.reportingBody(ctx, body, err)
}

func (s reportingStorage) GetObjectRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error) {
	body, err := s.ObjectStorage.GetObjectRange(ctx, key, offset, length)
	return s.w.reportingBody(ctx, body, err)
}

type reportingBody struct {
	io.ReadCloser
	ctx context.Context
	w   *ExtractionWorker
}

func (w *ExtractionWorker) reportingBody(ctx context.Context, body io.ReadCloser, err error) (io.ReadCloser, error) {
	if err != nil {
		return nil, err
	}
	return w.reporting(ctx, body), nil
}

// reporting is for a zip's entries too, which are read past reportingStorage:
// their extractor needs a storage that can also read at any offset.
func (w *ExtractionWorker) reporting(ctx context.Context, body io.ReadCloser) io.ReadCloser {
	return reportingBody{ReadCloser: body, ctx: ctx, w: w}
}

func (b reportingBody) Read(p []byte) (int, error) {
	b.w.reportIfSilent(b.ctx)
	return b.ReadCloser.Read(p)
}

// reportIfSilent sends a status update when none was sent for an interval.
func (w *ExtractionWorker) reportIfSilent(ctx context.Context) {
	last, now := w.lastStatus.Load(), w.now().UnixMilli()
	if now-last < statusUpdateInterval.Milliseconds() || !w.lastStatus.CompareAndSwap(last, now) {
		return
	}
	_ = w.updateJobStatus(ctx, "running", 0, 0)
}
