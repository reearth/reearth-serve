package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const sevenZipFixtures = "../../scripts/fixtures/sevenzip/data/"

func readFile(t testing.TB, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func assertGoldenTree(t *testing.T, filename string, archive []byte) {
	t.Helper()
	var want []goldenEntry
	if err := json.Unmarshal(readFile(t, sevenZipFixtures+"tree.golden.json"), &want); err != nil {
		t.Fatal(err)
	}
	if got := extractForGolden(t, filename, archive); !slices.Equal(got, want) {
		t.Errorf("extracted %+v\nwant %+v", got, want)
	}
}

func TestSevenZipMatchesFixtures(t *testing.T) {
	paths, _ := filepath.Glob(sevenZipFixtures + "*.7z")
	tested := 0
	for _, path := range paths {
		name := filepath.Base(path)
		if strings.Contains(name, "ppmd") {
			continue
		}
		tested++
		t.Run(name, func(t *testing.T) { assertGoldenTree(t, name, readFile(t, path)) })
	}
	if tested != 5 {
		t.Errorf("found %d fixtures, want 5", tested)
	}
}

func storedFiles(mem *MemoryStorage, assetID string) map[string]string {
	files := map[string]string{}
	for _, key := range extractedFiles(mem, assetID) {
		data, _ := mem.GetData(key)
		files[strings.TrimPrefix(key, "assets/"+assetID+"/files/")] = string(data)
	}
	return files
}

func extractSevenZip(t *testing.T, archive []byte, cfg ExtractionConfig) (map[string]string, error) {
	t.Helper()
	mem := NewMemoryStorage()
	err := runArchive(t, contentLengthStorage{mem}, "a", "a.7z", archive, cfg)
	return storedFiles(mem, "a"), err
}

func assertFiles(t *testing.T, got map[string]string, err error, want map[string]string) {
	t.Helper()
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if !maps.Equal(got, want) {
		t.Errorf("extracted %q, want %q", got, want)
	}
}

func TestSevenZipCoderChains(t *testing.T) {
	text := strings.Repeat("invented data ", 200)
	for name, coders := range map[string][]szCoder{
		"copy":                         {szCopy()},
		"lzma":                         {szLZMA(1 << 16)},
		"lzma2":                        {szLZMA2(8)},
		"deflate":                      {szDeflate()},
		"delta over lzma2":             {szLZMA2(8), szDelta(4)},
		"delta over copy over deflate": {szDeflate(), szCopy(), szDelta(256)},
	} {
		for headerName, header := range map[string][]szCoder{"plain": nil, "compressed": {szLZMA(1 << 16)}} {
			t.Run(name+", "+headerName+" header", func(t *testing.T) {
				archive := szArchive{encoded: header, folders: []szFolder{
					{coders: coders, files: []szFile{{name: "a.png", data: text}, {name: "b.png", data: "b"}}},
					{coders: []szCoder{szCopy()}, files: []szFile{{name: "c.png", data: "c", noCRC: true}}},
				}}.bytes(t)
				got, err := extractSevenZip(t, archive, ExtractionConfig{})
				assertFiles(t, got, err, map[string]string{"a.png": text, "b.png": "b", "c.png": "c"})
			})
		}
	}
}

func TestSevenZipX86Filter(t *testing.T) {
	// The CALL at offset 0 is stored with the address it jumps to.
	bcj := szCoder{id: []byte{3, 3, 1, 3}, encode: func(testing.TB, []byte) []byte { return []byte{0xe8, 5, 1, 0, 0, 0x90} }}
	want := "\xe8\x00\x01\x00\x00\x90"
	got, err := extractSevenZip(t, szArchive{folders: []szFolder{
		{coders: []szCoder{szCopy(), bcj}, files: []szFile{{name: "a.bin", data: want}}},
	}}.bytes(t), ExtractionConfig{})
	assertFiles(t, got, err, map[string]string{"a.bin": want})
}

func TestSevenZipEntriesWithoutData(t *testing.T) {
	archive := szArchive{
		withoutData: []szFile{
			{name: "d", directory: true},
			{name: "d/empty.txt"},
			{name: "deleted.txt", anti: true},
			{name: "deleted", directory: true, anti: true},
		},
		folders: []szFolder{
			{coders: []szCoder{szCopy()}, files: []szFile{{name: "d/zero.bin"}, {name: "d/a.bin", data: "a"}, {name: "d/last.bin"}}},
		},
	}.bytes(t)
	got, err := extractSevenZip(t, archive, ExtractionConfig{})
	assertFiles(t, got, err, map[string]string{"d/empty.txt": "", "d/zero.bin": "", "d/a.bin": "a", "d/last.bin": ""})

	storage := NewMemoryStorage()
	_ = storage.PutObject(context.Background(), "k", bytes.NewReader(archive), -1, "", nil)
	z, err := NewSevenZipExtractor(context.Background(), storage, "k", defaultExtractionLimits)
	if err != nil {
		t.Fatal(err)
	}
	type listed struct {
		index     int
		path      string
		directory bool
	}
	var entries []listed
	if err := z.ListEntries(context.Background(), func(e ArchiveEntry) error {
		entries = append(entries, listed{e.Index, e.Path, e.IsDirectory})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	want := []listed{{0, "d", true}, {1, "d/empty.txt", false}, {4, "d/zero.bin", false}, {5, "d/a.bin", false}, {6, "d/last.bin", false}}
	if !slices.Equal(entries, want) {
		t.Errorf("listed %+v, want %+v", entries, want)
	}
}

func TestSevenZipWithoutEntries(t *testing.T) {
	got, err := extractSevenZip(t, szWrap(nil, nil), ExtractionConfig{})
	assertFiles(t, got, err, map[string]string{})
}

func TestSevenZipExtractEntry(t *testing.T) {
	ctx := context.Background()
	storage := NewMemoryStorage()
	archive := szArchive{
		withoutData: []szFile{{name: "d", directory: true}, {name: "empty"}},
		folders: []szFolder{
			{coders: []szCoder{szCopy()}, files: []szFile{{name: "a", data: "first"}}},
			{coders: []szCoder{szLZMA2(8)}, files: []szFile{{name: "b", data: "second"}, {name: "c", data: "third"}}},
		},
	}.bytes(t)
	_ = storage.PutObject(ctx, "k", bytes.NewReader(archive), -1, "", nil)
	z, err := NewSevenZipExtractor(ctx, storage, "k", defaultExtractionLimits)
	if err != nil {
		t.Fatal(err)
	}
	for index, want := range map[int]string{1: "", 2: "first", 3: "second", 4: "third"} {
		rc, err := z.ExtractEntry(ctx, ArchiveEntry{Index: index})
		if err != nil {
			t.Fatal(err)
		}
		got, err := io.ReadAll(rc)
		if err != nil || string(got) != want {
			t.Errorf("entry %d = %q, %v, want %q", index, got, err, want)
		}
		_ = rc.Close()
	}
	for _, index := range []int{0, 5} {
		if _, err := z.ExtractEntry(ctx, ArchiveEntry{Index: index}); err == nil {
			t.Errorf("entry %d opened, want an error", index)
		}
	}
}

// rangeStorage counts the ranged reads of an archive.
type rangeStorage struct {
	contentLengthStorage
	offsets []int64
}

func (s *rangeStorage) GetObjectRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error) {
	s.offsets = append(s.offsets, offset)
	return s.contentLengthStorage.GetObjectRange(ctx, key, offset, length)
}

func TestSevenZipReadsEachFolderOnce(t *testing.T) {
	folder := func(names ...string) szFolder {
		f := szFolder{coders: []szCoder{szCopy()}}
		for _, name := range names {
			f.files = append(f.files, szFile{name: name, data: "12345678"})
		}
		return f
	}
	archive := szArchive{folders: []szFolder{folder("a", "../outside", "b"), folder("c", "d")}}.bytes(t)
	storage := &rangeStorage{contentLengthStorage: contentLengthStorage{NewMemoryStorage()}}
	err := runArchive(t, storage, "a", "a.7z", archive, ExtractionConfig{})
	const data = "12345678"
	assertFiles(t, storedFiles(storage.MemoryStorage, "a"), err, map[string]string{"a": data, "b": data, "c": data, "d": data})

	var folders []int64
	for _, offset := range storage.offsets {
		if offset == sevenZipSignatureSize || offset == sevenZipSignatureSize+24 {
			folders = append(folders, offset)
		}
	}
	if want := []int64{sevenZipSignatureSize, sevenZipSignatureSize + 24}; !slices.Equal(folders, want) {
		t.Errorf("read folders at %v, want %v", folders, want)
	}
}

func TestSevenZipResumes(t *testing.T) {
	ctx := context.Background()
	mem := NewMemoryStorage()
	archive := szArchive{folders: []szFolder{{coders: []szCoder{szLZMA2(8)}, files: []szFile{
		{name: "a", data: "first"}, {name: "b", data: "second"}, {name: "c", data: "third"},
	}}}}.bytes(t)
	_ = mem.PutObject(ctx, "assets/a/_archive/_entry_list.jsonl", strings.NewReader(""), 0, "", nil)
	if err := NewCheckpointManager(mem, "assets/a").Save(ctx, &JobCheckpoint{Phase: "extracting", LastProcessedIndex: 1}); err != nil {
		t.Fatal(err)
	}
	err := runArchive(t, mem, "a", "a.7z", archive, ExtractionConfig{})
	assertFiles(t, storedFiles(mem, "a"), err, map[string]string{"c": "third"})
}

func TestSevenZipChecksumMismatchFailsOnlyThatFile(t *testing.T) {
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	archive := szArchive{folders: []szFolder{{coders: []szCoder{szLZMA2(8)}, files: []szFile{
		{name: "a", data: "first"}, {name: "b", data: "second", wrongCRC: true}, {name: "c", data: "third"},
	}}}}.bytes(t)
	got, err := extractSevenZip(t, archive, ExtractionConfig{WorkerAPIURL: ts.URL})
	assertFiles(t, got, err, map[string]string{"a": "first", "c": "third"})
	srv.mu.Lock()
	defer srv.mu.Unlock()
	if msg, _ := srv.bodies[len(srv.bodies)-1]["error"].(string); !strings.Contains(msg, "crc32 mismatch") {
		t.Errorf("job error = %q, want the checksum mismatch", msg)
	}
}

func TestSevenZipDamagedStreamEndsTheRun(t *testing.T) {
	archive := szArchive{folders: []szFolder{{coders: []szCoder{szLZMA2(8)}, files: []szFile{
		{name: "a", data: strings.Repeat("first ", 100)}, {name: "b", data: "second"},
	}}}}.bytes(t)
	archive[sevenZipSignatureSize] = 0x7f
	got, err := extractSevenZip(t, archive, ExtractionConfig{})
	if err == nil || len(got) > 0 {
		t.Errorf("extracted %q with error %v, want a failed run", got, err)
	}
}

func TestSevenZipDamageIsNeverSilent(t *testing.T) {
	want := map[string]string{"a": "first first first first", "b": "second"}
	archive := szArchive{encoded: []szCoder{szLZMA(1 << 16)}, folders: []szFolder{{coders: []szCoder{szLZMA(1 << 16)}, files: []szFile{
		{name: "a", data: want["a"]}, {name: "b", data: want["b"]},
	}}}}.bytes(t)
	check := func(what string, damaged []byte) {
		got, _ := extractSevenZip(t, damaged, ExtractionConfig{})
		for name, data := range got {
			if want[name] != data {
				t.Errorf("%s: extracted %q as %q", what, name, data)
			}
		}
	}
	for i := range archive {
		damaged := bytes.Clone(archive)
		damaged[i] ^= 0x10
		check("one bit changed", damaged)

		_, err := extractSevenZip(t, archive[:i], ExtractionConfig{})
		if err == nil {
			t.Errorf("an archive cut to %d of %d bytes was accepted", i, len(archive))
		}
	}
}

func TestSevenZipRefusals(t *testing.T) {
	one := func(c ...szCoder) []byte {
		return szArchive{folders: []szFolder{{coders: c, files: []szFile{{name: "a", data: "data"}}}}}.bytes(t)
	}
	method := func(id ...byte) []byte { return one(szCoder{id: id, encode: same}) }
	badStart := szWrap(nil, nil)
	badStart[8]++
	badHeader := one(szCopy())
	badHeader[len(badHeader)-1]++
	badVersion := szWrap(nil, nil)
	badVersion[6] = 1
	badEncoded := szArchive{encoded: []szCoder{szCopy()}, folders: []szFolder{{coders: []szCoder{szCopy()}, files: []szFile{{name: "a", data: "data"}}}}}.bytes(t)
	badEncoded[sevenZipSignatureSize+len("data")+5]++

	for _, tc := range []struct {
		name        string
		archive     []byte
		message     string
		unsupported bool
	}{
		{"PPMd", readFile(t, sevenZipFixtures+"libarchive-ppmd.7z"), "PPMd", true},
		{"BCJ2", method(3, 3, 1, 0x1b), "BCJ2", true},
		{"ARM", method(3, 3, 5, 1), "ARM filter", true},
		{"ARM64", method(0x0a), "ARM64 filter", true},
		{"encryption", method(6, 0xf1, 7, 1), "encryption", true},
		{"unknown method", method(0x7e, 0x7f), "method 7e7f", true},
		{"later version", badVersion, "version 1", true},
		{"first of several volumes", one(szCopy())[:40], "one volume of several", false},
		{"later volume", []byte(strings.Repeat("x", 100)), "not a 7z archive", false},
		{"start header checksum", badStart, "start header checksum mismatch", false},
		{"header checksum", badHeader, "header checksum mismatch", false},
		{"encoded header checksum", badEncoded, "decoded header checksum mismatch", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := extractSevenZip(t, tc.archive, ExtractionConfig{})
			if err == nil || !strings.Contains(err.Error(), tc.message) {
				t.Fatalf("Run = %v, want %q", err, tc.message)
			}
			if errors.Is(err, errArchiveUnsupported) != tc.unsupported {
				t.Errorf("errors.Is(%v, errArchiveUnsupported) = %v", err, !tc.unsupported)
			}
			if len(got) > 0 {
				t.Errorf("refused archive still wrote %q", got)
			}
		})
	}
}

func TestSevenZipListingStopsWhenCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	mem := NewMemoryStorage()
	_ = mem.PutObject(ctx, "k", bytes.NewReader(szArchive{withoutData: []szFile{{name: "a"}}}.bytes(t)), -1, "", nil)
	z, err := NewSevenZipExtractor(ctx, mem, "k", defaultExtractionLimits)
	if err != nil {
		t.Fatal(err)
	}
	if err := z.ListEntries(ctx, func(ArchiveEntry) error { return nil }); !errors.Is(err, context.Canceled) {
		t.Errorf("listing after cancellation = %v, want context.Canceled", err)
	}
}
