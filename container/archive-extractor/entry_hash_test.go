package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strings"
	"testing"
)

type entryFile struct {
	name, content string
}

func archiveOf(t *testing.T, format string, files ...entryFile) []byte {
	t.Helper()
	var buf bytes.Buffer
	var err error
	if format == "zip" || format == "zip-stored" {
		zw := zip.NewWriter(&buf)
		method := zip.Deflate
		if format == "zip-stored" {
			method = zip.Store
		}
		for _, f := range files {
			w, werr := zw.CreateHeader(&zip.FileHeader{Name: f.name, Method: method})
			if werr != nil {
				t.Fatal(werr)
			}
			_, werr = io.WriteString(w, f.content)
			err = errors.Join(err, werr)
		}
		err = errors.Join(err, zw.Close())
	} else {
		out := io.WriteCloser(nopWriteCloser{&buf})
		if format == "tar.gz" {
			out = gzip.NewWriter(&buf)
		}
		tw := tar.NewWriter(out)
		for _, f := range files {
			err = errors.Join(err, tw.WriteHeader(&tar.Header{Name: f.name, Mode: 0o644, Size: int64(len(f.content))}))
			_, werr := io.WriteString(tw, f.content)
			err = errors.Join(err, werr)
		}
		err = errors.Join(err, tw.Close(), out.Close())
	}
	if err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

type nopWriteCloser struct{ io.Writer }

func (nopWriteCloser) Close() error { return nil }

func manifestByPath(t *testing.T, mem *MemoryStorage) map[string]FileEntry {
	t.Helper()
	byPath := make(map[string]FileEntry)
	for _, fe := range readManifest(t, mem, "A") {
		if _, dup := byPath[fe.Path]; dup {
			t.Errorf("manifest lists %q twice", fe.Path)
		}
		if fe.Failed {
			t.Errorf("manifest lists the failed upload of %q", fe.Path)
		}
		byPath[fe.Path] = fe
	}
	return byPath
}

func assertHashed(t *testing.T, mem *MemoryStorage, fe FileEntry) {
	t.Helper()
	data, ok := mem.GetData("assets/A/files/" + fe.Path)
	if !ok {
		t.Errorf("nothing is stored for %q", fe.Path)
		return
	}
	if want := sha256Hex(data); fe.SHA256 != want || fe.Integrity != "verified" {
		t.Errorf("%q has sha256 %q (%q), the stored object hashes to %q", fe.Path, fe.SHA256, fe.Integrity, want)
	}
}

func assertNotHashed(t *testing.T, fe FileEntry) {
	t.Helper()
	if fe.Path == "" || fe.SHA256 != "" || fe.Integrity != "" {
		t.Errorf("entry = %+v, want it listed without a SHA-256", fe)
	}
}

func TestManifestHashesTheStoredBytes(t *testing.T) {
	files := []entryFile{
		{"big.json", strings.Repeat(`{"a":1}`, 1000)},
		{"small.json", `{"a":1}`},
		{"photo.png", strings.Repeat("p", 5000)},
		{"empty.txt", ""},
		{"empty.png", ""},
	}
	for _, format := range []string{"zip", "zip-stored", "tar", "tar.gz"} {
		t.Run(format, func(t *testing.T) {
			storage := NewMemoryStorage()
			cfg := storeArchive(t, storage, strings.TrimSuffix(format, "-stored"), archiveOf(t, format, files...))
			if err := NewExtractionWorker(storage, cfg).Run(context.Background()); err != nil {
				t.Fatal(err)
			}
			got := manifestByPath(t, storage)
			if len(got) != len(files) {
				t.Fatalf("manifest lists %d files, want %d", len(got), len(files))
			}
			for _, fe := range got {
				assertHashed(t, storage, fe)
			}
			if big := got["big.json"]; big.ContentEncoding != "gzip" || big.SHA256 == sha256Hex([]byte(files[0].content)) {
				t.Errorf("big.json = %+v, want the hash of its gzip form", big)
			}
		})
	}
}

func TestManifestHashesTheFilesOfEveryArchiveFormat(t *testing.T) {
	archives := map[string][]byte{
		"sample.tar.bz2": readFile(t, "testdata/sample.tar.bz2"),
		"blocks.tar.xz":  readFile(t, "testdata/blocks.tar.xz"),
		"sample.tar.zst": readFile(t, "testdata/sample.tar.zst"),
		"coders.7z": szArchive{folders: []szFolder{
			{coders: []szCoder{szLZMA2(8)}, files: []szFile{{name: "a.json", data: strings.Repeat(`{"a":1}`, 1000)}, {name: "b.png", data: "b"}}},
			{coders: []szCoder{szCopy()}, files: []szFile{{name: "c.txt", data: "c"}}},
		}}.bytes(t),
	}
	for name, archive := range archives {
		t.Run(name, func(t *testing.T) {
			storage := NewMemoryStorage()
			if err := runArchive(t, storage, "A", name, archive, ExtractionConfig{}); err != nil {
				t.Fatal(err)
			}
			got := manifestByPath(t, storage)
			if len(got) == 0 || len(got) != len(extractedFiles(storage, "A")) {
				t.Fatalf("manifest lists %d files, %d are stored", len(got), len(extractedFiles(storage, "A")))
			}
			for _, fe := range got {
				assertHashed(t, storage, fe)
			}
		})
	}
}

func TestManifestHashesWhatTheS3ClientSends(t *testing.T) {
	storage := newS3UploadStorage(t)
	cfg := storeArchive(t, storage, "zip", archiveOf(t, "zip",
		entryFile{"big.json", strings.Repeat(`{"a":1}`, 1000)}, entryFile{"photo.png", strings.Repeat("p", 5000)}, entryFile{"empty.png", ""}))
	if err := NewExtractionWorker(storage, cfg).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	got := manifestByPath(t, storage.MemoryStorage)
	if len(got) != 3 {
		t.Fatalf("manifest lists %d files, want 3", len(got))
	}
	for _, fe := range got {
		assertHashed(t, storage.MemoryStorage, fe)
	}
}

// crashAndResume stops a run after it recorded entries above the resume index,
// lets edit change the recorded chunk lines, and runs the job to its end.
func crashAndResume(t *testing.T, edit func(line *FileEntry)) map[string]FileEntry {
	t.Helper()
	names := entryNames(30)
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", names))
	cfg.MaxConcurrency = 2
	cfg.CheckpointEvery = 5
	ctx, crash := context.WithCancel(context.Background())
	defer crash()
	storage.onPut = func(ctx context.Context, name string) error {
		switch name {
		case names[10]:
			<-ctx.Done()
		case names[29]:
			crash()
		}
		return ctx.Err()
	}
	if err := NewExtractionWorker(storage, cfg).Run(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("first Run error = %v, want context.Canceled", err)
	}
	last := storage.checkpoints[len(storage.checkpoints)-1]
	if last.LastProcessedIndex != 9 {
		t.Fatalf("resume index = %d, want 9", last.LastProcessedIndex)
	}
	recorded := 0
	for _, key := range storage.Keys() {
		if !isManifestChunk(key) {
			continue
		}
		data, _ := storage.GetData(key)
		var lines []FileEntry
		for dec := json.NewDecoder(bytes.NewReader(data)); dec.More(); {
			var fe FileEntry
			if err := dec.Decode(&fe); err != nil {
				t.Fatal(err)
			}
			edit(&fe)
			lines = append(lines, fe)
		}
		recorded += len(lines)
		if err := storage.MemoryStorage.PutObject(context.Background(), key, bytes.NewReader(encodeJSONL(lines)), -1, "", nil); err != nil {
			t.Fatal(err)
		}
	}
	if recorded <= 10 {
		t.Fatalf("%d entries recorded, want some above the resume index", recorded)
	}

	storage.onPut = nil
	if err := NewExtractionWorker(storage, cfg).Run(context.Background()); err != nil {
		t.Fatalf("resumed Run: %v", err)
	}
	got := manifestByPath(t, storage.MemoryStorage)
	if len(got) != len(names) {
		t.Fatalf("manifest lists %d files, want %d", len(got), len(names))
	}
	for _, fe := range got {
		if fe.SHA256 != "" {
			assertHashed(t, storage.MemoryStorage, fe)
		}
	}
	return got
}

func hashed(entries map[string]FileEntry) int {
	n := 0
	for _, fe := range entries {
		if fe.SHA256 != "" {
			n++
		}
	}
	return n
}

func TestResumedRunKeepsEveryHash(t *testing.T) {
	got := crashAndResume(t, func(*FileEntry) {})
	if n := hashed(got); n != len(got) {
		t.Errorf("%d of %d entries have a hash", n, len(got))
	}
}

func TestResumeAfterARunThatRecordedNoHashes(t *testing.T) {
	got := crashAndResume(t, func(line *FileEntry) { line.setSHA256("") })
	if n := hashed(got); n == 0 || n == len(got) {
		t.Errorf("%d of %d entries have a hash, want only those the second run stored alone", n, len(got))
	}
	assertNotHashed(t, got[entryNames(30)[0]])
}

func TestEntryStoredAgainWithOtherBytesHasNoHash(t *testing.T) {
	names := entryNames(30)
	got := crashAndResume(t, func(line *FileEntry) {
		if line.Path == names[12] {
			line.setSHA256(sha256Hex([]byte("bytes of an earlier encoder")))
		}
	})
	assertNotHashed(t, got[names[12]])
	if n := hashed(got); n != len(got)-1 {
		t.Errorf("%d of %d entries have a hash, want all but one", n, len(got))
	}
}

func TestRepeatedNames(t *testing.T) {
	for _, tc := range []struct {
		name, format string
		files        []entryFile
		path         string
		size         int64
		hashed       bool
	}{
		{"zip stores only the last", "zip", []entryFile{{"a.txt", "first"}, {"b.txt", "b"}, {"a.txt", "second!"}}, "a.txt", 7, true},
		{"tar with different bytes", "tar", []entryFile{{"a.txt", "first"}, {"b.txt", "b"}, {"a.txt", "second!"}}, "a.txt", 7, false},
		{"tar three times, the last as the first", "tar", []entryFile{{"a.txt", "first"}, {"a.txt", "second!"}, {"a.txt", "first"}}, "a.txt", 5, false},
		{"tar with the same bytes", "tar", []entryFile{{"a.txt", "same"}, {"b.txt", "b"}, {"./a.txt", "same"}}, "a.txt", 4, true},
		{"zip names equal without the root folder", "zip", []entryFile{{"upload", "short"}, {"upload/upload", "longer."}}, "upload", 7, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			storage := NewMemoryStorage()
			cfg := storeArchive(t, storage, tc.format, archiveOf(t, tc.format, tc.files...))
			if err := NewExtractionWorker(storage, cfg).Run(context.Background()); err != nil {
				t.Fatal(err)
			}
			got := manifestByPath(t, storage)
			fe := got[tc.path]
			if tc.size > 0 && fe.Size != tc.size {
				t.Errorf("size = %d, want %d, the size of the stored entry", fe.Size, tc.size)
			}
			if !tc.hashed {
				assertNotHashed(t, fe)
			} else {
				assertHashed(t, storage, fe)
			}
			if b, ok := got["b.txt"]; ok {
				assertHashed(t, storage, b)
			}
		})
	}
}

// lostReplyStorage commits an upload of name and then reports failure, from
// the given upload of that name on.
type lostReplyStorage struct {
	*MemoryStorage
	name     string
	from     int
	uploads  int
	manifest int
}

func (s *lostReplyStorage) PutObject(ctx context.Context, key string, body io.Reader, size int64, contentType string, opts *PutOptions) error {
	if err := s.MemoryStorage.PutObject(ctx, key, body, size, contentType, opts); err != nil {
		return err
	}
	if strings.HasSuffix(key, "/_manifest.jsonl") {
		s.manifest++
	}
	if strings.HasSuffix(key, "/files/"+s.name) {
		if s.uploads++; s.uploads >= s.from {
			return errInjected
		}
	}
	return nil
}

func TestFailedUploadOverAStoredEntryLeavesNoHash(t *testing.T) {
	storage := &lostReplyStorage{MemoryStorage: NewMemoryStorage(), name: "a.txt", from: 2}
	cfg := storeArchive(t, storage, "tar", archiveOf(t, "tar",
		entryFile{"a.txt", "first"}, entryFile{"b.txt", "b"}, entryFile{"a.txt", "second!"}))
	if err := withoutStop(NewExtractionWorker(storage, cfg)).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	got := manifestByPath(t, storage.MemoryStorage)
	assertNotHashed(t, got["a.txt"])
	assertHashed(t, storage.MemoryStorage, got["b.txt"])
	if storage.manifest != 1 {
		t.Errorf("the manifest was stored %d times, want once, with the hash already gone", storage.manifest)
	}
}

func TestFailedUploadAloneIsNotListed(t *testing.T) {
	storage := &lostReplyStorage{MemoryStorage: NewMemoryStorage(), name: "a.txt", from: 1}
	cfg := storeArchive(t, storage, "tar", archiveOf(t, "tar", entryFile{"a.txt", "a"}, entryFile{"b.txt", "b"}))
	if err := NewExtractionWorker(storage, cfg).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := manifestByPath(t, storage.MemoryStorage); len(got) != 1 || got["b.txt"].Path == "" {
		t.Errorf("manifest = %v, want only b.txt", got)
	}
}

// Uploads run side by side: a failure recorded first may be the upload whose
// bytes the store wrote last.
func TestEntryStoredAfterAFailureHasNoHash(t *testing.T) {
	storage := NewMemoryStorage()
	mw := NewManifestWriter(storage, "assets/A")
	stored := FileEntry{Path: "a.txt", Size: 1}
	stored.setSHA256(sha256Hex([]byte("a")))
	chunks := 0
	mw.AddFailed(context.Background(), "a.txt", &chunks)
	if err := mw.Add(context.Background(), stored, &chunks); err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(mw.FlushChunk(context.Background(), &chunks), mw.Finalize(context.Background(), chunks)); err != nil {
		t.Fatal(err)
	}
	got := manifestByPath(t, storage)["a.txt"]
	assertNotHashed(t, got)
	if got.Size != stored.Size {
		t.Errorf("size = %d, want %d", got.Size, stored.Size)
	}
}

// halfReadStorage accepts an upload without reading all of it.
type halfReadStorage struct{ *MemoryStorage }

func (s halfReadStorage) PutObject(ctx context.Context, key string, body io.Reader, size int64, contentType string, opts *PutOptions) error {
	if strings.Contains(key, "/files/") {
		body = io.LimitReader(body, size/2)
	}
	return s.MemoryStorage.PutObject(ctx, key, body, size, contentType, opts)
}

func TestUploadThatWasNotReadToItsEndHasNoHash(t *testing.T) {
	mem := NewMemoryStorage()
	cfg := storeArchive(t, mem, "tar", archiveOf(t, "tar", entryFile{"a.png", "0123456789"}))
	if err := NewExtractionWorker(halfReadStorage{mem}, cfg).Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	assertNotHashed(t, manifestByPath(t, mem)["a.png"])
}

func TestFailuresDoNotGrowTheManifestWithoutBound(t *testing.T) {
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	puts := 0
	storage.onAccess = func(key string) error {
		if isManifestChunk(key) {
			puts++
			return errInjected
		}
		return nil
	}
	mw := NewManifestWriter(storage, "assets/A")
	chunks := 0
	mw.AddFailed(context.Background(), strings.Repeat("x", maxKeyBytes+1), &chunks)
	if len(mw.chunk) != 0 {
		t.Error("a path too long to be a key was recorded")
	}
	for range 3*manifestChunkSize + 10 {
		mw.AddFailed(context.Background(), "a.txt", &chunks)
	}
	if puts != 3 {
		t.Errorf("%d chunk uploads for 3010 failures in an outage, want 3", puts)
	}
}

func TestChunksOfAnOlderRunFinalizeUnchanged(t *testing.T) {
	storage := NewMemoryStorage()
	lines := []string{
		`{"path":"a.txt","size":1,"contentType":"text/plain; charset=utf-8","hash":"md5:0cc175b9c0f1b6a831c399e269772661"}`,
		`{"path":"b.json","size":2048,"contentType":"application/json","contentEncoding":"gzip","hash":"md5:92eb5ffee6ae2fec3ad71c777531578f"}`,
	}
	chunk := strings.Join([]string{lines[0], lines[1], lines[0]}, "\n") + "\n"
	if err := storage.PutObject(context.Background(), "assets/A/_archive/_manifest_chunks/000000.jsonl", strings.NewReader(chunk), -1, "", nil); err != nil {
		t.Fatal(err)
	}
	if err := NewManifestWriter(storage, "assets/A").Finalize(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	data, _ := storage.GetData("assets/A/_archive/_manifest.jsonl")
	if got := strings.Split(strings.TrimSpace(string(data)), "\n"); !slices.Equal(got, lines) {
		t.Errorf("manifest = %q, want %q", got, lines)
	}
}
