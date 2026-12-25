package main

import (
	"archive/zip"
	"bytes"
	"compress/flate"
	"context"
	"errors"
	"hash/crc32"
	"io"
	"strings"
	"testing"
)

// wrappedZeros is a deflated entry of 4 GiB plus tail zero bytes whose headers
// declare only tail, as a writer without zip64 stores it.
func wrappedZeros(t *testing.T, name string, tail int64) rawEntry {
	t.Helper()
	const chunk = 64 << 20
	var raw bytes.Buffer
	fw, err := flate.NewWriter(&raw, flate.BestCompression)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.CopyN(fw, zeroReader{}, chunk); err != nil {
		t.Fatal(err)
	}
	if err := fw.Flush(); err != nil {
		t.Fatal(err)
	}
	// The flushed chunk ends on a byte boundary and refers to nothing before
	// itself, so repeating it repeats its data.
	data := bytes.Repeat(raw.Bytes(), (1<<32)/chunk)
	data = append(data, deflatedZeros(t, name, 0, tail).data...)

	crc := crc32.NewIEEE()
	if _, err := io.CopyN(crc, zeroReader{}, 1<<32+tail); err != nil {
		t.Fatal(err)
	}
	return rawEntry{name: name, method: zip.Deflate, declared: uint64(tail), crc: crc.Sum32(), data: data}
}

func TestEntrySizeWrappedAt4GiBExtracts(t *testing.T) {
	t.Parallel()
	const tail = 5000
	entry := wrappedZeros(t, "a.gml", tail)

	storage := &checkpointStorage{MemoryStorage: NewMemoryStorage()}
	err := runArchive(t, storage, "a", "a.zip", rawZip(t, entry), ExtractionConfig{
		Limits: ExtractionLimits{MaxRatio: 1 << 20},
	})
	if errs := entryErrors(storage); len(errs) > 0 {
		t.Errorf("entry errors = %q, want none", errs)
	}
	assertExtracted(t, err, storage.MemoryStorage, "a", 1)

	stored, _ := storage.GetData("assets/a/files/a.gml")
	want := bytes.Join([][]byte{gzipMemberHeader, entry.data, gzipTrailer(entry.crc, tail)}, nil)
	if !bytes.Equal(stored, want) {
		t.Errorf("stored %d bytes, want the entry's %d compressed bytes as a gzip member", len(stored), len(entry.data))
	}
	if got := storage.Options("assets/a/files/a.gml").OriginalSize; got != 1<<32+tail {
		t.Errorf("stored with original size %d, want the %d bytes it decodes to", got, int64(1<<32+tail))
	}
	if manifest := readManifest(t, storage.MemoryStorage, "a"); len(manifest) != 1 || manifest[0].Size != 1<<32+tail {
		t.Errorf("manifest = %+v, want a size of %d", manifest, int64(1<<32+tail))
	}
}

func TestEntrySizeWrappedAt4GiBIsCompressedAgain(t *testing.T) {
	t.Parallel()
	const tail = 5000
	entry := wrappedZeros(t, "a.gml", tail)
	entry.data = append(entry.data, "other bytes"...)

	storage := &checkpointStorage{MemoryStorage: NewMemoryStorage()}
	err := runArchive(t, storage, "a", "a.zip", rawZip(t, entry), ExtractionConfig{
		Limits: ExtractionLimits{MaxRatio: 1 << 20},
	})
	if errs := entryErrors(storage); len(errs) > 0 {
		t.Errorf("entry errors = %q, want none", errs)
	}
	assertExtracted(t, err, storage.MemoryStorage, "a", 1)
	if got := storage.Options("assets/a/files/a.gml").OriginalSize; got != 1<<32+tail {
		t.Errorf("stored with original size %d, want the %d bytes it decodes to", got, int64(1<<32+tail))
	}
	if manifest := readManifest(t, storage.MemoryStorage, "a"); len(manifest) != 1 || manifest[0].Size != 1<<32+tail {
		t.Errorf("manifest = %+v, want a size of %d", manifest, int64(1<<32+tail))
	}
}

// oneFileStorage refuses every upload after the first, whose answer it can lose.
type oneFileStorage struct {
	*MemoryStorage
	uploads int
	loseIt  bool
}

func (s *oneFileStorage) PutObject(ctx context.Context, key string, body io.Reader, size int64, contentType string, opts *PutOptions) error {
	if s.uploads++; s.uploads > 1 {
		return errors.New("storage is down")
	}
	if err := s.MemoryStorage.PutObject(ctx, key, body, size, contentType, opts); err != nil || !s.loseIt {
		return err
	}
	return errors.New("the answer was lost")
}

type rawDeflate rawEntry

func (e rawDeflate) OpenRawDeflate(context.Context, ArchiveEntry) (io.ReadCloser, uint32, bool, error) {
	return io.NopCloser(bytes.NewReader(e.data)), e.crc, true, nil
}

func TestWrappedSizeIsNotLeftWhenStoringFails(t *testing.T) {
	t.Parallel()
	entry := wrappedZeros(t, "a.gml", 5000)
	for name, tc := range map[string]struct {
		loseIt  bool
		uploads int
	}{"the second time": {false, 2}, "but the object was stored": {true, 1}} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			storage := &oneFileStorage{MemoryStorage: NewMemoryStorage(), loseIt: tc.loseIt}
			w := NewExtractionWorker(storage, ExtractionConfig{AssetID: "a"})
			_, _, err := w.transmuxUpload(context.Background(), rawDeflate(entry), ArchiveEntry{
				NormalizedPath: "a.gml", Size: 5000, CompressedSize: int64(len(entry.data)),
			}, newOverageAllowance(ExtractionLimits{MaxTotalBytes: 1 << 40, MaxRatio: 1 << 20}, 1<<20))
			if err == nil || storage.uploads != tc.uploads {
				t.Fatalf("err = %v after %d uploads, want upload %d to fail", err, storage.uploads, tc.uploads)
			}
			if _, ok := storage.GetData("assets/a/files/a.gml"); ok {
				t.Error("the object with the wrapped size is still served")
			}
		})
	}
}

func TestBytesBeyondDeclaredSizesShareOneAllowance(t *testing.T) {
	t.Parallel()
	const mib = 1 << 20
	storage := &checkpointStorage{MemoryStorage: NewMemoryStorage()}
	// Each entry alone decodes 3 MiB over its three attempts.
	err := runArchive(t, storage, "a", "a.zip", rawZip(t,
		deflatedZeros(t, "a.gml", 2048, mib),
		deflatedZeros(t, "b.gml", 2048, mib),
	), ExtractionConfig{Limits: ExtractionLimits{MaxTotalBytes: 7 * mib / 2}, MaxConcurrency: 2})
	assertNothingStored(t, err, storage.MemoryStorage, "a", 2, "MAX_EXTRACTED_BYTES")

	errs := beforeStartingOver(t, storage.checkpoints).Errors
	if len(errs) != 2 {
		t.Fatalf("entry errors = %v, want 2", errs)
	}
	for _, e := range errs {
		if !strings.Contains(e.Error, errArchiveLimit.Error()) || !strings.Contains(e.Error, "MAX_EXTRACTED_BYTES") {
			t.Errorf("entry error = %q, want the byte cap named", e.Error)
		}
	}
}

func TestEntrySmallerThanDeclaredIsNotStored(t *testing.T) {
	t.Parallel()
	storage := &checkpointStorage{MemoryStorage: NewMemoryStorage()}
	err := runArchive(t, storage, "a", "a.zip", rawZip(t, deflatedZeros(t, "a.gml", 4096, 2048)), ExtractionConfig{})
	assertNothingStored(t, err, storage.MemoryStorage, "a", 1, "decodes to 2048 bytes, central directory declares 4096")
}
