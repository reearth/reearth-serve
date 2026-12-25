package main

import (
	"archive/tar"
	"context"
	"fmt"
	"io"
	"strings"
)

// TarExtractor implements ArchiveExtractor for tar files, compressed or not.
type TarExtractor struct {
	storage     ObjectStorage
	key         string
	compression tarCompression
	limits      ExtractionLimits
}

// NewTarExtractor creates a TarExtractor.
func NewTarExtractor(storage ObjectStorage, key string, compression tarCompression, limits ExtractionLimits) *TarExtractor {
	return &TarExtractor{storage: storage, key: key, compression: compression, limits: limits}
}

// ListEntries streams tar headers through the callback one at a time.
func (t *TarExtractor) ListEntries(ctx context.Context, yield func(entry ArchiveEntry) error) error {
	tr, err := t.open(ctx)
	if err != nil {
		return err
	}
	defer tr.close()

	var offset int64
	index := 0

	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		hdr, err := tr.next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return fmt.Errorf("failed to read tar header at index %d: %w", index, err)
		}

		if err := yield(ArchiveEntry{
			Index:          index,
			Path:           hdr.Name,
			Size:           hdr.Size,
			CompressedSize: hdr.Size,
			IsDirectory:    hdr.Typeflag == tar.TypeDir,
			Offset:         offset,
		}); err != nil {
			return err
		}

		offset += hdr.Size
		index++
	}
}

// ExtractEntry opens the tar archive, seeks to the given entry, and returns
// a reader for its content.
//
// NOTE: This is O(N) per call (full re-scan of the archive). Prefer
// ExtractAllSequential for batch extraction; this method exists to satisfy
// the ArchiveExtractor interface and as a fallback for single-entry needs.
func (t *TarExtractor) ExtractEntry(ctx context.Context, entry ArchiveEntry) (io.ReadCloser, error) {
	tr, err := t.open(ctx)
	if err != nil {
		return nil, err
	}

	for i := 0; i <= entry.Index; i++ {
		hdr, err := tr.next()
		if err == io.EOF {
			tr.close()
			return nil, fmt.Errorf("entry index %d not found (EOF at %d)", entry.Index, i)
		}
		if err != nil {
			tr.close()
			return nil, fmt.Errorf("failed to read tar header at index %d: %w", i, err)
		}

		if i == entry.Index {
			if hdr.Typeflag == tar.TypeDir {
				tr.close()
				return nil, fmt.Errorf("entry %q is a directory", entry.Path)
			}
			return &entryReader{Reader: io.LimitReader(tr, hdr.Size), cleanup: tr.close}, nil
		}
	}

	tr.close()
	return nil, fmt.Errorf("entry index %d not found", entry.Index)
}

// ExtractAllSequential opens the tar archive once and invokes fn for every
// entry in archive order. This avoids the O(N²) re-scan that
// per-entry ExtractEntry would incur.
func (t *TarExtractor) ExtractAllSequential(ctx context.Context, fn func(entry ArchiveEntry, r io.Reader) error) error {
	tr, err := t.open(ctx)
	if err != nil {
		return err
	}
	defer tr.close()

	index := 0
	for {
		if err := ctx.Err(); err != nil {
			return err
		}

		hdr, err := tr.next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return fmt.Errorf("failed to read tar header at index %d: %w", index, err)
		}

		entry := ArchiveEntry{
			Index:          index,
			Path:           hdr.Name,
			NormalizedPath: hdr.Name,
			Size:           hdr.Size,
			CompressedSize: hdr.Size,
			IsDirectory:    hdr.Typeflag == tar.TypeDir,
		}
		index++

		// io.LimitReader keeps fn from over-reading into the next header.
		if err := fn(entry, io.LimitReader(tr, hdr.Size)); err != nil {
			return err
		}
	}
}

type tarStream struct {
	*tar.Reader
	// tail is what follows the tar data in a compressed stream, or nil when
	// it is not read.
	tail    io.Reader
	closers []io.Closer
}

func (t *TarExtractor) open(ctx context.Context) (*tarStream, error) {
	size, err := t.storage.HeadObject(ctx, t.key)
	if err != nil {
		return nil, fmt.Errorf("failed to get archive size: %w", err)
	}
	body, err := t.storage.GetObject(ctx, t.key)
	if err != nil {
		return nil, fmt.Errorf("failed to get tar archive: %w", err)
	}
	if t.compression.open == nil {
		return &tarStream{Reader: tar.NewReader(body), closers: []io.Closer{body}}, nil
	}

	decoded, err := t.compression.open(body, t.limits)
	if err != nil {
		_ = body.Close()
		return nil, fmt.Errorf("failed to create %s reader: %w", t.compression.name, err)
	}
	capped := t.limits.capTarStream(decoded, size)
	s := &tarStream{Reader: tar.NewReader(capped), closers: []io.Closer{body, decoded}}
	if t.compression.checkTail {
		s.tail = capped
	}
	return s, nil
}

// next is tar.Reader.Next. At the end of the tar data it reads the rest of the
// compressed stream, because the checksums come last.
func (s *tarStream) next() (*tar.Header, error) {
	hdr, err := s.Next()
	if err == io.EOF && s.tail != nil {
		if _, err := io.Copy(io.Discard, s.tail); err != nil {
			return nil, err
		}
	}
	// archive/tar applies the records of a global header in random order, and
	// drops the error of one it cannot parse. The name may then differ from one
	// read to the next. Only a header whose records were all applied has them.
	if err == nil && hdr.Typeflag == tar.TypeXGlobalHeader && hdr.PAXRecords == nil {
		return nil, fmt.Errorf("%w: a global extended header has a malformed record", tar.ErrHeader)
	}
	return hdr, err
}

func (s *tarStream) close() {
	for i := len(s.closers) - 1; i >= 0; i-- {
		_ = s.closers[i].Close()
	}
}

// entryReader releases what an entry was read from when it is closed.
type entryReader struct {
	io.Reader
	cleanup func()
	closed  bool
}

func (r *entryReader) Close() error {
	if !r.closed {
		r.closed = true
		r.cleanup()
	}
	return nil
}

// DetectArchiveFormat returns the archive format based on filename extension.
func DetectArchiveFormat(filename string) string {
	lower := strings.ToLower(filename)
	switch {
	case strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz"):
		return "tar.gz"
	case strings.HasSuffix(lower, ".tar.bz2"):
		return "tar.bz2"
	case strings.HasSuffix(lower, ".tar.xz") || strings.HasSuffix(lower, ".txz"):
		return "tar.xz"
	case strings.HasSuffix(lower, ".tar.zst") || strings.HasSuffix(lower, ".tzst"):
		return "tar.zst"
	case strings.HasSuffix(lower, ".7z"):
		return "7z"
	case strings.HasSuffix(lower, ".tar"):
		return "tar"
	case strings.HasSuffix(lower, ".zip"):
		return "zip"
	default:
		return ""
	}
}

// IsArchive returns true if the filename has a recognized archive extension.
func IsArchive(filename string) bool {
	return DetectArchiveFormat(filename) != ""
}
