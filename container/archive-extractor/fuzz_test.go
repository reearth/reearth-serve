package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
	"testing"
	"unicode/utf8"
)

const mebibyte = 1 << 20

var fuzzLimits = ExtractionLimits{
	MaxEntries:       1000,
	MaxTotalBytes:    mebibyte,
	MaxDecoderMemory: mebibyte,
}.withDefaults()

func seedArchives(f *testing.F) []szArchive {
	f.Helper()
	files := []szFile{{name: "a", data: "first first first"}, {name: "b", data: "second", noCRC: true}}
	return []szArchive{
		{},
		{withoutData: []szFile{{name: "d", directory: true}, {name: "e"}, {name: "f", anti: true}}},
		{folders: []szFolder{{coders: []szCoder{szCopy()}, files: files}, {coders: []szCoder{szDeflate()}, files: files}}},
		{folders: []szFolder{{coders: []szCoder{szLZMA(1 << 16)}, files: files}, {coders: []szCoder{szLZMA2(8), szDelta(2)}, files: files}}},
		{folders: []szFolder{{coders: []szCoder{szCopy(), {id: []byte{3, 3, 1, 3}, encode: same}}, files: files}}},
		{folders: []szFolder{{coders: []szCoder{szLZMA2(8)}, files: files}}, encoded: []szCoder{szLZMA(1 << 16)}},
	}
}

func FuzzSevenZipHeader(f *testing.F) {
	for _, a := range seedArchives(f) {
		_, header := a.parts(f)
		f.Add(header)
	}
	f.Fuzz(func(t *testing.T, header []byte) {
		const archiveSize = 1000
		var h *sevenZipHeader
		var err error
		// A folder of a few bytes becomes several structs.
		if allocated, limit := allocatedBy(func() {
			h, err = parseSevenZipHeader(header, archiveSize, fuzzLimits)
		}), uint64(mebibyte+256*len(header)); allocated > limit {
			t.Fatalf("%d header bytes allocated %d bytes", len(header), allocated)
		}
		if err != nil {
			return
		}
		for _, folder := range h.folders {
			if folder.offset < sevenZipSignatureSize || folder.packed < 0 || folder.offset+folder.packed > archiveSize {
				t.Fatalf("folder data at %d+%d is outside the archive", folder.offset, folder.packed)
			}
			var size int64
			for _, s := range h.streams[folder.firstStream : folder.firstStream+folder.streams] {
				if s.size < 0 {
					t.Fatalf("stream of %d bytes", s.size)
				}
				size += s.size
			}
			if folder.streams > 0 && size != folder.size() {
				t.Fatalf("streams hold %d bytes of a folder of %d", size, folder.size())
			}
		}
		streams, last := 0, -1
		_ = h.eachFile(func(file sevenZipFile) error {
			if file.index <= last || file.index >= h.files || !utf8.ValidString(file.path) {
				t.Fatalf("file %d after %d: %q", file.index, last, file.path)
			}
			last = file.index
			if file.stream >= 0 {
				if file.stream != streams {
					t.Fatalf("file %d has stream %d, want %d", file.index, file.stream, streams)
				}
				streams++
			}
			return nil
		})
		if streams != len(h.streams) {
			t.Fatalf("files use %d of %d streams", streams, len(h.streams))
		}
	})
}

// repairSevenZip corrects the checksums of the headers, which random changes
// would otherwise never get past.
func repairSevenZip(archive []byte) []byte {
	if len(archive) < sevenZipSignatureSize {
		return archive
	}
	b := bytes.Clone(archive)
	copy(b, sevenZipSignature)
	b[6] = 0
	data := b[sevenZipSignatureSize:]
	offset, size := binary.LittleEndian.Uint64(b[12:]), binary.LittleEndian.Uint64(b[20:])
	if offset <= uint64(len(data)) && size <= uint64(len(data))-offset {
		binary.LittleEndian.PutUint32(b[28:], crc32.ChecksumIEEE(data[offset:offset+size]))
	}
	binary.LittleEndian.PutUint32(b[8:], crc32.ChecksumIEEE(b[12:32]))
	return b
}

func FuzzSevenZipExtract(f *testing.F) {
	for _, a := range seedArchives(f) {
		f.Add(a.bytes(f))
	}
	for _, name := range []string{"libarchive-bzip2.7z", "libarchive-lzma1.7z"} {
		f.Add(readFile(f, sevenZipFixtures+name))
	}
	f.Fuzz(func(t *testing.T, archive []byte) {
		archive = repairSevenZip(archive)
		ctx := context.Background()
		storage := NewMemoryStorage()
		_ = storage.PutObject(ctx, "k", bytes.NewReader(archive), -1, "", nil)
		folders := 0
		allocated := allocatedBy(func() {
			z, err := NewSevenZipExtractor(ctx, storage, "k", fuzzLimits)
			if err != nil {
				return
			}
			folders = len(z.header.folders)
			budget := newExtractionBudget(fuzzLimits, int64(len(archive)))
			_ = z.ExtractAllSequential(ctx, func(entry ArchiveEntry, r io.Reader) error {
				if err := budget.admit(entry); err != nil {
					return err
				}
				if n, err := io.Copy(io.Discard, r); n > entry.Size || (err == nil && n != entry.Size) {
					t.Fatalf("entry of %d bytes gave %d, %v", entry.Size, n, err)
				}
				return nil
			})
		})
		// A decoder holds its dictionary, which doubles as it grows, and at most
		// 6 MiB of LZMA probabilities per coder.
		if limit := uint64((1 + folders) * 64 * mebibyte); allocated > limit {
			t.Fatalf("%d bytes with %d folders allocated %d bytes", len(archive), folders, allocated)
		}
	})
}

// fuzzTar lists a compressed tar and bounds what that allocates.
func fuzzTar(t *testing.T, compression tarCompression, archive []byte) {
	ctx := context.Background()
	storage := NewMemoryStorage()
	_ = storage.PutObject(ctx, "k", bytes.NewReader(archive), -1, "", nil)
	limits := fuzzLimits
	limits.MaxEntries = 100
	budget := newExtractionBudget(limits, int64(len(archive)))
	tarExtractor := NewTarExtractor(storage, "k", compression, limits)
	var err error
	allocated := allocatedBy(func() { err = tarExtractor.ListEntries(ctx, budget.admit) })
	// Each block may bring its own tables, and an xz block can be 20 bytes.
	if limit := uint64(32*mebibyte + 16<<10*len(archive)); allocated > limit {
		t.Fatalf("%d bytes allocated %d bytes", len(archive), allocated)
	}
	if err == nil && budget.entries > limits.MaxEntries {
		t.Fatalf("listed %d entries", budget.entries)
	}
}

func FuzzTarBzip2(f *testing.F) {
	f.Add(readFile(f, "testdata/zeros.tar.bz2"))
	f.Add(readFile(f, "testdata/sample.tar.bz2"))
	f.Fuzz(func(t *testing.T, archive []byte) { fuzzTar(t, bzip2Compression, archive) })
}

func FuzzTarZstd(f *testing.F) {
	f.Add(zstdBytes(f, smallTar(f, "data")))
	f.Add(zstdBytes(f, smallTar(f, string(make([]byte, 300_000)))))
	f.Fuzz(func(t *testing.T, archive []byte) { fuzzTar(t, zstdCompression, archive) })
}

// repairXZ corrects the checksums of the first stream and block headers.
func repairXZ(stream []byte) []byte {
	b := bytes.Clone(stream)
	if len(b) > xzHeaderSize {
		copy(b, xzHeaderMagic)
		copy(b[6:], withCRC(bytes.Clone(stream[6:8])))
		header := b[xzHeaderSize:]
		if size := (int(header[0]) + 1) * 4; header[0] != 0 && size <= len(header) {
			binary.LittleEndian.PutUint32(header[size-4:], crc32.ChecksumIEEE(header[:size-4]))
		}
	}
	return b
}

func FuzzTarXZ(f *testing.F) {
	data := smallTar(f, "data")
	f.Add(xzBytes(f, data))
	f.Add(xzStream(xzStored(0, data)))
	f.Add(readFile(f, "testdata/delta-x86.tar.xz"))
	f.Fuzz(func(t *testing.T, archive []byte) { fuzzTar(t, xzCompression, repairXZ(archive)) })
}

func FuzzXZReader(f *testing.F) {
	f.Add(xzBytes(f, []byte("data data data data")))
	f.Add(xzStream(xzStored(0, []byte("first")), xzStored(0, []byte("second"))))
	f.Fuzz(func(t *testing.T, stream []byte) {
		stream = repairXZ(stream)
		x := newXZReader(bytes.NewReader(stream), mebibyte)
		_, err := io.Copy(io.Discard, io.LimitReader(x, 4*mebibyte))
		if again, err2 := x.Read(make([]byte, 1)); err != nil && (again != 0 || !errors.Is(err2, err)) {
			t.Fatalf("read after %v gave %d, %v", err, again, err2)
		}
	})
}
