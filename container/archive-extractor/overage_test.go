package main

import (
	"archive/zip"
	"bytes"
	"compress/flate"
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
	assertExtracted(t, err, storage.MemoryStorage, "a", 0)

	errs := entryErrors(storage)
	if len(errs) != 2 {
		t.Fatalf("entry errors = %q, want 2", errs)
	}
	for _, e := range errs {
		if !strings.Contains(e, errArchiveLimit.Error()) || !strings.Contains(e, "MAX_EXTRACTED_BYTES") {
			t.Errorf("entry error = %q, want the byte cap named", e)
		}
	}
}

func TestEntrySmallerThanDeclaredIsNotStored(t *testing.T) {
	t.Parallel()
	storage := &checkpointStorage{MemoryStorage: NewMemoryStorage()}
	err := runArchive(t, storage, "a", "a.zip", rawZip(t, deflatedZeros(t, "a.gml", 4096, 2048)), ExtractionConfig{})
	assertExtracted(t, err, storage.MemoryStorage, "a", 0)
	if errs := entryErrors(storage); len(errs) != 1 || !strings.Contains(errs[0], "decodes to 2048 bytes, central directory declares 4096") {
		t.Errorf("entry errors = %q, want the short entry reported", errs)
	}
}
