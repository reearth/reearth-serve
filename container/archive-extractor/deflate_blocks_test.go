package main

import (
	"archive/zip"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"strings"
	"testing"
)

// deflated compresses data and flushes after each piece of size bytes, for the
// given number of times.
func deflated(t *testing.T, data []byte, size, flushes int) []byte {
	t.Helper()
	var out bytes.Buffer
	w, err := flate.NewWriter(&out, flate.DefaultCompression)
	if err != nil {
		t.Fatal(err)
	}
	for ; len(data) > 0; flushes-- {
		n := len(data)
		if flushes > 0 {
			n = min(size, n)
		}
		if _, err := w.Write(data[:n]); err != nil {
			t.Fatal(err)
		}
		if err := w.Flush(); err != nil {
			t.Fatal(err)
		}
		data = data[n:]
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func storeZipEntry(t *testing.T, storage *MemoryStorage, raw, content []byte) ExtractionConfig {
	t.Helper()
	return storeZipEntryOfSize(t, storage, raw, content, uint64(len(content)))
}

func storeZipEntryOfSize(t *testing.T, storage *MemoryStorage, raw, content []byte, size uint64) ExtractionConfig {
	t.Helper()
	var archive bytes.Buffer
	zw := zip.NewWriter(&archive)
	w, err := zw.CreateRaw(&zip.FileHeader{
		Name: "city.gml", Method: zip.Deflate, CRC32: crc32.ChecksumIEEE(content),
		CompressedSize64: uint64(len(raw)), UncompressedSize64: size,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	key := "assets/blocks/archive.zip"
	if err := storage.PutObject(context.Background(), key, bytes.NewReader(archive.Bytes()), int64(archive.Len()), "application/zip", nil); err != nil {
		t.Fatal(err)
	}
	return ExtractionConfig{AssetID: "blocks", ArchiveKey: key, ArchiveFilename: "archive.zip", ArchiveFormat: "zip"}
}

func assertGunzips(t *testing.T, stored, content []byte) {
	t.Helper()
	gz, err := gzip.NewReader(bytes.NewReader(stored))
	if err != nil {
		t.Fatal(err)
	}
	if got, err := io.ReadAll(gz); err != nil || !bytes.Equal(got, content) {
		t.Fatalf("the stored file decodes to %d bytes, error %v; want the %d of the entry", len(got), err, len(content))
	}
}

// damagedStorage changes one byte in the second read of the given length, or in
// each one from there on.
type damagedStorage struct {
	*MemoryStorage
	length  int64
	forGood bool
	reads   int
}

func (s *damagedStorage) GetObjectRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error) {
	body, err := s.MemoryStorage.GetObjectRange(ctx, key, offset, length)
	if err != nil || length != s.length {
		return body, err
	}
	if s.reads++; s.reads == 1 || s.reads > 2 && !s.forGood {
		return body, nil
	}
	data, err := io.ReadAll(body)
	if err != nil {
		return nil, err
	}
	data[1000] ^= 1
	return io.NopCloser(bytes.NewReader(data)), nil
}

func TestSecondReadOfAnEntryIsChecked(t *testing.T) {
	content := bytes.Repeat([]byte("0123456789"), 1000)
	var raw bytes.Buffer
	w, err := flate.NewWriter(&raw, flate.NoCompression)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(content); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	raw.WriteString("other bytes")

	captureLog(t)
	storage := &damagedStorage{MemoryStorage: NewMemoryStorage(), length: int64(raw.Len())}
	cfg := storeZipEntry(t, storage.MemoryStorage, raw.Bytes(), content)
	if err := (&fakeClock{}).use(NewExtractionWorker(storage, cfg)).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	stored, _ := storage.GetData("assets/blocks/files/city.gml")
	assertGunzips(t, stored, content)
	if storage.reads != 3 {
		t.Errorf("the entry was read %d times, want 3", storage.reads)
	}

	storage = &damagedStorage{MemoryStorage: NewMemoryStorage(), length: int64(raw.Len()), forGood: true}
	cfg = storeZipEntry(t, storage.MemoryStorage, raw.Bytes(), content)
	if err := (&fakeClock{}).use(NewExtractionWorker(storage, cfg)).Run(context.Background()); !errors.Is(err, errNothingStored) {
		t.Errorf("error = %v, want %v", err, errNothingStored)
	}
	if _, ok := storage.GetData("assets/blocks/files/city.gml"); ok {
		t.Error("a file that was read differently each time is stored")
	}
}

// noDeletes refuses to delete files.
type noDeletes struct{ *hookStorage }

func (s noDeletes) DeleteObject(ctx context.Context, key string) error {
	if strings.Contains(key, "/files/") {
		return errInjected
	}
	return s.hookStorage.DeleteObject(ctx, key)
}

// Bytes after the data make the first object unreadable. Tiny blocks do not.
func TestFirstObjectIsOnlyKeptWhenItIsReadable(t *testing.T) {
	content := bytes.Repeat([]byte("0123456789"), 10_000)
	tiny := deflated(t, content, 20, len(content))
	followed := append(deflated(t, content, len(content), 0), "other bytes"...)
	for name, tc := range map[string]struct {
		raw      []byte
		noDelete bool // or else no second upload
		readable bool
		wantErr  error
	}{
		"tiny blocks without a second upload": {tiny, false, true, errNothingStored},
		"tiny blocks without a delete":        {tiny, true, true, nil},
		"followed without a second upload":    {followed, false, false, errNothingStored},
		"followed without a delete":           {followed, true, true, nil},
	} {
		t.Run(name, func(t *testing.T) {
			captureLog(t)
			hooked := &hookStorage{MemoryStorage: NewMemoryStorage()}
			var storage ObjectStorage = hooked
			if tc.noDelete {
				storage = noDeletes{hooked}
			} else {
				uploads := 0
				hooked.onPut = func(context.Context, string) error {
					if uploads++; uploads > 1 {
						return errInjected
					}
					return nil
				}
			}
			cfg := storeZipEntry(t, hooked.MemoryStorage, tc.raw, content)
			err := (&fakeClock{}).use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background())
			if !errors.Is(err, tc.wantErr) {
				t.Errorf("error = %v, want %v", err, tc.wantErr)
			}
			stored, ok := hooked.GetData("assets/blocks/files/city.gml")
			if ok != tc.readable {
				t.Fatalf("stored: %t, want %t", ok, tc.readable)
			}
			if ok {
				assertGunzips(t, stored, content)
			}
		})
	}
}

func TestBlockLimit(t *testing.T) {
	const decoded = 10_000
	atLimit := deflateBlocks{count: freeSmallBlocks + decoded/minBlockBytes}
	overLimit := deflateBlocks{count: atLimit.count + 1}
	if atLimit.wasteful(decoded) || !overLimit.wasteful(decoded) {
		t.Errorf("%d blocks are wasteful: %t, and one more: %t; want false and true", atLimit.count, atLimit.wasteful(decoded), overLimit.wasteful(decoded))
	}
}

func TestSizeInTheManifestIsTheOneStored(t *testing.T) {
	content := []byte(strings.Repeat("<a/>", 100))
	storage := NewMemoryStorage()
	cfg := storeZipEntryOfSize(t, storage, deflated(t, content, len(content), 0), content, 1<<32+uint64(len(content)))
	cfg.Limits.MaxRatio = 1 << 40
	if err := NewExtractionWorker(storage, cfg).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	stored, _ := storage.GetData("assets/blocks/files/city.gml")
	if manifest := readManifest(t, storage, "blocks"); !bytes.Equal(stored, content) || len(manifest) != 1 ||
		manifest[0].Size != int64(len(content)) || manifest[0].ContentEncoding != "" {
		t.Errorf("stored %d bytes, manifest = %+v; want the %d bytes as they are", len(stored), manifest, len(content))
	}
}

func TestZipDataThatIsNotStoredAsItIs(t *testing.T) {
	var text strings.Builder
	for i := range 20_000 {
		fmt.Fprintf(&text, "<bldg:Building gml:id=\"BLD_%d\"/>\n", i*i)
	}
	all := []byte(text.String())
	for _, c := range []struct {
		name    string
		content []byte
		raw     []byte
		asItIs  bool
	}{
		{"a flush every 4 KiB", all, deflated(t, all, 4<<10, len(all)), true},
		{"a flush every 1 KiB", all, deflated(t, all, 1<<10, len(all)), true},
		{"a flush every 25 bytes in a small file", all[:10_000], deflated(t, all[:10_000], 25, 400), true},
		{"a flush every 40 bytes", all, deflated(t, all, 40, len(all)), false},
		{"other bytes after the data", all, append(deflated(t, all, 64<<10, len(all)), "other bytes"...), false},
	} {
		t.Run(c.name, func(t *testing.T) {
			storage, content := NewMemoryStorage(), c.content
			worker := NewExtractionWorker(storage, storeZipEntry(t, storage, c.raw, content))
			if err := worker.Run(context.Background()); err != nil {
				t.Fatal(err)
			}

			stored, ok := storage.GetData("assets/blocks/files/city.gml")
			if !ok {
				t.Fatal("the file is not stored")
			}
			assertGunzips(t, stored, content)
			if asItIs := bytes.Contains(stored, c.raw); asItIs != c.asItIs {
				t.Errorf("stored as it is: %t, want %t", asItIs, c.asItIs)
			}
			data, blocks := newDeflateReader(bytes.NewReader(stored[len(gzipMemberHeader):]))
			if _, err := io.Copy(io.Discard, data); err != nil {
				t.Fatal(err)
			}
			if blocks.wasteful(int64(len(content))) {
				t.Errorf("the stored file has %d blocks", blocks.count)
			}
			if manifest := readManifest(t, storage, "blocks"); len(manifest) != 1 || manifest[0].Size != int64(len(content)) || manifest[0].SHA256 == "" {
				t.Errorf("manifest = %+v", manifest)
			}
		})
	}
}
