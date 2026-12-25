package main

import (
	"context"
	"io"
)

// runStorage reads the archive with a key of its own. A temporary R2 key has
// the same rights on every object it names, so the one that writes a run's
// files must not name the archive, which other assets may share.
type runStorage struct {
	*R2Client
	source     *R2Client
	archiveKey string
}

var _ ReaderAtStorage = (*runStorage)(nil)

func newRunStorage(ctx context.Context, cfg *envConfig) (*runStorage, error) {
	output, err := NewR2Client(ctx, R2Config(cfg.ObjectStore))
	if err != nil {
		return nil, err
	}
	source, err := NewR2Client(ctx, R2Config(cfg.SourceStore))
	if err != nil {
		return nil, err
	}
	return &runStorage{R2Client: output, source: source, archiveKey: cfg.ArchiveKey}, nil
}

func (s *runStorage) reader(key string) *R2Client {
	if key == s.archiveKey {
		return s.source
	}
	return s.R2Client
}

func (s *runStorage) GetObject(ctx context.Context, key string) (io.ReadCloser, error) {
	return s.reader(key).GetObject(ctx, key)
}

func (s *runStorage) GetObjectRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error) {
	return s.reader(key).GetObjectRange(ctx, key, offset, length)
}

func (s *runStorage) HeadObject(ctx context.Context, key string) (int64, error) {
	return s.reader(key).HeadObject(ctx, key)
}

func (s *runStorage) NewReaderAt(ctx context.Context, key string) (io.ReaderAt, error) {
	return s.reader(key).NewReaderAt(ctx, key)
}
