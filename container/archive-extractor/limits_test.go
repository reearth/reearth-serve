package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"math/rand/v2"
	"strings"
	"sync/atomic"
	"testing"
)

type zeroReader struct{}

func (zeroReader) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

// rawEntry is a zip entry whose headers are written exactly as given.
type rawEntry struct {
	name     string
	method   uint16
	declared uint64
	crc      uint32
	data     []byte
}

func rawZip(t *testing.T, entries ...rawEntry) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, e := range entries {
		w, err := zw.CreateRaw(&zip.FileHeader{
			Name:               e.name,
			Method:             e.method,
			CRC32:              e.crc,
			CompressedSize64:   uint64(len(e.data)),
			UncompressedSize64: e.declared,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(e.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// deflatedZeros is an entry of actual zero bytes whose headers declare
// declared bytes. The CRC-32 matches the actual data.
func deflatedZeros(t *testing.T, name string, declared uint64, actual int64) rawEntry {
	t.Helper()
	var raw bytes.Buffer
	fw, err := flate.NewWriter(&raw, flate.BestCompression)
	if err != nil {
		t.Fatal(err)
	}
	crc := crc32.NewIEEE()
	if _, err := io.CopyN(io.MultiWriter(fw, crc), zeroReader{}, actual); err != nil {
		t.Fatal(err)
	}
	if err := fw.Close(); err != nil {
		t.Fatal(err)
	}
	return rawEntry{name: name, method: zip.Deflate, declared: declared, crc: crc.Sum32(), data: raw.Bytes()}
}

// shareEntryData lists the only entry of archive once per name, every listing
// pointing at the same data. Names must be as long as the original one.
func shareEntryData(t *testing.T, archive []byte, names ...string) []byte {
	t.Helper()
	const endRecordSize, nameOffset = 22, 46
	end := bytes.Clone(archive[len(archive)-endRecordSize:])
	dirStart := binary.LittleEndian.Uint32(end[16:])
	record := archive[dirStart : len(archive)-endRecordSize]

	out := bytes.Clone(archive[:dirStart])
	for _, name := range names {
		r := bytes.Clone(record)
		if len(name) != int(binary.LittleEndian.Uint16(r[28:])) {
			t.Fatalf("name %q does not fit the directory record", name)
		}
		copy(r[nameOffset:], name)
		out = append(out, r...)
	}
	binary.LittleEndian.PutUint16(end[8:], uint16(len(names)))
	binary.LittleEndian.PutUint16(end[10:], uint16(len(names)))
	binary.LittleEndian.PutUint32(end[12:], uint32(len(record)*len(names)))
	return append(out, end...)
}

// zerosTar holds hdr.Size zero bytes under each header.
func zerosTar(t *testing.T, headers ...*tar.Header) []byte {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, hdr := range headers {
		hdr.Mode = 0o644
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := io.CopyN(tw, zeroReader{}, hdr.Size); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func zerosTarGz(t *testing.T, headers ...*tar.Header) []byte {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if _, err := gw.Write(zerosTar(t, headers...)); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func runArchive(t *testing.T, storage ObjectStorage, assetID, filename string, archive []byte, cfg ExtractionConfig) error {
	t.Helper()
	ctx := context.Background()
	key := "assets/" + assetID + "/" + filename
	if err := storage.PutObject(ctx, key, bytes.NewReader(archive), int64(len(archive)), "application/octet-stream", nil); err != nil {
		t.Fatal(err)
	}
	cfg.AssetID = assetID
	cfg.ArchiveKey = key
	cfg.ArchiveFilename = filename
	cfg.ArchiveFormat = DetectArchiveFormat(filename)
	return NewExtractionWorker(storage, cfg).Run(ctx)
}

func extractedFiles(mem *MemoryStorage, assetID string) []string {
	var out []string
	for _, k := range mem.Keys() {
		if strings.HasPrefix(k, "assets/"+assetID+"/files/") {
			out = append(out, k)
		}
	}
	return out
}

func assertRefused(t *testing.T, err error, mem *MemoryStorage, assetID, envVar string) {
	t.Helper()
	if !errors.Is(err, errArchiveLimit) {
		t.Fatalf("Run error = %v, want errArchiveLimit", err)
	}
	if !strings.Contains(err.Error(), envVar) {
		t.Errorf("error %q does not name %s", err, envVar)
	}
	if got := extractedFiles(mem, assetID); len(got) > 0 {
		t.Errorf("refused archive still wrote files: %v", got)
	}
	if _, ok := mem.GetData("assets/" + assetID + "/_archive/_entry_list.jsonl"); ok {
		t.Error("refused archive kept its entry list")
	}
}

func assertExtracted(t *testing.T, err error, mem *MemoryStorage, assetID string, want int) {
	t.Helper()
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if got := extractedFiles(mem, assetID); len(got) != want {
		t.Errorf("extracted %v, want %d files", got, want)
	}
}

func assertNothingStored(t *testing.T, err error, mem *MemoryStorage, assetID string, failed int, reason string) {
	t.Helper()
	if !errors.Is(err, errNothingStored) || !strings.Contains(err.Error(), fmt.Sprintf("the first of %d: ", failed)) || !strings.Contains(err.Error(), reason) {
		t.Fatalf("Run error = %v, want that none of %d files was stored because of %q", err, failed, reason)
	}
	if got := extractedFiles(mem, assetID); len(got) != 0 {
		t.Errorf("extracted %v, want no files", got)
	}
}

func TestZipAboveTheByteCapIsRefused(t *testing.T) {
	const mib = 1 << 20
	incompressible := make([]byte, mib)
	_, _ = rand.NewChaCha8([32]byte{}).Read(incompressible)
	small := deflatedZeros(t, "0.gml", 2048, 2048)
	small.data = append(small.data, incompressible...)

	for _, tc := range []struct {
		name    string
		cap     int64
		archive []byte
	}{
		{"declared total", 2 * mib, rawZip(t,
			deflatedZeros(t, "a.bin", mib, mib),
			deflatedZeros(t, "b.bin", mib, mib),
			deflatedZeros(t, "c.bin", mib, mib))},
		{"declared size above MaxInt64", 2 * mib, rawZip(t, deflatedZeros(t, "a.bin", 1<<63, 1024))},
		{"declared total above MaxUint64", 2 * mib, rawZip(t,
			deflatedZeros(t, "a.bin", 1<<63-1, 1024),
			deflatedZeros(t, "b.bin", 1<<63-1, 1024),
			deflatedZeros(t, "c.bin", 1024, 1024))},
		{"stored bytes above the declared size", mib / 2, rawZip(t,
			rawEntry{name: "a.png", method: zip.Store, declared: 10, data: incompressible})},
		{"compressed bytes shared by several entries", 4 * mib, shareEntryData(t, rawZip(t, small),
			"0.gml", "1.gml", "2.gml", "3.gml", "4.gml", "5.gml", "6.gml", "7.gml")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mem := NewMemoryStorage()
			err := runArchive(t, mem, "a", "a.zip", tc.archive, ExtractionConfig{
				Limits: ExtractionLimits{MaxTotalBytes: tc.cap},
			})
			assertRefused(t, err, mem, "a", "MAX_EXTRACTED_BYTES")
		})
	}
}

func TestUnwrittenEntriesCountOnlyTowardTheEntryCap(t *testing.T) {
	const size = 1 << 20
	archive := rawZip(t,
		rawEntry{name: "d/", declared: size},
		deflatedZeros(t, "d/a.bin", size, size),
		deflatedZeros(t, "d/a.bin", size, size))

	mem := NewMemoryStorage()
	err := runArchive(t, mem, "bytes", "a.zip", archive, ExtractionConfig{
		Limits: ExtractionLimits{MaxTotalBytes: size},
	})
	assertExtracted(t, err, mem, "bytes", 1)

	mem = NewMemoryStorage()
	err = runArchive(t, mem, "entries", "a.zip", archive, ExtractionConfig{
		Limits: ExtractionLimits{MaxEntries: 2},
	})
	assertRefused(t, err, mem, "entries", "MAX_ARCHIVE_ENTRIES")
}

// contentLengthStorage commits a sized PUT once that many bytes arrive, as an
// HTTP object store does, whatever the body yields next.
type contentLengthStorage struct{ *MemoryStorage }

func (s contentLengthStorage) PutObject(ctx context.Context, key string, body io.Reader, size int64, contentType string, opts *PutOptions) error {
	if size >= 0 {
		data := make([]byte, size)
		if _, err := io.ReadFull(body, data); err != nil {
			return err
		}
		body = bytes.NewReader(data)
	}
	return s.MemoryStorage.PutObject(ctx, key, body, size, contentType, opts)
}

func TestEntryLargerThanDeclaredIsNotStored(t *testing.T) {
	const declared = 2048
	for name, transmuxed := range map[string]bool{"a.gml": true, "a.png": false} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if ShouldCompress(name, declared) != transmuxed {
				t.Fatalf("ShouldCompress(%q) = %v, want %v", name, !transmuxed, transmuxed)
			}
			mem := NewMemoryStorage()
			archive := rawZip(t, deflatedZeros(t, name, declared, 1<<20))
			err := runArchive(t, contentLengthStorage{mem}, "a", "a.zip", archive, ExtractionConfig{})
			assertNothingStored(t, err, mem, "a", 1, "larger than its declared 2048 bytes")
		})
	}
}

func TestTooManyEntriesIsRefused(t *testing.T) {
	names := []string{"d1/", "d2/", "d3/", "d1/a.txt", "d2/b.txt", "d3/c.txt"}
	files := map[string]string{}
	var headers []*tar.Header
	for _, name := range names {
		files[name] = ""
		headers = append(headers, &tar.Header{Name: name})
	}
	for filename, archive := range map[string][]byte{
		"a.zip": buildZipArchive(files),
		"a.tar": zerosTar(t, headers...),
	} {
		t.Run(filename, func(t *testing.T) {
			mem := NewMemoryStorage()
			err := runArchive(t, mem, "above", filename, archive, ExtractionConfig{
				Limits: ExtractionLimits{MaxEntries: len(names) - 1},
			})
			assertRefused(t, err, mem, "above", "MAX_ARCHIVE_ENTRIES")

			mem = NewMemoryStorage()
			err = runArchive(t, mem, "at", filename, archive, ExtractionConfig{
				Limits: ExtractionLimits{MaxEntries: len(names)},
			})
			assertExtracted(t, err, mem, "at", 3)
		})
	}
}

// readerAtStorage counts the reads made through its io.ReaderAt, each of which
// is one request to a real store.
type readerAtStorage struct {
	*MemoryStorage
	reads *atomic.Int64
}

type countingReaderAt struct {
	r     io.ReaderAt
	reads *atomic.Int64
}

func (r countingReaderAt) ReadAt(p []byte, off int64) (int, error) {
	r.reads.Add(1)
	return r.r.ReadAt(p, off)
}

func (s readerAtStorage) NewReaderAt(_ context.Context, key string) (io.ReaderAt, error) {
	data, ok := s.GetData(key)
	if !ok {
		return nil, ErrObjectNotFound
	}
	return countingReaderAt{r: newBytesReaderAt(data), reads: s.reads}, nil
}

type listWriteCounter struct {
	readerAtStorage
	listWrites *atomic.Int64
}

func (s listWriteCounter) PutObject(ctx context.Context, key string, body io.Reader, size int64, contentType string, opts *PutOptions) error {
	if strings.HasSuffix(key, "/_entry_list.jsonl") {
		s.listWrites.Add(1)
	}
	return s.readerAtStorage.PutObject(ctx, key, body, size, contentType, opts)
}

func TestTooManyZipEntriesIsRefusedBeforeReadingAny(t *testing.T) {
	files := map[string]string{}
	for i := range 50 {
		files[fmt.Sprintf("%d.txt", i)] = "x"
	}
	archive := buildZipArchive(files)

	var directoryReads atomic.Int64
	if _, err := zip.NewReader(countingReaderAt{r: bytes.NewReader(archive), reads: &directoryReads}, int64(len(archive))); err != nil {
		t.Fatal(err)
	}

	storage := listWriteCounter{readerAtStorage{MemoryStorage: NewMemoryStorage(), reads: new(atomic.Int64)}, new(atomic.Int64)}
	err := runArchive(t, storage, "a", "a.zip", archive, ExtractionConfig{Limits: ExtractionLimits{MaxEntries: 40}})
	assertRefused(t, err, storage.MemoryStorage, "a", "MAX_ARCHIVE_ENTRIES")
	if got, want := storage.reads.Load(), directoryReads.Load(); got != want {
		t.Errorf("made %d reads, want only the %d of the central directory", got, want)
	}
	if n := storage.listWrites.Load(); n != 0 {
		t.Errorf("began to write the entry list %d times, want 0", n)
	}
}

// countingStorage counts the archive bytes callers read through GetObject.
type countingStorage struct {
	*MemoryStorage
	key  string
	read atomic.Int64
}

func (s *countingStorage) GetObject(ctx context.Context, key string) (io.ReadCloser, error) {
	rc, err := s.MemoryStorage.GetObject(ctx, key)
	if err != nil || key != s.key {
		return rc, err
	}
	return &countingReadCloser{ReadCloser: rc, n: &s.read}, nil
}

type countingReadCloser struct {
	io.ReadCloser
	n *atomic.Int64
}

func (r *countingReadCloser) Read(p []byte) (int, error) {
	n, err := r.ReadCloser.Read(p)
	r.n.Add(int64(n))
	return n, err
}

func TestTarGzAboveTheByteCapStopsEarly(t *testing.T) {
	var headers []*tar.Header
	for i := range 64 {
		headers = append(headers, &tar.Header{
			Name:       fmt.Sprintf("%d.txt", i),
			PAXRecords: map[string]string{"SERVE.pad": strings.Repeat("a", 1<<20-64)},
		})
	}
	for name, archive := range map[string][]byte{
		"file data": zerosTarGz(t, &tar.Header{Name: "a.gml", Size: 64 << 20}),
		"headers":   zerosTarGz(t, headers...),
	} {
		t.Run(name, func(t *testing.T) {
			mem := NewMemoryStorage()
			storage := &countingStorage{MemoryStorage: mem, key: "assets/a/a.tar.gz"}
			err := runArchive(t, storage, "a", "a.tar.gz", archive, ExtractionConfig{
				Limits: ExtractionLimits{MaxTotalBytes: 1 << 20, MaxEntries: 100},
			})
			assertRefused(t, err, mem, "a", "MAX_EXTRACTED_BYTES")
			if read := storage.read.Load(); read > int64(len(archive))/4 {
				t.Errorf("read %d of %d archive bytes, want listing to stop at the cap", read, len(archive))
			}
		})
	}
}

func TestTarGzHeadersFitAtTheCaps(t *testing.T) {
	const entries = 50
	var headers []*tar.Header
	for i := range entries {
		headers = append(headers, &tar.Header{Name: fmt.Sprintf("%s/%d.txt", strings.Repeat("都市", 100), i), Size: 1})
	}
	mem := NewMemoryStorage()
	err := runArchive(t, mem, "a", "a.tar.gz", zerosTarGz(t, headers...), ExtractionConfig{
		Limits: ExtractionLimits{MaxTotalBytes: entries, MaxEntries: entries},
	})
	assertExtracted(t, err, mem, "a", entries)
}

func TestCompressionRatioCap(t *testing.T) {
	const floor = 1 << 30
	for _, tc := range []struct {
		name        string
		archiveSize int64
		cap         int64
	}{
		{"small archive gets the floor", 10 << 10, floor},
		{"larger archive gets the ratio", 11 << 20, 100 * 11 << 20},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := func(declared int64) (*MemoryStorage, error) {
				var buf bytes.Buffer
				if err := tar.NewWriter(&buf).WriteHeader(&tar.Header{Name: "a.bin", Mode: 0o644, Size: declared}); err != nil {
					t.Fatal(err)
				}
				archive := append(buf.Bytes(), make([]byte, tc.archiveSize-int64(buf.Len()))...)
				mem := NewMemoryStorage()
				return mem, runArchive(t, mem, "a", "a.tar", archive, ExtractionConfig{})
			}

			mem, err := run(tc.cap + 1)
			assertRefused(t, err, mem, "a", "MAX_COMPRESSION_RATIO")

			// The data is cut short, so an admitted archive fails on that instead.
			if _, err := run(tc.cap); !errors.Is(err, io.ErrUnexpectedEOF) {
				t.Errorf("Run at the cap = %v, want io.ErrUnexpectedEOF", err)
			}
		})
	}
}
