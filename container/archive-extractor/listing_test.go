package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"strings"
	"sync/atomic"
	"testing"
)

func TestListingAZipReadsNoEntry(t *testing.T) {
	files := map[string]string{}
	for i := range 200 {
		files[fmt.Sprintf("%d.txt", i)] = "x"
	}
	archive := buildZipArchive(files)
	storage := readerAtStorage{MemoryStorage: NewMemoryStorage(), reads: new(atomic.Int64)}
	if err := storage.PutObject(context.Background(), "a.zip", bytes.NewReader(archive), int64(len(archive)), "application/zip", nil); err != nil {
		t.Fatal(err)
	}
	extractor, err := NewZipExtractor(context.Background(), storage, "a.zip", "a.zip")
	if err != nil {
		t.Fatal(err)
	}

	directoryReads := storage.reads.Load()
	listed := 0
	if err := extractor.ListEntries(context.Background(), func(ArchiveEntry) error { listed++; return nil }); err != nil {
		t.Fatal(err)
	}
	if listed != len(files) {
		t.Fatalf("listed %d entries, want %d", listed, len(files))
	}
	if n := storage.reads.Load() - directoryReads; n != 0 {
		t.Errorf("listing made %d reads, want 0", n)
	}
}

func TestExtractionAfterALostListingCheckpoint(t *testing.T) {
	files := map[string]string{"site/a.txt": "hello", "site/b/c.txt": "world"}
	for format, archive := range map[string][]byte{
		"zip":    buildZipArchive(files),
		"tar.gz": buildTarGzArchive(files),
	} {
		t.Run(format, func(t *testing.T) {
			mem := NewMemoryStorage()
			storage := &failingCheckpointStorage{MemoryStorage: mem, failPhase: "entries_listed"}
			cfg := ExtractionConfig{AssetID: "a", ArchiveKey: "assets/a/site." + format, ArchiveFilename: "site." + format, ArchiveFormat: format}
			if err := mem.PutObject(context.Background(), cfg.ArchiveKey, bytes.NewReader(archive), int64(len(archive)), "application/octet-stream", nil); err != nil {
				t.Fatal(err)
			}

			if err := NewExtractionWorker(storage, cfg).Run(context.Background()); err == nil {
				t.Fatal("expected the injected checkpoint failure")
			}
			if err := NewExtractionWorker(storage, cfg).Run(context.Background()); err != nil {
				t.Fatal(err)
			}
			for _, path := range []string{"a.txt", "b/c.txt"} {
				if _, ok := mem.GetData("assets/a/files/" + path); !ok {
					t.Errorf("%s is not stored under the archive's root", path)
				}
			}
			if n := len(readManifest(t, mem, "a")); n != len(files) {
				t.Errorf("manifest has %d entries, want %d", n, len(files))
			}
		})
	}
}

type failingReaderAt struct {
	r    io.ReaderAt
	fail *atomic.Bool
}

func (f failingReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if f.fail.Load() {
		return 0, errStoreDown
	}
	return f.r.ReadAt(p, off)
}

var errStoreDown = errors.New("store down")

type failingReadStorage struct {
	readerAtStorage
	fail *atomic.Bool
}

func (s failingReadStorage) NewReaderAt(ctx context.Context, key string) (io.ReaderAt, error) {
	r, err := s.readerAtStorage.NewReaderAt(ctx, key)
	return failingReaderAt{r, s.fail}, err
}

func TestAFailedReadOfALocalHeaderIsAnErrorAndTheNextTryReadsTheEntry(t *testing.T) {
	ctx := context.Background()
	archive := buildZipArchive(map[string]string{"a.txt": "hello"})
	storage := failingReadStorage{readerAtStorage{NewMemoryStorage(), new(atomic.Int64)}, new(atomic.Bool)}
	if err := storage.PutObject(ctx, "a.zip", bytes.NewReader(archive), int64(len(archive)), "application/zip", nil); err != nil {
		t.Fatal(err)
	}
	extractor, err := NewZipExtractor(ctx, storage, "a.zip", "a.zip")
	if err != nil {
		t.Fatal(err)
	}
	var entry ArchiveEntry
	if err := extractor.ListEntries(ctx, func(e ArchiveEntry) error { entry = e; return nil }); err != nil {
		t.Fatal(err)
	}

	storage.fail.Store(true)
	if _, _, applies, err := extractor.OpenRawDeflate(ctx, entry); !applies || !errors.Is(err, errStoreDown) {
		t.Errorf("OpenRawDeflate = %v, %v; want the read error, so that the entry is tried again", applies, err)
	}
	if _, err := extractor.ExtractEntry(ctx, entry); !errors.Is(err, errStoreDown) {
		t.Errorf("ExtractEntry = %v; want the read error", err)
	}

	storage.fail.Store(false)
	body, _, applies, err := extractor.OpenRawDeflate(ctx, entry)
	if err != nil || !applies {
		t.Fatalf("OpenRawDeflate = %v, %v", applies, err)
	}
	if err := body.Close(); err != nil {
		t.Error(err)
	}
}

func TestAnEntrySaidToLieBeforeTheArchiveIsNeverRequested(t *testing.T) {
	ctx := context.Background()
	archive := buildZipArchive(map[string]string{"a.txt": strings.Repeat("hello world ", 400)})
	directory := bytes.Index(archive, []byte("PK\x01\x02"))
	damaged := append(bytes.Clone(archive[:directory-20]), archive[directory:]...)
	storage := NewMemoryStorage()
	if err := storage.PutObject(ctx, "a.zip", bytes.NewReader(damaged), int64(len(damaged)), "application/zip", nil); err != nil {
		t.Fatal(err)
	}
	extractor, err := NewZipExtractor(ctx, storage, "a.zip", "a.zip")
	if err != nil {
		t.Fatal(err)
	}
	entry := ArchiveEntry{Path: "a.txt", Method: extractor.reader.File[0].Method, CompressedSize: int64(extractor.reader.File[0].CompressedSize64)}
	if _, _, applies, err := extractor.OpenRawDeflate(ctx, entry); applies || err != nil {
		t.Errorf("OpenRawDeflate = %v, %v; want it not to apply", applies, err)
	}
	if _, err := extractor.ExtractEntry(ctx, entry); !errors.Is(err, errOutsideArchive) {
		t.Errorf("ExtractEntry = %v; want %v", err, errOutsideArchive)
	}
	for _, off := range []int64{-1, math.MaxInt64 - 10} {
		if _, err := (&R2ReaderAt{}).ReadAt(make([]byte, 30), off); !errors.Is(err, errOutsideArchive) {
			t.Errorf("R2ReaderAt.ReadAt at %d = %v; want %v", off, err, errOutsideArchive)
		}
	}
}

// lenientReaderAt answers a position far past the end from the start, as a
// store does that ignores a range it cannot parse.
type lenientReaderAt struct{ data []byte }

func (r lenientReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 || off >= int64(len(r.data)) {
		off = 0
	}
	return bytes.NewReader(r.data).ReadAt(p, off)
}

func TestADataOffsetThatOverflowsIsNotUsed(t *testing.T) {
	archive := buildZipArchive(map[string]string{"a.txt": "hello"})
	directory := bytes.Index(archive, []byte("PK\x01\x02"))
	end := bytes.LastIndex(archive, []byte("PK\x05\x06"))
	header := bytes.Clone(archive[directory:end])
	nameEnd := 46 + int(binary.LittleEndian.Uint16(header[28:]))
	extra := binary.LittleEndian.AppendUint64([]byte{1, 0, 8, 0}, math.MaxInt64-10)
	binary.LittleEndian.PutUint16(header[30:], uint16(len(extra)+len(header)-nameEnd))
	binary.LittleEndian.PutUint32(header[42:], math.MaxUint32)
	header = append(header[:nameEnd:nameEnd], append(extra, header[nameEnd:]...)...)
	tail := bytes.Clone(archive[end:])
	binary.LittleEndian.PutUint32(tail[12:], uint32(len(header)))
	crafted := append(append(bytes.Clone(archive[:directory]), header...), tail...)

	reader, err := zip.NewReader(lenientReaderAt{crafted}, int64(len(crafted)))
	if err != nil {
		t.Fatal(err)
	}
	if raw, err := reader.File[0].DataOffset(); err != nil || raw >= 0 {
		t.Fatalf("DataOffset = %d, %v; the archive should make it overflow", raw, err)
	}
	if offset, ok, err := dataOffset(reader.File[0]); ok || err != nil {
		t.Errorf("dataOffset = %d, %v, %v; want it refused", offset, ok, err)
	}
}
