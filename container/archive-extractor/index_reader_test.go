package main

import (
	"bytes"
	"compress/flate"
	"context"
	"crypto/md5"
	"encoding/binary"
	"fmt"
	"hash/crc32"
	"io"
	"math"
	"testing"
)

// taggedStorage reports an etag with every read, as R2 does.
type taggedStorage struct {
	ObjectStorage
	mem *MemoryStorage
}

func newTaggedStorage() taggedStorage {
	mem := NewMemoryStorage()
	return taggedStorage{mem, mem}
}

type taggedBody struct {
	io.ReadCloser
	info objectInfo
}

func (b taggedBody) objectInfo() objectInfo { return b.info }

func (s taggedStorage) tag(key string, body io.ReadCloser, err error) (io.ReadCloser, error) {
	if err != nil {
		return nil, err
	}
	data, _ := s.mem.GetData(key)
	return taggedBody{body, objectInfo{size: int64(len(data)), etag: fmt.Sprintf(`"%x"`, md5.Sum(data))}}, nil
}

func (s taggedStorage) GetObject(ctx context.Context, key string) (io.ReadCloser, error) {
	body, err := s.ObjectStorage.GetObject(ctx, key)
	return s.tag(key, body, err)
}

func (s taggedStorage) GetObjectRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error) {
	body, err := s.ObjectStorage.GetObjectRange(ctx, key, offset, length)
	return s.tag(key, body, err)
}

type parsedEntry struct {
	path   string
	index  uint32
	size   int64
	offset int64
	crc    uint32
}

type parsedIndex struct {
	format      indexFormat
	etag        string
	rootPrefix  string
	recordsSeen int64
	sourceSize  int64
	logicalSize int64
	dataSize    int64
	entries     []parsedEntry
	segments    []segment
}

func getFloat(b []byte) int64 { return int64(math.Float64frombits(binary.LittleEndian.Uint64(b))) }

// parseIndex reads an index as the contract describes it and fails on any
// checksum, offset or order that is wrong.
func parseIndex(t testing.TB, b []byte) parsedIndex {
	t.Helper()
	le := binary.LittleEndian
	must := func(ok bool, format string, args ...any) {
		t.Helper()
		if !ok {
			t.Fatalf("index: "+format, args...)
		}
	}
	must(len(b) >= 160 && string(b[:8]) == "SRVCIDX2" && le.Uint16(b[8:]) == 2, "header")
	must(le.Uint32(b[156:]) == crc32.ChecksumIEEE(b[:156]), "header CRC")
	must(le.Uint16(b[12:]) == 256, "page entries")
	must(bytes.Equal(b[132:156], make([]byte, 24)) && b[11] == 0, "reserved bytes")
	count, pageCount := int(le.Uint32(b[16:])), int(le.Uint32(b[20:]))
	x := parsedIndex{
		format:      indexFormat(b[10]),
		etag:        string(b[80:][:b[76]]),
		recordsSeen: getFloat(b[24:]),
		sourceSize:  getFloat(b[32:]),
		logicalSize: getFloat(b[40:]),
		dataSize:    getFloat(b[48:]),
	}
	at := 160 + int(le.Uint16(b[14:]))
	x.rootPrefix = string(b[160:at])
	fenceEnd := getFloat(b[64:])
	must(le.Uint32(b[72:]) == crc32.ChecksumIEEE(b[160:fenceEnd]), "fence CRC")
	must(pageCount == (count+255)/256, "page count %d for %d entries", pageCount, count)

	firstName := at + 20*pageCount
	pageAt := fenceEnd
	for p := range pageCount {
		f := b[at+20*p:]
		must(getFloat(f) == pageAt, "page %d offset", p)
		page := b[pageAt:][:le.Uint32(f[8:])]
		must(le.Uint32(f[12:]) == crc32.ChecksumIEEE(page), "page %d CRC", p)
		n := min(256, count-256*p)
		names := page[52*n:]
		first := string(b[firstName:][:le.Uint32(f[16:])])
		firstName += len(first)
		heap := 0
		for i := range n {
			r := page[52*i:][:52]
			must(int(le.Uint32(r)) == heap, "name offset")
			e := parsedEntry{
				path:   string(names[heap:][:le.Uint32(r[44:])]),
				crc:    le.Uint32(r[12:]),
				size:   getFloat(r[24:]),
				offset: getFloat(r[32:]),
				index:  le.Uint32(r[40:]),
			}
			heap += len(e.path)
			must(getFloat(r[16:]) == e.size && bytes.Equal(r[4:12], make([]byte, 8)) && le.Uint32(r[48:]) == 0, "entry %q", e.path)
			must(e.offset+e.size <= x.logicalSize, "entry %q ends after the data", e.path)
			must(i > 0 || e.path == first, "first name of page %d", p)
			must(len(x.entries) == 0 || x.entries[len(x.entries)-1].path < e.path, "order at %q", e.path)
			x.entries = append(x.entries, e)
		}
		must(heap == len(names), "name heap")
		pageAt += int64(len(page))
	}
	must(int64(firstName) == fenceEnd, "fence end")

	segmentCount := int(le.Uint32(b[124:]))
	segmentPages := (segmentCount + 511) / 512
	must(getFloat(b[56:]) == pageAt, "segment fence offset")
	fence := b[pageAt:][:24*segmentPages]
	must(le.Uint32(b[128:]) == crc32.ChecksumIEEE(fence), "segment fence CRC")
	pageAt += int64(len(fence))
	windowAt := pageAt + int64(48*segmentCount)
	logical := int64(0)
	for p := range segmentPages {
		f := fence[24*p:]
		page := b[pageAt:][:le.Uint32(f[16:])]
		must(getFloat(f) == pageAt && le.Uint32(f[20:]) == crc32.ChecksumIEEE(page), "segment page %d", p)
		must(len(page) == 48*min(512, segmentCount-512*p), "segment page length")
		must(getFloat(f[8:]) == getFloat(page), "segment page %d first offset", p)
		for at := 0; at < len(page); at += 48 {
			r := page[at:][:48]
			s := segment{
				logical: getFloat(r), data: getFloat(r[8:]),
				dataLen: int64(le.Uint32(r[24:])), logicalLen: int64(le.Uint32(r[28:])),
				crc: le.Uint32(r[32:]), bit: r[42], endsMember: r[43] == 1,
			}
			must(s.logical == logical && s.logicalLen > 0 && s.logicalLen <= 32<<20, "segment at %d", s.logical)
			must(s.data+s.dataLen <= x.dataSize && s.bit < 8 && le.Uint32(r[44:]) == 0, "segment data at %d", s.logical)
			logical += s.logicalLen
			if n := int64(le.Uint16(r[40:])); n > 0 {
				must(getFloat(r[16:]) == windowAt, "window offset")
				s.window = b[windowAt:][:n]
				windowAt += n
			} else {
				must(getFloat(r[16:]) == 0, "window offset without a window")
			}
			must(le.Uint32(r[36:]) == crc32.ChecksumIEEE(s.window), "window CRC")
			x.segments = append(x.segments, s)
		}
		pageAt += int64(len(page))
	}
	must(windowAt == int64(len(b)), "index is %d bytes, its parts end at %d", len(b), windowAt)
	must(x.format == formatTar && segmentCount == 0 || x.format != formatTar && logical == x.logicalSize, "segments cover %d of %d bytes", logical, x.logicalSize)
	return x
}

// logicalData decodes every segment on its own.
func (x parsedIndex) logicalData(t testing.TB, data []byte) []byte {
	t.Helper()
	if int64(len(data)) != x.dataSize {
		t.Fatalf("data object is %d bytes, index says %d", len(data), x.dataSize)
	}
	if x.format == formatTar {
		return data
	}
	var out []byte
	for _, s := range x.segments {
		r := flate.NewReader(resumeAt(data[s.data:][:s.dataLen], int(s.bit), s.window))
		got := make([]byte, int64(len(s.window))+s.logicalLen)
		if _, err := io.ReadFull(r, got); err != nil {
			t.Fatalf("segment at %d: %v", s.logical, err)
		}
		got = got[len(s.window):]
		if crc32.ChecksumIEEE(got) != s.crc {
			t.Fatalf("segment at %d: wrong CRC", s.logical)
		}
		if n, err := r.Read(make([]byte, 1)); s.endsMember && (n != 0 || err != io.EOF) {
			t.Fatalf("segment at %d: %d bytes, %v after the end of its member", s.logical, n, err)
		}
		out = append(out, got...)
	}
	return out
}

// contents reads every entry through the index.
func (x parsedIndex) contents(t testing.TB, data []byte) map[string][]byte {
	t.Helper()
	logical := x.logicalData(t, data)
	files := map[string][]byte{}
	for _, e := range x.entries {
		files[e.path] = logical[e.offset:][:e.size]
		if crc32.ChecksumIEEE(files[e.path]) != e.crc {
			t.Fatalf("%q: wrong CRC", e.path)
		}
	}
	return files
}
