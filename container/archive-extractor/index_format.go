package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"math"
	"slices"
	"unicode/utf8"
)

// Container index v2 (SRVCIDX2), one immutable object:
//
//	[header][root prefix][entry fence][entry pages][segment fence][segment pages][windows]
//
// Entry fence and pages are those of v1 (core/archive/index-format.ts). All
// integers are little endian.
const (
	indexHeaderBytes  = 160
	indexPageEntries  = 256
	maxIndexPageBytes = 2 << 20
	maxIndexFenceEnd  = 16 << 20
	entryRecordBytes  = 52
	entryFenceBytes   = 20

	segmentRecordBytes = 48
	segmentFenceBytes  = 24
	indexPageSegments  = 512

	maxIndexETag = 44
)

type indexFormat uint8

const (
	formatTar   indexFormat = 2
	formatTarGz indexFormat = 3
	formatPack  indexFormat = 4
)

func (f indexFormat) String() string {
	return map[indexFormat]string{formatTar: "tar", formatTarGz: "tar.gz", formatPack: "pack"}[f]
}

// indexCaps bounds what an index build holds. With the defaults and N entries
// that is 56 N bytes of records and order, 256 MiB of names and 384 MiB of
// segment records. While they grow and pages are made, up to three times that.
// Windows wait on disk.
type indexCaps struct {
	nameBytes    int
	segments     int
	windowBytes  int64
	segmentBytes int64 // decoded
	segmentData  int64 // compressed
	packBytes    int64
}

var defaultIndexCaps = indexCaps{
	nameBytes:    256 << 20,
	segments:     8 << 20,
	windowBytes:  4 << 30,
	segmentBytes: 32 << 20,
	segmentData:  64 << 20,
	packBytes:    maxMultipartParts * multipartPartSize,
}

var errNotIndexable = errors.New("archive does not fit in a container index")

// entryTable collects entries in archive order. Records have the layout of a
// page, with name offsets into names.
type entryTable struct {
	records  []byte
	names    []byte
	maxNames int
}

func (t *entryTable) len() int { return len(t.records) / entryRecordBytes }

func (t *entryTable) record(i int) []byte {
	return t.records[i*entryRecordBytes:][:entryRecordBytes]
}

func (t *entryTable) name(i int) []byte {
	r := t.record(i)
	return t.names[binary.LittleEndian.Uint32(r):][:binary.LittleEndian.Uint32(r[44:])]
}

type indexedData struct {
	offset int64
	size   int64
	crc    uint32
}

func (t *entryTable) add(index int, rawPath string, d indexedData) error {
	if !utf8.ValidString(rawPath) {
		return fmt.Errorf("%w: the name of entry %d is not valid UTF-8", errNotIndexable, index)
	}
	if len(rawPath) > t.maxNames-len(t.names) {
		return fmt.Errorf("%w: more than %d bytes of names", errNotIndexable, t.maxNames)
	}
	var r [entryRecordBytes]byte
	binary.LittleEndian.PutUint32(r[0:], uint32(len(t.names)))
	binary.LittleEndian.PutUint32(r[12:], d.crc)
	putFloat(r[16:], d.size)
	putFloat(r[24:], d.size)
	putFloat(r[32:], d.offset)
	binary.LittleEndian.PutUint32(r[40:], uint32(index))
	binary.LittleEndian.PutUint32(r[44:], uint32(len(rawPath)))
	t.records = append(t.records, r[:]...)
	t.names = append(t.names, rawPath...)
	return nil
}

// sorted turns raw paths into the paths extraction stores and returns the
// entries in path order: the last of equal paths, and none that extraction
// refuses.
func (t *entryTable) sorted(rootPrefix string) []uint32 {
	order := make([]uint32, 0, t.len())
	for i := range t.len() {
		raw := t.name(i)
		path, err := EntryKeyPath(string(raw), rootPrefix)
		if err != nil {
			continue
		}
		// Cleaning a path never makes it longer.
		binary.LittleEndian.PutUint32(t.record(i)[44:], uint32(copy(raw, path)))
		order = append(order, uint32(i))
	}
	slices.SortFunc(order, func(a, b uint32) int {
		if c := bytes.Compare(t.name(int(a)), t.name(int(b))); c != 0 {
			return c
		}
		return int(a) - int(b)
	})
	kept := order[:0]
	for k, i := range order {
		if k+1 < len(order) && bytes.Equal(t.name(int(i)), t.name(int(order[k+1]))) {
			continue
		}
		kept = append(kept, i)
	}
	return kept
}

// segment is a part of the data object that decodes on its own.
type segment struct {
	logical    int64
	logicalLen int64
	data       int64
	dataLen    int64
	crc        uint32
	bit        uint8 // bits of the first data byte that belong to the previous segment
	endsMember bool
	window     []byte
}

// segmentTable holds records without their window offsets, which depend on
// where the windows start.
type segmentTable struct {
	records     []byte
	windows     io.Writer
	windowBytes int64
	caps        indexCaps
}

func (t *segmentTable) len() int { return len(t.records) / segmentRecordBytes }

func (t *segmentTable) add(s segment) error {
	if s.dataLen > t.caps.segmentData {
		return fmt.Errorf("%w: a segment has %d bytes of data", errNeedsPack, s.dataLen)
	}
	if t.len() >= t.caps.segments || int64(len(s.window)) > t.caps.windowBytes-t.windowBytes {
		return fmt.Errorf("%w: too many segments", errNeedsPack)
	}
	var r [segmentRecordBytes]byte
	putFloat(r[0:], s.logical)
	putFloat(r[8:], s.data)
	binary.LittleEndian.PutUint32(r[24:], uint32(s.dataLen))
	binary.LittleEndian.PutUint32(r[28:], uint32(s.logicalLen))
	binary.LittleEndian.PutUint32(r[32:], s.crc)
	binary.LittleEndian.PutUint32(r[36:], crc32.ChecksumIEEE(s.window))
	binary.LittleEndian.PutUint16(r[40:], uint16(len(s.window)))
	r[42] = s.bit
	if s.endsMember {
		r[43] = 1
	}
	t.records = append(t.records, r[:]...)
	if len(s.window) == 0 {
		return nil
	}
	t.windowBytes += int64(len(s.window))
	if _, err := t.windows.Write(s.window); err != nil {
		return fmt.Errorf("failed to keep a window: %w", err)
	}
	return nil
}

// containerIndex is everything an index object holds.
type containerIndex struct {
	format      indexFormat
	etag        string
	sourceSize  int64
	logicalSize int64
	dataSize    int64
	recordsSeen int64
	rootPrefix  string
	entries     *entryTable
	order       []uint32
	segments    *segmentTable
	windows     io.Reader
}

func (x *containerIndex) entryPage(p int) []byte {
	order := x.order[p*indexPageEntries : min((p+1)*indexPageEntries, len(x.order))]
	var page, names []byte
	for _, i := range order {
		at := len(page)
		page = append(page, x.entries.record(int(i))...)
		binary.LittleEndian.PutUint32(page[at:], uint32(len(names)))
		names = append(names, x.entries.name(int(i))...)
	}
	return append(page, names...)
}

// writeTo encodes the index. Its size is not known before, but the bytes are a
// pure function of x.
func (x *containerIndex) writeTo(w io.Writer) error {
	if len(x.etag) > maxIndexETag || len(x.rootPrefix) > math.MaxUint16 {
		return fmt.Errorf("%w: etag or root prefix too long", errNotIndexable)
	}
	pageCount := pages(len(x.order), indexPageEntries)
	var fence, firstNames []byte
	for p := range pageCount {
		page := x.entryPage(p)
		if len(page) > maxIndexPageBytes {
			return fmt.Errorf("%w: a page of %d bytes", errNotIndexable, len(page))
		}
		first := x.entries.name(int(x.order[p*indexPageEntries]))
		var r [entryFenceBytes]byte
		binary.LittleEndian.PutUint32(r[8:], uint32(len(page)))
		binary.LittleEndian.PutUint32(r[12:], crc32.ChecksumIEEE(page))
		binary.LittleEndian.PutUint32(r[16:], uint32(len(first)))
		fence = append(fence, r[:]...)
		firstNames = append(firstNames, first...)
	}
	fenceEnd := int64(indexHeaderBytes + len(x.rootPrefix) + len(fence) + len(firstNames))
	if fenceEnd > maxIndexFenceEnd {
		return fmt.Errorf("%w: page names of %d bytes", errNotIndexable, len(firstNames))
	}
	at := fenceEnd
	for r := range slices.Chunk(fence, entryFenceBytes) {
		putFloat(r, at)
		at += int64(binary.LittleEndian.Uint32(r[8:]))
	}

	segmentFence := x.finishSegments(at)

	var h [indexHeaderBytes]byte
	copy(h[:], "SRVCIDX2")
	binary.LittleEndian.PutUint16(h[8:], 2)
	h[10] = byte(x.format)
	binary.LittleEndian.PutUint16(h[12:], indexPageEntries)
	binary.LittleEndian.PutUint16(h[14:], uint16(len(x.rootPrefix)))
	binary.LittleEndian.PutUint32(h[16:], uint32(len(x.order)))
	binary.LittleEndian.PutUint32(h[20:], uint32(pageCount))
	putFloat(h[24:], x.recordsSeen)
	putFloat(h[32:], x.sourceSize)
	putFloat(h[40:], x.logicalSize)
	putFloat(h[48:], x.dataSize)
	putFloat(h[56:], at)
	putFloat(h[64:], fenceEnd)
	fenceCRC := crc32.ChecksumIEEE([]byte(x.rootPrefix))
	fenceCRC = crc32.Update(fenceCRC, crc32.IEEETable, fence)
	fenceCRC = crc32.Update(fenceCRC, crc32.IEEETable, firstNames)
	binary.LittleEndian.PutUint32(h[72:], fenceCRC)
	h[76] = byte(len(x.etag))
	copy(h[80:], x.etag)
	binary.LittleEndian.PutUint32(h[124:], uint32(x.segments.len()))
	binary.LittleEndian.PutUint32(h[128:], crc32.ChecksumIEEE(segmentFence))
	binary.LittleEndian.PutUint32(h[156:], crc32.ChecksumIEEE(h[:156]))

	for _, part := range [][]byte{h[:], []byte(x.rootPrefix), fence, firstNames} {
		if _, err := w.Write(part); err != nil {
			return err
		}
	}
	for p := range pageCount {
		if _, err := w.Write(x.entryPage(p)); err != nil {
			return err
		}
	}
	for _, part := range [][]byte{segmentFence, x.segments.records} {
		if _, err := w.Write(part); err != nil {
			return err
		}
	}
	if x.segments.windowBytes == 0 {
		return nil
	}
	_, err := io.CopyN(w, x.windows, x.segments.windowBytes)
	return err
}

// finishSegments fills in the window offsets and returns the segment fence,
// which starts at fenceAt.
func (x *containerIndex) finishSegments(fenceAt int64) []byte {
	pageAt := fenceAt + int64(pages(x.segments.len(), indexPageSegments)*segmentFenceBytes)
	windowAt := pageAt + int64(len(x.segments.records))
	for r := range slices.Chunk(x.segments.records, segmentRecordBytes) {
		if length := binary.LittleEndian.Uint16(r[40:]); length > 0 {
			putFloat(r[16:], windowAt)
			windowAt += int64(length)
		}
	}
	var fence []byte
	for page := range slices.Chunk(x.segments.records, indexPageSegments*segmentRecordBytes) {
		var r [segmentFenceBytes]byte
		putFloat(r[0:], pageAt)
		copy(r[8:16], page) // the first segment's logical offset
		binary.LittleEndian.PutUint32(r[16:], uint32(len(page)))
		binary.LittleEndian.PutUint32(r[20:], crc32.ChecksumIEEE(page))
		fence = append(fence, r[:]...)
		pageAt += int64(len(page))
	}
	return fence
}

func pages(n, perPage int) int { return (n + perPage - 1) / perPage }

func putFloat(b []byte, v int64) {
	binary.LittleEndian.PutUint64(b, math.Float64bits(float64(v)))
}
