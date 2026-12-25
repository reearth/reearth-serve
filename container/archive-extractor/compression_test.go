package main

import (
	"archive/tar"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"math/rand/v2"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"
	"github.com/ulikunitz/xz"
	"github.com/ulikunitz/xz/lzma"
)

// The archives in testdata hold the file tree of the 7z fixtures. The programs
// xz, bzip2 and zstd compressed them.
func TestCompressedTarsMatchFixtures(t *testing.T) {
	for _, name := range []string{
		"sample.tar.bz2", "sample.tar.zst",
		"blocks.tar.xz", "streams.tar.xz", "x86.tar.xz", "delta-x86.tar.xz",
	} {
		t.Run(name, func(t *testing.T) { assertGoldenTree(t, name, readFile(t, filepath.Join("testdata", name))) })
	}
}

func xzBytes(t testing.TB, data []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w, err := xz.WriterConfig{DictCap: 1 << 16}.NewWriter(&buf)
	writeAll(t, w, err, data)
	return buf.Bytes()
}

func zstdBytes(t testing.TB, data []byte, opts ...zstd.EOption) []byte {
	t.Helper()
	var buf bytes.Buffer
	w, err := zstd.NewWriter(&buf, append([]zstd.EOption{zstd.WithEncoderConcurrency(1), zstd.WithLowerEncoderMem(true)}, opts...)...)
	writeAll(t, w, err, data)
	return buf.Bytes()
}

func smallTar(t testing.TB, data string) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := tar.NewWriter(&buf)
	if err := w.WriteHeader(&tar.Header{Name: "a.txt", Mode: 0o644, Size: int64(len(data))}); err != nil {
		t.Fatal(err)
	}
	writeAll(t, w, nil, []byte(data))
	return buf.Bytes()
}

func TestCompressedTarAboveTheByteCapStopsEarly(t *testing.T) {
	zeros := zerosTar(t, &tar.Header{Name: "a.gml", Size: 64 << 20})
	for name, archive := range map[string][]byte{
		"a.tar.bz2": readFile(t, "testdata/zeros.tar.bz2"),
		"a.tar.xz":  xzBytes(t, zeros),
		"a.tar.zst": zstdBytes(t, zeros),
	} {
		t.Run(name, func(t *testing.T) {
			// Enough to notice reading on, whatever the decoder's own buffer.
			archive = append(archive, make([]byte, 1<<20)...)
			mem := NewMemoryStorage()
			storage := &countingStorage{MemoryStorage: mem, key: "assets/a/" + name}
			err := runArchive(t, storage, "a", name, archive, ExtractionConfig{
				Limits: ExtractionLimits{MaxTotalBytes: 1 << 20, MaxEntries: 100},
			})
			assertRefused(t, err, mem, "a", envMaxExtractedBytes)
			if read := storage.read.Load(); read > int64(len(archive))/2 {
				t.Errorf("read %d of %d archive bytes, want listing to stop at the cap", read, len(archive))
			}
		})
	}
}

func TestDecompressedTarStreamIsCapped(t *testing.T) {
	// The entry is within its cap, and the data after the tar is not.
	const streamCap = 1<<20 + tarOverheadPerEntry
	for _, tc := range []struct {
		filename string
		compress func(testing.TB, []byte) []byte
	}{
		{"a.tar.xz", xzBytes},
		{"a.tar.zst", func(t testing.TB, b []byte) []byte { return zstdBytes(t, b) }},
	} {
		for size, refused := range map[int]bool{streamCap: false, streamCap + 1: true} {
			tarBytes := smallTar(t, "data")
			archive := tc.compress(t, append(tarBytes, make([]byte, size-len(tarBytes))...))
			mem := NewMemoryStorage()
			err := runArchive(t, mem, "a", tc.filename, archive, ExtractionConfig{Limits: ExtractionLimits{MaxTotalBytes: 1 << 20, MaxEntries: 1}})
			if refused {
				assertRefused(t, err, mem, "a", envMaxExtractedBytes)
			} else {
				assertExtracted(t, err, mem, "a", 1)
			}
		}
	}
}

func TestCompressedTarDamageIsNeverSilent(t *testing.T) {
	const data = "invented data for a small file"
	tarBytes := smallTar(t, data)
	blocks := xzBytes(t, tarBytes[:700])
	for name, archive := range map[string][]byte{
		"a.tar.xz":  append(blocks, xzBytes(t, tarBytes[700:])...),
		"a.tar.zst": zstdBytes(t, tarBytes),
	} {
		t.Run(name, func(t *testing.T) {
			run := func(archive []byte) error {
				mem := NewMemoryStorage()
				err := runArchive(t, mem, "a", name, archive, ExtractionConfig{})
				if err == nil {
					assertFiles(t, storedFiles(mem, "a"), err, map[string]string{"a.txt": data})
				}
				return err
			}
			if err := run(archive); err != nil {
				t.Fatal(err)
			}
			for i := range archive {
				damaged := bytes.Clone(archive)
				damaged[i] ^= 0x10
				_ = run(damaged)
				if name == "a.tar.xz" && i != len(blocks) && run(archive[:i]) == nil {
					t.Errorf("an archive cut to %d of %d bytes was accepted", i, len(archive))
				}
			}
		})
	}
}

// xzBlockSpec is a block of an xz stream built by xzStream.
type xzBlockSpec struct {
	flags      byte
	sizes      []byte
	filters    []byte
	data       []byte
	recordSize uint64
}

func xzNumber(n uint64) []byte { return binary.AppendUvarint(nil, n) }

func pad4(b []byte) []byte { return append(b, make([]byte, (4-len(b)%4)%4)...) }

func withCRC(b []byte) []byte { return binary.LittleEndian.AppendUint32(b, crc32.ChecksumIEEE(b)) }

// xzStream builds a stream without block checks.
func xzStream(blocks ...xzBlockSpec) []byte {
	flags := []byte{0, 0}
	out := append(bytes.Clone(xzHeaderMagic), withCRC(flags)...)
	index := append([]byte{0}, xzNumber(uint64(len(blocks)))...)
	for _, b := range blocks {
		header := append([]byte{0, b.flags}, b.sizes...)
		header = pad4(append(header, b.filters...))
		header[0] = byte(len(header) / 4)
		header = withCRC(header)
		out = append(out, header...)
		out = append(out, pad4(bytes.Clone(b.data))...)
		index = append(index, xzNumber(uint64(len(header)+len(b.data)))...)
		index = append(index, xzNumber(b.recordSize)...)
	}
	index = withCRC(pad4(index))
	footer := binary.LittleEndian.AppendUint32(nil, uint32(len(index)/4-1))
	footer = append(footer, flags...)
	out = append(out, index...)
	out = binary.LittleEndian.AppendUint32(out, crc32.ChecksumIEEE(footer))
	return append(append(out, footer...), xzFooterMagic...)
}

// xzStored is a block of data that is not compressed.
func xzStored(dictionaryCode byte, data []byte) xzBlockSpec {
	chunk := append([]byte{1, byte((len(data) - 1) >> 8), byte(len(data) - 1)}, data...)
	return xzBlockSpec{
		filters:    []byte{xzFilterLZMA2, 1, dictionaryCode},
		data:       append(chunk, 0),
		recordSize: uint64(len(data)),
	}
}

func readXZ(stream []byte, maxMemory int64) ([]byte, error) {
	return io.ReadAll(newXZReader(bytes.NewReader(stream), maxMemory))
}

func TestXZRejectsInvalidStreams(t *testing.T) {
	data := []byte("data")
	valid := xzStored(0, data)
	if got, err := readXZ(xzStream(valid, valid), 1<<20); err != nil || string(got) != "datadata" {
		t.Fatalf("a valid stream reads as %q, %v", got, err)
	}
	with := func(change func(b *xzBlockSpec)) []byte {
		b := valid
		change(&b)
		return xzStream(b)
	}
	arm := readFile(t, "testdata/arm.tar.xz")
	for _, tc := range []struct {
		name        string
		stream      []byte
		message     string
		unsupported bool
	}{
		{"empty", nil, "unexpected EOF", false},
		{"other data", []byte("not an xz stream"), "no stream header", false},
		{"other data after the stream", append(xzStream(valid), "not an xz stream"...), "no stream header", false},
		{"padding that is not aligned", append(xzStream(valid), 0, 0), "unexpected EOF", false},
		{"ARM filter", arm, "xz filter 0x7", true},
		{"LZMA2 is not last", with(func(b *xzBlockSpec) { b.flags = 1; b.filters = append(bytes.Clone(b.filters), b.filters...) }), "xz filter 0x21", true},
		{"reserved flag", with(func(b *xzBlockSpec) { b.flags = 4 }), "xz block flags", true},
		{"uncompressed size too small", with(func(b *xzBlockSpec) { b.flags, b.sizes = 0x80, xzNumber(3) }), "larger than declared", false},
		{"uncompressed size too large", with(func(b *xzBlockSpec) { b.flags, b.sizes = 0x80, xzNumber(5) }), "differ from the declared", false},
		{"compressed size", with(func(b *xzBlockSpec) { b.flags, b.sizes = 0x40, xzNumber(9) }), "differ from the declared", false},
		{"index record", with(func(b *xzBlockSpec) { b.recordSize = 5 }), "index does not match", false},
		{"filter properties", with(func(b *xzBlockSpec) { b.filters = []byte{xzFilterLZMA2, 200, 1, 0} }), "cut short", false},
		{"header padding", with(func(b *xzBlockSpec) { b.filters = append(bytes.Clone(b.filters), 0, 1) }), "nonzero padding", false},
		{"dictionary code", with(func(b *xzBlockSpec) { b.filters = []byte{xzFilterLZMA2, 1, 41} }), "invalid dictionary size", false},
		{"long integer", with(func(b *xzBlockSpec) { b.filters = bytes.Repeat([]byte{0xff}, 10) }), "invalid integer", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := readXZ(tc.stream, 1<<20)
			if err == nil || !strings.Contains(err.Error(), tc.message) {
				t.Fatalf("read = %v, want %q", err, tc.message)
			}
			if errors.Is(err, errArchiveUnsupported) != tc.unsupported {
				t.Errorf("errors.Is(%v, errArchiveUnsupported) = %v", err, !tc.unsupported)
			}
		})
	}
}

func TestDecoderMemoryCap(t *testing.T) {
	const kib = 1 << 10
	tarBytes := smallTar(t, "data")
	sized := xzStored(40, tarBytes)
	sized.flags, sized.sizes = 0x80, xzNumber(uint64(len(tarBytes)))
	// A short stream would be one segment, whose window is its own size.
	windowed := zstdBytes(t, smallTar(t, strings.Repeat("data", 1<<16)), zstd.WithWindowSize(64*kib))
	for _, tc := range []struct {
		name     string
		filename string
		archive  []byte
		limit    int64
		refused  bool
	}{
		{"xz at the cap", "a.tar.xz", xzStream(xzStored(8, tarBytes)), 64 * kib, false},
		{"xz above the cap", "a.tar.xz", xzStream(xzStored(8, tarBytes)), 64*kib - 1, true},
		{"xz cut to the declared size", "a.tar.xz", xzStream(sized), 4 * kib, false},
		{"zstd at the cap", "a.tar.zst", windowed, 128 * kib, false},
		{"zstd above the cap", "a.tar.zst", windowed, 128*kib - 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mem := NewMemoryStorage()
			err := runArchive(t, mem, "a", tc.filename, tc.archive, ExtractionConfig{Limits: ExtractionLimits{MaxDecoderMemory: tc.limit}})
			if tc.refused {
				assertRefused(t, err, mem, "a", envMaxDecoderMemory)
			} else {
				assertExtracted(t, err, mem, "a", 1)
			}
		})
	}
}

// Without room for a second window the decoder moves a whole window for every
// MiB it decodes, so the time to decode grows with the window.
func TestZstdDecoderHasRoomForTwoWindows(t *testing.T) {
	const window = 32 << 20
	stream := zstdBytes(t, make([]byte, 2*window), zstd.WithWindowSize(window))
	allocated := allocatedBy(func() {
		r, err := newZstdReader(bytes.NewReader(stream), ExtractionLimits{MaxDecoderMemory: 2 * window})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = r.Close() }()
		if n, err := io.Copy(io.Discard, r); n != 2*window || err != nil {
			t.Errorf("read %d bytes, %v", n, err)
		}
	})
	if allocated < 2*window || allocated > 2*window+(8<<20) {
		t.Errorf("a window of %d bytes allocated %d", window, allocated)
	}
}

// repeatReader yields block count times, without holding the whole stream.
type repeatReader struct {
	block []byte
	count int
	at    int
}

func (r *repeatReader) Read(p []byte) (int, error) {
	if r.count == 0 {
		return 0, io.EOF
	}
	n := copy(p, r.block[r.at:])
	if r.at += n; r.at == len(r.block) {
		r.at = 0
		r.count--
	}
	return n, nil
}

// liveHeap returns the bytes in use after a collection.
func liveHeap() int64 {
	var m runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&m)
	return int64(m.HeapAlloc)
}

func TestXZKeepsNoRecordOfItsBlocks(t *testing.T) {
	stream := xzStream(xzBlockSpec{filters: []byte{xzFilterLZMA2, 1, 0}, data: []byte{0}})
	header, block := stream[:xzHeaderSize], stream[xzHeaderSize:xzHeaderSize+16]
	x := newXZReader(io.MultiReader(bytes.NewReader(header), &repeatReader{block: block, count: 300_000}), 1<<20)
	before := liveHeap()
	if _, err := io.Copy(io.Discard, x); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatal(err)
	}
	if grown := liveHeap() - before; grown > 1<<20 {
		t.Errorf("300000 empty blocks left %d bytes in use", grown)
	}
	if x.blocks.count != 300_000 {
		t.Errorf("read %d blocks", x.blocks.count)
	}
}

func TestRootPrefixOfNewFormats(t *testing.T) {
	for _, filename := range []string{"data.tar.xz", "data.txz", "data.tar.zst", "data.tzst", "data.7z", "data.TXZ"} {
		d := RootPrefixDetector{}
		d.Observe("data/a.txt")
		if got := d.Result(filename); got != "data/" {
			t.Errorf("root prefix of %s = %q, want data/", filename, got)
		}
		if DetectArchiveFormat(filename) == "" {
			t.Errorf("%s is not recognised", filename)
		}
	}
}

func TestUnsupportedArchiveIsAPermanentFailure(t *testing.T) {
	for err, permanent := range map[error]bool{
		fmt.Errorf("list: %w", errArchiveUnsupported): true,
		errDecoderMemory(1):                           true,
		io.ErrUnexpectedEOF:                           false,
	} {
		if got := reportedPermanent(t, err); got != permanent {
			t.Errorf("%v reported permanent = %v, want %v", err, got, permanent)
		}
	}
}

func reportedPermanent(t *testing.T, runErr error) bool {
	t.Helper()
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	w := NewExtractionWorker(NewMemoryStorage(), ExtractionConfig{AssetID: "a", WorkerAPIURL: ts.URL})
	if err := w.reportFailure(t.Context(), runErr, ""); err != nil {
		t.Fatal(err)
	}
	return srv.bodies[0]["permanent"] == true
}

func TestX86FilterInAnyReadSize(t *testing.T) {
	data := make([]byte, 300_000)
	rng := rand.New(rand.NewChaCha8([32]byte{1}))
	for i := range data {
		data[i] = []byte{0xe8, 0xe9, 0, 0xff, 0x90, byte(rng.Uint32())}[rng.IntN(6)]
	}
	whole := bytes.Clone(data)
	f := x86Filter{lastOpcode: 0xfffffffb}
	f.decode(whole)
	got, err := io.ReadAll(newX86Reader(&chunkReader{data: data, rng: rng}, 0))
	if err != nil || !bytes.Equal(got, whole) {
		t.Errorf("filtering in pieces differs from filtering at once, error %v", err)
	}
}

// chunkReader returns its data in short reads of random length.
type chunkReader struct {
	data []byte
	rng  *rand.Rand
}

func (c *chunkReader) Read(p []byte) (int, error) {
	if len(c.data) == 0 {
		return 0, io.EOF
	}
	n := copy(p[:min(len(p), 1+c.rng.IntN(9))], c.data)
	c.data = c.data[n:]
	return n, nil
}

func TestUsableDictionary(t *testing.T) {
	for _, tc := range []struct{ declared, size, want int64 }{
		{1 << 20, -1, 1 << 20},
		{1 << 20, 1 << 19, 1 << 19},
		{1 << 20, 1 << 21, 1 << 20},
		{0, 1 << 21, lzma.MinDictCap},
	} {
		if got := usableDictionary(tc.declared, tc.size); got != tc.want {
			t.Errorf("usableDictionary(%d, %d) = %d, want %d", tc.declared, tc.size, got, tc.want)
		}
	}
}
