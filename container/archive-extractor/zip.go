package main

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"

	"github.com/klauspost/compress/flate"
)

// ZipExtractor implements ArchiveExtractor for ZIP files using random access reads.
type ZipExtractor struct {
	reader     *zip.Reader
	storage    ObjectStorage
	key        string
	names      []string
	rootPrefix string
}

// NewZipExtractor creates a ZipExtractor. It reads the Central Directory
// via ReaderAt (does not download the entire file).
func NewZipExtractor(ctx context.Context, storage ObjectStorage, key, archiveFilename string) (*ZipExtractor, error) {
	size, err := storage.HeadObject(ctx, key)
	if err != nil {
		return nil, fmt.Errorf("failed to get archive size: %w", err)
	}

	log.Printf("zip: archive key=%s size=%d", key, size)

	var readerAt io.ReaderAt
	if ras, ok := storage.(ReaderAtStorage); ok {
		readerAt, err = ras.NewReaderAt(ctx, key)
		if err != nil {
			return nil, fmt.Errorf("failed to create reader at: %w", err)
		}
	} else {
		// Fallback: download entire file (not ideal for large files)
		body, err := storage.GetObject(ctx, key)
		if err != nil {
			return nil, fmt.Errorf("failed to get archive: %w", err)
		}
		defer func() { _ = body.Close() }()
		data, err := io.ReadAll(body)
		if err != nil {
			return nil, fmt.Errorf("failed to read archive: %w", err)
		}
		readerAt = newBytesReaderAt(data)
	}

	zr, err := zip.NewReader(readerAt, size)
	if err != nil {
		return nil, fmt.Errorf("failed to read zip central directory: %w", err)
	}

	log.Printf("zip: central directory has %d files", len(zr.File))
	for i, f := range zr.File {
		if i < 10 {
			log.Printf("zip: file[%d] name=%q size=%d isDir=%v", i, cutText(f.Name), f.UncompressedSize64, f.FileInfo().IsDir())
		}
	}

	names := zipNames(zr.File)
	var root RootPrefixDetector
	for _, name := range names {
		root.Observe(name)
	}
	return &ZipExtractor{reader: zr, storage: storage, key: key, names: names, rootPrefix: root.Result(archiveFilename)}, nil
}

// ListEntries streams entries from the ZIP Central Directory one at a time.
// Of the entries stored under one path, all but the last are superseded.
// It reads nothing but the directory: where an entry's data starts costs a
// request to find out, so that waits until the entry is extracted.
func (z *ZipExtractor) ListEntries(ctx context.Context, yield func(entry ArchiveEntry) error) error {
	storedPath := func(i int) string {
		return StripPrefix(NormalizeSeparators(z.names[i]), z.rootPrefix)
	}
	winner := make(map[string]int, len(z.names))
	for i, f := range z.reader.File {
		if !f.FileInfo().IsDir() {
			winner[storedPath(i)] = i
		}
	}
	for i, f := range z.reader.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		isDir := f.FileInfo().IsDir()
		if err := yield(ArchiveEntry{
			Index:          i,
			Path:           z.names[i],
			Size:           int64(f.UncompressedSize64),
			CompressedSize: int64(f.CompressedSize64),
			IsDirectory:    isDir,
			Superseded:     !isDir && winner[storedPath(i)] != i,
			Offset:         -1,
			Method:         f.Method,
		}); err != nil {
			return err
		}
	}
	return nil
}

// dataOffset reads an entry's local header to find where its data starts. ok is
// false when the header is malformed, or when the directory names a position no
// archive can have.
func dataOffset(f *zip.File) (offset int64, ok bool, err error) {
	offset, err = f.DataOffset()
	if errors.Is(err, zip.ErrFormat) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("failed to read the local header of zip entry %q: %w", f.Name, err)
	}
	return offset, offset >= 0, nil
}

// ExtractEntry returns a reader for the given entry's uncompressed content.
//
// Fast path: one read of the entry's local header says where its compressed
// bytes start, and ONE ranged GET takes the whole span, which we decompress
// locally. Going through
// zip.File.Open instead would read via the io.ReaderAt, and flate consumes
// it in ~4 KiB chunks — every chunk became its own HTTPS Range request to
// R2 (a multi-MB entry cost thousands of round trips; extraction crawled
// at <1 MiB/s and a 200 GB archive would effectively never finish).
//
// Tradeoff: zip.File.Open verifies the entry CRC32; this path does not.
// Integrity is still covered end-to-end by the MD5 the caller computes for
// the manifest and R2's own checksums on upload.
func (z *ZipExtractor) ExtractEntry(ctx context.Context, entry ArchiveEntry) (io.ReadCloser, error) {
	if entry.Index < 0 || entry.Index >= len(z.reader.File) {
		return nil, fmt.Errorf("entry index %d out of range [0, %d)", entry.Index, len(z.reader.File))
	}

	f := z.reader.File[entry.Index]
	if entry.CompressedSize >= 0 && (entry.Method == zip.Store || entry.Method == zip.Deflate) {
		if entry.CompressedSize == 0 {
			return io.NopCloser(bytes.NewReader(nil)), nil
		}
		offset, ok, err := dataOffset(f)
		if err != nil {
			return nil, err
		}
		if ok {
			body, err := z.storage.GetObjectRange(ctx, z.key, offset, entry.CompressedSize)
			if err != nil {
				return nil, fmt.Errorf("failed to range-read zip entry %q: %w", entry.Path, err)
			}
			if entry.Method == zip.Store {
				return body, nil
			}
			return &flateEntryReader{fr: flate.NewReader(body), underlying: body}, nil
		}
	}

	// Slow path: malformed local header or exotic compression method. Let
	// archive/zip handle it through the ReaderAt.
	rc, err := f.Open()
	if err != nil {
		return nil, fmt.Errorf("failed to open zip entry %q: %w", entry.Path, err)
	}
	return rc, nil
}

// OpenRawDeflate implements RawDeflateExtractor: it returns the entry's
// compressed bytes exactly as stored (no decompression),
// plus the CRC-32 recorded in the central directory. The central directory
// is already in memory (z.reader), so resuming jobs whose entry list predates
// this field still get a correct CRC.
func (z *ZipExtractor) OpenRawDeflate(ctx context.Context, entry ArchiveEntry) (io.ReadCloser, uint32, bool, error) {
	if entry.Method != zip.Deflate || entry.CompressedSize <= 0 ||
		entry.Index < 0 || entry.Index >= len(z.reader.File) {
		return nil, 0, false, nil
	}
	f := z.reader.File[entry.Index]
	offset, ok, err := dataOffset(f)
	if err != nil {
		return nil, 0, true, err
	}
	if !ok {
		return nil, 0, false, nil
	}
	body, err := z.storage.GetObjectRange(ctx, z.key, offset, entry.CompressedSize)
	if err != nil {
		return nil, 0, true, fmt.Errorf("failed to range-read zip entry %q: %w", entry.Path, err)
	}
	return body, f.CRC32, true, nil
}

// flateEntryReader streams a deflate-compressed zip entry and closes both
// the decompressor and the underlying HTTP body.
type flateEntryReader struct {
	fr         io.ReadCloser
	underlying io.ReadCloser
}

func (r *flateEntryReader) Read(p []byte) (int, error) {
	return r.fr.Read(p)
}

func (r *flateEntryReader) Close() error {
	err := r.fr.Close()
	if cerr := r.underlying.Close(); err == nil {
		err = cerr
	}
	return err
}

// errOutsideArchive refuses a position that only a damaged directory can name. A
// store may answer such a range with the whole archive.
var errOutsideArchive = fmt.Errorf("position outside the archive: %w", zip.ErrFormat)

// bytesReaderAt wraps a byte slice as io.ReaderAt (fallback for non-ReaderAtStorage).
type bytesReaderAt struct {
	data []byte
}

func newBytesReaderAt(data []byte) *bytesReaderAt {
	return &bytesReaderAt{data: data}
}

func (b *bytesReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 {
		return 0, errOutsideArchive
	}
	if off >= int64(len(b.data)) {
		return 0, io.EOF
	}
	n := copy(p, b.data[off:])
	if n < len(p) {
		return n, io.EOF
	}
	return n, nil
}
