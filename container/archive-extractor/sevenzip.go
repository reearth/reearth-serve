package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"log"
)

var sevenZipSignature = []byte{'7', 'z', 0xbc, 0xaf, 0x27, 0x1c}

const sevenZipSignatureSize = 32

// SevenZipExtractor implements ArchiveExtractor for 7z files. Files share
// compressed streams, so extraction runs front to back.
type SevenZipExtractor struct {
	storage ObjectStorage
	key     string
	header  *sevenZipHeader
}

// NewSevenZipExtractor reads and checks the header of the archive.
func NewSevenZipExtractor(ctx context.Context, storage ObjectStorage, key string, limits ExtractionLimits) (*SevenZipExtractor, error) {
	size, err := storage.HeadObject(ctx, key)
	if err != nil {
		return nil, fmt.Errorf("failed to get archive size: %w", err)
	}
	z := &SevenZipExtractor{storage: storage, key: key}
	if z.header, err = z.readHeader(ctx, size, limits); err != nil {
		return nil, fmt.Errorf("failed to read 7z header: %w", err)
	}
	log.Printf("7z: header lists %d entries in %d folders", z.header.files, len(z.header.folders))
	return z, nil
}

func (z *SevenZipExtractor) readHeader(ctx context.Context, archiveSize int64, limits ExtractionLimits) (*sevenZipHeader, error) {
	if archiveSize < sevenZipSignatureSize {
		return nil, errSevenZipCutShort
	}
	start, err := z.readRange(ctx, 0, sevenZipSignatureSize)
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(start[:6], sevenZipSignature) {
		return nil, errors.New("not a 7z archive")
	}
	if start[6] != 0 {
		return nil, fmt.Errorf("%w: 7z version %d.%d", errArchiveUnsupported, start[6], start[7])
	}
	if crc32.ChecksumIEEE(start[12:]) != binary.LittleEndian.Uint32(start[8:]) {
		return nil, errors.New("start header checksum mismatch")
	}
	offset := binary.LittleEndian.Uint64(start[12:])
	size := binary.LittleEndian.Uint64(start[20:])
	if size == 0 {
		return &sevenZipHeader{}, nil
	}
	if size > maxSevenZipHeader {
		return nil, errSevenZipHeaderSize(size)
	}
	left := uint64(archiveSize - sevenZipSignatureSize)
	if offset > left || size > left-offset {
		return nil, errSevenZipCutShort
	}
	b, err := z.readRange(ctx, int64(sevenZipSignatureSize+offset), int64(size))
	if err != nil {
		return nil, err
	}
	if crc32.ChecksumIEEE(b) != binary.LittleEndian.Uint32(start[28:]) {
		return nil, errors.New("header checksum mismatch")
	}
	if b[0] == sevenZipEncodedHeaderID {
		if b, err = z.decodeHeader(ctx, b, archiveSize, limits); err != nil {
			return nil, err
		}
	}
	return parseSevenZipHeader(b, archiveSize, limits)
}

func (z *SevenZipExtractor) decodeHeader(ctx context.Context, b []byte, archiveSize int64, limits ExtractionLimits) ([]byte, error) {
	folder, checksum, err := parseEncodedSevenZipHeader(b, archiveSize, limits)
	if err != nil {
		return nil, err
	}
	r, err := z.openFolder(ctx, folder)
	if err != nil {
		return nil, err
	}
	defer func() { _ = r.Close() }()
	// ReadAll grows with the data, so a false size costs no memory.
	decoded, err := io.ReadAll(r)
	if err != nil {
		return nil, fmt.Errorf("failed to decode header: %w", err)
	}
	if !checksum.matches(crc32.ChecksumIEEE(decoded)) {
		return nil, errors.New("decoded header checksum mismatch")
	}
	return decoded, nil
}

func (z *SevenZipExtractor) readRange(ctx context.Context, offset, size int64) ([]byte, error) {
	body, err := z.storage.GetObjectRange(ctx, z.key, offset, size)
	if err != nil {
		return nil, err
	}
	defer func() { _ = body.Close() }()
	b := make([]byte, size)
	if _, err := io.ReadFull(body, b); err != nil {
		return nil, unexpectedEOF(err)
	}
	return b, nil
}

type folderReader struct {
	io.Reader
	io.Closer
}

func (z *SevenZipExtractor) openFolder(ctx context.Context, f *sevenZipFolder) (*folderReader, error) {
	body := io.NopCloser(bytes.NewReader(nil))
	if f.packed > 0 {
		var err error
		if body, err = z.storage.GetObjectRange(ctx, z.key, f.offset, f.packed); err != nil {
			return nil, fmt.Errorf("failed to range-read 7z folder: %w", err)
		}
	}
	r := io.LimitReader(body, f.packed)
	for _, c := range f.coders {
		decoded, err := c.codec.open(c, r)
		if err != nil {
			_ = body.Close()
			return nil, fmt.Errorf("failed to open 7z %s stream: %w", c.codec.name, err)
		}
		r = &exactReader{r: decoded, left: c.size}
	}
	return &folderReader{Reader: r, Closer: body}, nil
}

func sevenZipEntry(h *sevenZipHeader, f sevenZipFile) ArchiveEntry {
	var size int64
	if f.stream >= 0 {
		size = h.streams[f.stream].size
	}
	return ArchiveEntry{
		Index:          f.index,
		Path:           f.path,
		NormalizedPath: f.path,
		Size:           size,
		// The files of a folder are compressed together.
		CompressedSize: size,
		IsDirectory:    f.isDirectory,
		Offset:         -1,
	}
}

// ListEntries lists the entries from the header alone.
func (z *SevenZipExtractor) ListEntries(ctx context.Context, yield func(entry ArchiveEntry) error) error {
	return z.header.eachFile(func(f sevenZipFile) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		return yield(sevenZipEntry(z.header, f))
	})
}

// ExtractAllSequential decodes each folder once and passes its files to fn. A
// file whose checksum does not match fails alone; a stream that cannot be
// decoded further ends the run.
func (z *SevenZipExtractor) ExtractAllSequential(ctx context.Context, fn func(entry ArchiveEntry, r io.Reader) error) error {
	streams := &sevenZipStreams{z: z, folder: -1}
	defer streams.close()
	return z.header.eachFile(func(f sevenZipFile) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		entry := sevenZipEntry(z.header, f)
		if f.stream < 0 {
			return fn(entry, bytes.NewReader(nil))
		}
		r, err := streams.open(ctx, f.stream)
		if err != nil {
			return err
		}
		if err := fn(entry, r); err != nil {
			return err
		}
		if _, err := io.Copy(io.Discard, r); err != nil && !errors.Is(err, errSevenZipChecksum) {
			return fmt.Errorf("failed to decode 7z entry %d: %w", f.index, err)
		}
		return nil
	})
}

// ExtractEntry decodes the entry's folder up to the end of the entry. Prefer
// ExtractAllSequential for more than one entry.
func (z *SevenZipExtractor) ExtractEntry(ctx context.Context, entry ArchiveEntry) (io.ReadCloser, error) {
	var found *sevenZipFile
	err := z.header.eachFile(func(f sevenZipFile) error {
		if f.index == entry.Index {
			found = &f
			return errStopListing
		}
		return nil
	})
	switch {
	case err != nil && !errors.Is(err, errStopListing):
		return nil, err
	case found == nil:
		return nil, fmt.Errorf("entry index %d not found", entry.Index)
	case found.isDirectory:
		return nil, fmt.Errorf("entry %q is a directory", entry.Path)
	case found.stream < 0:
		return io.NopCloser(bytes.NewReader(nil)), nil
	}
	streams := &sevenZipStreams{z: z, folder: -1}
	r, err := streams.open(ctx, found.stream)
	if err != nil {
		streams.close()
		return nil, err
	}
	return &entryReader{Reader: r, cleanup: streams.close}, nil
}

var errStopListing = errors.New("stop listing")

// sevenZipStreams opens the streams of an archive in ascending order.
type sevenZipStreams struct {
	z      *SevenZipExtractor
	folder int // the open folder, or -1
	r      *folderReader
	next   int // the stream r is at
}

func (s *sevenZipStreams) open(ctx context.Context, stream int) (io.Reader, error) {
	h := s.z.header
	at := max(s.folder, 0)
	for stream >= h.folders[at].firstStream+h.folders[at].streams {
		at++
	}
	if at != s.folder {
		s.close()
		r, err := s.z.openFolder(ctx, &h.folders[at])
		if err != nil {
			return nil, err
		}
		s.folder, s.r, s.next = at, r, h.folders[at].firstStream
	}
	for ; s.next < stream; s.next++ {
		if _, err := io.CopyN(io.Discard, s.r, h.streams[s.next].size); err != nil {
			return nil, fmt.Errorf("failed to skip 7z stream %d: %w", s.next, unexpectedEOF(err))
		}
	}
	s.next++
	return &checkedReader{r: s.r, left: h.streams[stream].size, want: h.streams[stream].checksum}, nil
}

func (s *sevenZipStreams) close() {
	if s.r != nil {
		_ = s.r.Close()
		s.r = nil
	}
}

var errSevenZipChecksum = errors.New("crc32 mismatch: the data differs from what the 7z header records")

// checkedReader returns one file's data. It withholds the last read when the
// checksum does not match, because an object store commits a sized upload as
// soon as its last byte arrives.
type checkedReader struct {
	r    io.Reader
	left int64
	sum  uint32
	want optionalCRC
	err  error
}

func (c *checkedReader) Read(p []byte) (int, error) {
	if c.err != nil {
		return 0, c.err
	}
	if len(p) == 0 {
		return 0, nil
	}
	var n int
	if c.left > 0 {
		n, c.err = c.r.Read(p[:min(int64(len(p)), c.left)])
		c.left -= int64(n)
		c.sum = crc32.Update(c.sum, crc32.IEEETable, p[:n])
		if c.left > 0 {
			c.err = unexpectedEOF(c.err)
			return n, c.err
		}
	}
	c.err = io.EOF
	if !c.want.matches(c.sum) {
		c.err = errSevenZipChecksum
		return 0, c.err
	}
	return n, nil
}
