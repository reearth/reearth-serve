package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
)

// objectInfo identifies the version of an object that a read returned. The size
// is -1 when the store did not send it.
type objectInfo struct {
	size int64
	etag string
}

// identifiedBody is implemented by the bodies of storages that report which
// version of the object they read.
type identifiedBody interface {
	objectInfo() objectInfo
}

// infoOf returns no etag for a body that does not know what it reads.
func infoOf(body io.ReadCloser) objectInfo {
	var info objectInfo
	if b, ok := body.(identifiedBody); ok {
		info = b.objectInfo()
	}
	info.etag = strings.Trim(strings.TrimPrefix(info.etag, "W/"), `"`)
	return info
}

var (
	errSourceChanged = errors.New("archive changed while it was read")
	errNoETag        = errors.New("storage reports no etag for the archive")
)

// pinnedArchive is a storage that fails once two reads of the archive return
// different versions of it.
type pinnedArchive struct {
	ObjectStorage
	key string

	mu   sync.Mutex
	seen *objectInfo
}

func (p *pinnedArchive) info() (objectInfo, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.seen == nil {
		return objectInfo{}, errNoETag
	}
	return *p.seen, nil
}

func (p *pinnedArchive) check(body io.ReadCloser) (io.ReadCloser, error) {
	info := infoOf(body)

	p.mu.Lock()
	defer p.mu.Unlock()
	var err error
	switch {
	case info.etag == "":
		err = errNoETag
	case p.seen == nil:
		p.seen = &info
	case *p.seen != info:
		err = errSourceChanged
	}
	if err != nil {
		_ = body.Close()
		return nil, err
	}
	return body, nil
}

func (p *pinnedArchive) GetObject(ctx context.Context, key string) (io.ReadCloser, error) {
	body, err := p.ObjectStorage.GetObject(ctx, key)
	if err != nil || key != p.key {
		return body, err
	}
	return p.check(body)
}

func (p *pinnedArchive) GetObjectRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error) {
	body, err := p.ObjectStorage.GetObjectRange(ctx, key, offset, length)
	if err != nil || key != p.key {
		return body, err
	}
	return p.check(body)
}

// NewReaderAt reads through GetObjectRange, so that every read is checked.
func (p *pinnedArchive) NewReaderAt(ctx context.Context, key string) (io.ReaderAt, error) {
	return &rangeReaderAt{ctx: ctx, storage: p, key: key}, nil
}

type rangeReaderAt struct {
	ctx     context.Context
	storage ObjectStorage
	key     string
}

func (r *rangeReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	body, err := r.storage.GetObjectRange(r.ctx, r.key, off, int64(len(p)))
	if err != nil {
		return 0, fmt.Errorf("read at offset=%d len=%d: %w", off, len(p), err)
	}
	defer func() { _ = body.Close() }()
	return io.ReadFull(body, p)
}

// openedArchive is a storage whose archive is a stream that is already open.
type openedArchive struct {
	ObjectStorage
	body io.Reader
}

func (o openedArchive) GetObject(context.Context, string) (io.ReadCloser, error) {
	return io.NopCloser(o.body), nil
}
