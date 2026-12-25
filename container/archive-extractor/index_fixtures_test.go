package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"hash/crc32"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

var updateFixtures = flag.Bool("update", false, "rewrite the .index and .pack files in scripts/fixtures/tar/data")

const tarFixtures = "../../scripts/fixtures/tar/data/"

func readTarFixtures(t *testing.T) []fixtureGolden {
	t.Helper()
	paths, err := filepath.Glob(tarFixtures + "*.golden.json")
	if err != nil || len(paths) == 0 {
		t.Fatalf("no golden lists found: %v", err)
	}
	var goldens []fixtureGolden
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var g fixtureGolden
		if err := json.Unmarshal(raw, &g); err != nil {
			t.Fatal(err)
		}
		goldens = append(goldens, g)
	}
	return goldens
}

func checkFixtureBytes(t *testing.T, name string, got []byte, exists bool) {
	t.Helper()
	path := tarFixtures + name
	if *updateFixtures {
		_ = os.Remove(path)
		if exists {
			if err := os.WriteFile(path, got, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		return
	}
	want, err := os.ReadFile(path)
	if (err == nil) != exists {
		t.Fatalf("%s: written = %v, committed: %v", name, exists, err)
	}
	if !bytes.Equal(got, want) {
		t.Errorf("%s differs from the committed file", name)
	}
}

func TestIndexMatchesSharedFixtures(t *testing.T) {
	for _, g := range readTarFixtures(t) {
		t.Run(g.Archive, func(t *testing.T) {
			archive, err := os.ReadFile(tarFixtures + g.Archive)
			if err != nil {
				t.Fatal(err)
			}
			run := runIndexed(t, g.Archive, archive, ExtractionConfig{})
			checkFixtureBytes(t, g.Archive+".index", run.index, true)
			checkFixtureBytes(t, g.Archive+".pack", run.pack, run.pack != nil)

			listed := []goldenEntry{}
			files := run.parsed.contents(t, run.data())
			for _, e := range run.parsed.entries {
				listed = append(listed, goldenEntry{Path: e.path, Size: int64(len(files[e.path])), CRC32: fmt.Sprintf("%08x", crc32.ChecksumIEEE(files[e.path]))})
			}
			if got, want := fmt.Sprint(listed), fmt.Sprint(g.Entries); got != want {
				t.Errorf("index lists %s\nwant %s", got, want)
			}
			run.assertSameAsExtracted(t)
		})
	}
}

// indexedRun is what one run with ArchiveIndex on left in storage.
type indexedRun struct {
	storage *MemoryStorage
	archive []byte
	index   []byte
	pack    []byte
	parsed  parsedIndex
}

func (r indexedRun) data() []byte {
	if r.pack != nil {
		return r.pack
	}
	return r.archive
}

func runIndexed(t testing.TB, filename string, archive []byte, cfg ExtractionConfig) indexedRun {
	t.Helper()
	storage := newTaggedStorage()
	cfg.AssetID, cfg.ArchiveKey, cfg.ArchiveFilename, cfg.ArchiveIndex = "a", "assets/a/"+filename, filename, true
	if cfg.ArchiveFormat == "" {
		cfg.ArchiveFormat = DetectArchiveFormat(filename)
	}
	ctx := context.Background()
	_ = storage.PutObject(ctx, cfg.ArchiveKey, bytes.NewReader(archive), -1, "", nil)
	if err := NewExtractionWorker(storage, cfg).Run(ctx); err != nil {
		t.Fatalf("Run: %v", err)
	}
	r := indexedRun{storage: storage.mem, archive: archive}
	var ok bool
	if r.index, ok = storage.mem.GetData("assets/a/_archive/container.v2"); !ok {
		t.Fatal("no index was written")
	}
	r.pack, _ = storage.mem.GetData("assets/a/_archive/pack.v1")
	r.parsed = parseIndex(t, r.index)
	if (r.parsed.format == formatPack) != (r.pack != nil) {
		t.Fatalf("index format %v, pack written: %v", r.parsed.format, r.pack != nil)
	}
	if r.parsed.sourceSize != int64(len(archive)) {
		t.Fatalf("source size %d, want %d", r.parsed.sourceSize, len(archive))
	}
	return r
}

// assertSameAsExtracted compares the entries read through the index with the
// files that extraction stored.
func (r indexedRun) assertSameAsExtracted(t testing.TB) {
	t.Helper()
	stored := map[string][]byte{}
	const prefix = "assets/a/files/"
	for _, key := range r.storage.Keys() {
		if path, ok := strings.CutPrefix(key, prefix); ok {
			data, _ := r.storage.GetData(key)
			if ShouldCompress(path, minCompressSize) && bytes.HasPrefix(data, gzipMemberHeader[:3]) {
				var err error
				if data, err = decodeStandard(data, 1<<40); err != nil {
					t.Fatal(err)
				}
			}
			stored[path] = data
		}
	}
	files := r.parsed.contents(t, r.data())
	if len(files) != len(stored) {
		t.Errorf("index lists %d files, extraction stored %d", len(files), len(stored))
	}
	for path, want := range stored {
		if got, ok := files[path]; !ok || !bytes.Equal(got, want) {
			t.Errorf("%q: index gives %d bytes (listed: %v), extraction stored %d", path, len(got), ok, len(want))
		}
	}
}
