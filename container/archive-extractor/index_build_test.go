package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime/debug"
	"slices"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

const (
	indexKey = "assets/a/_archive/container.v2"
	packKey  = "assets/a/_archive/pack.v1"
)

type tarFile struct {
	name string
	data []byte
}

func tarOf(t testing.TB, files ...tarFile) []byte {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, f := range files {
		if err := tw.WriteHeader(&tar.Header{Name: f.name, Mode: 0o644, Size: int64(len(f.data))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(f.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// indexWorker returns a worker with ArchiveIndex on whose archive is stored.
func indexWorker(t testing.TB, storage ObjectStorage, filename string, archive []byte) *ExtractionWorker {
	t.Helper()
	key := "assets/a/" + filename
	if err := storage.PutObject(context.Background(), key, bytes.NewReader(archive), int64(len(archive)), "", nil); err != nil {
		t.Fatal(err)
	}
	return NewExtractionWorker(storage, ExtractionConfig{
		AssetID: "a", ArchiveKey: key, ArchiveFilename: filename, ArchiveFormat: DetectArchiveFormat(filename), ArchiveIndex: true,
	})
}

func assertStored(t *testing.T, mem *MemoryStorage, key string, want bool) {
	t.Helper()
	if _, ok := mem.GetData(key); ok != want {
		t.Errorf("%s stored = %v, want %v", key, ok, want)
	}
}

// sparseHeader is an old GNU sparse header for a file of size bytes that holds
// one byte of data, at its start.
func sparseHeader(name string, size int64) []byte {
	h := make([]byte, 512)
	copy(h, name)
	copy(h[100:], "0000644\x000000000\x000000000\x00")
	copy(h[124:], "00000000001\x0000000000000\x00")
	h[156] = tar.TypeGNUSparse
	copy(h[257:], "ustar  \x00")
	copy(h[386:], "00000000000\x0000000000001\x00")
	h[483] = 0x80
	for i := range 8 {
		h[494-i] = byte(size >> (8 * i))
	}
	copy(h[148:], "        ")
	sum := 0
	for _, c := range h {
		sum += int(c)
	}
	copy(h[148:], fmt.Sprintf("%06o\x00 ", sum))
	return h
}

func sparseTar(size int64) []byte {
	return append(sparseHeader("sparse.bin", size), make([]byte, 512*3)...)
}

func TestIndexIsWrittenOnlyWhenTurnedOn(t *testing.T) {
	plain := buildArchive(t, "tar", entryNames(3))
	for filename, archive := range map[string][]byte{"a.tar": plain, "a.tar.gz": gzipMember(t, 6, plain), "a.zip": buildArchive(t, "zip", entryNames(3))} {
		for _, on := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s on=%v", filename, on), func(t *testing.T) {
				srv := &statusServer{}
				ts := httptest.NewServer(srv)
				defer ts.Close()
				storage := newTaggedStorage()
				w := indexWorker(t, storage, filename, archive)
				w.cfg.ArchiveIndex, w.cfg.WorkerAPIURL = on, ts.URL
				assertExtracted(t, w.Run(context.Background()), storage.mem, "a", 3)
				want := on && filename != "a.zip"
				assertStored(t, storage.mem, indexKey, want)
				assertStored(t, storage.mem, packKey, false)
				if got := len(containerReports(srv)) > 0; got != want {
					t.Errorf("container reported = %v, want %v", got, want)
				}
			})
		}
	}
}

func containerReports(s *statusServer) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []string
	for _, b := range s.bodies {
		if c, ok := b["container"]; ok {
			js, _ := json.Marshal(c)
			out = append(out, fmt.Sprint(b["status"], " ", string(js)))
		}
	}
	return out
}

func TestIndexIsReported(t *testing.T) {
	for _, tc := range []struct {
		filename string
		archive  []byte
		want     string
	}{
		{"site.tar.gz", gzipMember(t, 6, tarOf(t, tarFile{"site/a.txt", []byte("a")}, tarFile{"site/b.txt", nil}, tarFile{"site/a.txt", []byte("b")})),
			`{"entryCount":2,"format":"tar.gz","index":"assets/a/_archive/container.v2","rootPrefix":"site/"}`},
		{"a.tar", tarOf(t, tarFile{"a.txt", nil}),
			`{"entryCount":1,"format":"tar","index":"assets/a/_archive/container.v2","rootPrefix":""}`},
		{"a.tar", sparseTar(100),
			`{"entryCount":1,"format":"pack","index":"assets/a/_archive/container.v2","pack":"assets/a/_archive/pack.v1","rootPrefix":""}`},
	} {
		srv := &statusServer{}
		ts := httptest.NewServer(srv)
		w := indexWorker(t, newTaggedStorage(), tc.filename, tc.archive)
		w.cfg.WorkerAPIURL = ts.URL
		if err := w.Run(context.Background()); err != nil {
			t.Fatal(err)
		}
		ts.Close()
		// The first report comes before the index, and every later one carries it.
		if got := containerReports(srv); len(got) != len(srv.statuses())-1 || got[0] != "running "+tc.want || got[len(got)-1] != "completed "+tc.want {
			t.Errorf("%s: reports = %q, want %q", tc.filename, got, tc.want)
		}
		if got := srv.statuses(); got[1] != "running" || got[len(got)-1] != "completed" {
			t.Errorf("%s: statuses = %v", tc.filename, got)
		}
	}
}

func TestAFailedIndexDoesNotFailTheJob(t *testing.T) {
	plain := tarOf(t, tarFile{"a.txt", []byte("a")}, tarFile{"b.txt", []byte("b")})
	failFor := func(suffix string) func(string) error {
		return func(key string) error {
			if strings.HasSuffix(key, suffix) {
				return errors.New("storage is down")
			}
			return nil
		}
	}
	for name, tc := range map[string]struct {
		archive  []byte
		onAccess func(string) error
		noTag    bool
		files    int
	}{
		"index upload fails":            {archive: plain, onAccess: failFor("/container.v2"), files: 2},
		"index upload fails for a pack": {archive: sparseTar(100), onAccess: failFor("/container.v2"), files: 1},
		"pack upload fails":             {archive: sparseTar(100), onAccess: failFor("/pack.v1"), files: 1},
		"build panics": {archive: plain, files: 2, onAccess: func(key string) error {
			if strings.HasSuffix(key, "/a.tar") && bytes.Contains(debug.Stack(), []byte("buildContainerIndex")) {
				panic("broken")
			}
			return nil
		}},
		"no etag": {archive: plain, noTag: true, files: 2},
	} {
		t.Run(name, func(t *testing.T) {
			mem := NewMemoryStorage()
			hooked := &hookStorage{MemoryStorage: mem}
			var storage ObjectStorage = taggedStorage{hooked, mem}
			if tc.noTag {
				storage = hooked
			}
			w := indexWorker(t, storage, "a.tar", tc.archive)
			hooked.onAccess = tc.onAccess
			assertExtracted(t, w.Run(context.Background()), mem, "a", tc.files)
			assertStored(t, mem, indexKey, false)
			if name != "index upload fails for a pack" { // the hook refuses the index's key only
				assertStored(t, mem, packKey, false)
			}
		})
	}
}

func TestNoIndexWhenTheArchiveChanges(t *testing.T) {
	storage := newTaggedStorage()
	hooked := &hookStorage{MemoryStorage: storage.mem}
	storage.ObjectStorage = hooked
	w := indexWorker(t, storage, "a.tar", sparseTar(100))
	reads := 0
	hooked.onAccess = func(key string) error {
		// The second read of the archive is the one that fills the pack.
		if key == w.cfg.ArchiveKey {
			if reads++; reads == 3 {
				return storage.mem.PutObject(context.Background(), key, bytes.NewReader(sparseTar(101)), -1, "", nil)
			}
		}
		return nil
	}
	_, err := w.buildContainerIndex(context.Background(), defaultIndexCaps)
	if !errors.Is(err, errSourceChanged) {
		t.Fatalf("err = %v after %d reads, want errSourceChanged", err, reads)
	}
	assertStored(t, storage.mem, indexKey, false)
	assertStored(t, storage.mem, packKey, false)
}

func TestARecordedIndexIsNotBuiltAgain(t *testing.T) {
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := newTaggedStorage()
	hooked := &hookStorage{MemoryStorage: storage.mem}
	storage.ObjectStorage = hooked
	w := indexWorker(t, storage, "a.tar", tarOf(t, tarFile{"a.txt", []byte("a")}))
	w.cfg.WorkerAPIURL = ts.URL
	indexWrites := 0
	hooked.onAccess = func(key string) error {
		if key == indexKey {
			indexWrites++
		}
		if strings.HasSuffix(key, "/_entry_list.jsonl") && len(srv.statuses()) < 4 {
			return errors.New("storage is down")
		}
		return nil
	}
	if err := w.Run(context.Background()); err == nil {
		t.Fatal("the first run was meant to stop after the index")
	}
	assertExtracted(t, w.Run(context.Background()), storage.mem, "a", 1)
	if indexWrites != 1 {
		t.Errorf("index written %d times, want once", indexWrites)
	}
	got := containerReports(srv)
	for i, report := range got {
		_, got[i], _ = strings.Cut(report, " ")
	}
	if len(got) < 2 || len(slices.Compact(got)) != 1 {
		t.Errorf("reports = %q, want the same one from both runs", got)
	}
}

func TestABuildThatStopsEveryRunIsGivenUp(t *testing.T) {
	storage := newTaggedStorage()
	hooked := &hookStorage{MemoryStorage: storage.mem}
	builds := &countingWrites{ObjectStorage: hooked, key: indexKey}
	storage.ObjectStorage = builds
	w := indexWorker(t, storage, "a.tar", tarOf(t, tarFile{"a.txt", []byte("a")}))
	run := func() error {
		ctx, stop := context.WithCancel(context.Background())
		defer stop()
		before := builds.objects
		hooked.onAccess = func(key string) error {
			if builds.objects > before {
				stop()
			}
			return ctx.Err()
		}
		return w.Run(ctx)
	}
	for i := range maxIndexAttempts {
		if err := run(); err == nil {
			t.Fatalf("run %d was meant to stop during the build", i)
		}
	}
	assertExtracted(t, run(), storage.mem, "a", 1)
	if builds.objects != maxIndexAttempts {
		t.Errorf("%d builds, want %d", builds.objects, maxIndexAttempts)
	}
}

func TestAStoppedBuildLeavesNoPack(t *testing.T) {
	storage := newTaggedStorage()
	hooked := &hookStorage{MemoryStorage: storage.mem}
	storage.ObjectStorage = hooked
	w := indexWorker(t, storage, "a.tar", sparseTar(100))
	for range maxIndexAttempts {
		ctx, stop := context.WithCancel(context.Background())
		hooked.onAccess = func(key string) error {
			if key == indexKey {
				stop()
			}
			return ctx.Err()
		}
		if err := w.Run(ctx); err == nil {
			t.Fatal("the run was meant to stop after the pack")
		}
		assertStored(t, storage.mem, packKey, true)
	}
	hooked.onAccess = nil
	assertExtracted(t, w.Run(context.Background()), storage.mem, "a", 1)
	assertStored(t, storage.mem, packKey, false)
}

func TestAReportedIndexIsKeptWhenALaterBuildFails(t *testing.T) {
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := newTaggedStorage()
	hooked := &hookStorage{MemoryStorage: storage.mem}
	storage.ObjectStorage = hooked
	w := indexWorker(t, storage, "a.tar", sparseTar(100))
	w.cfg.WorkerAPIURL = ts.URL
	assertExtracted(t, w.Run(context.Background()), storage.mem, "a", 1)
	if len(containerReports(srv)) == 0 {
		t.Fatal("the first job was meant to report its index")
	}
	for _, attempts := range []int{0, maxIndexAttempts} {
		builds := 0
		hooked.onAccess = func(key string) error {
			if key == w.cfg.ArchiveKey {
				builds++
				return errors.New("storage is down")
			}
			return nil
		}
		w.ensureContainerIndex(context.Background(), &JobCheckpoint{IndexAttempts: attempts})
		if (builds > 0) != (attempts == 0) {
			t.Fatalf("%d reads after %d attempts", builds, attempts)
		}
		assertStored(t, storage.mem, indexKey, true)
		assertStored(t, storage.mem, packKey, true)
	}
}

func TestAHugeHoleIsRefusedBeforeAnythingIsWritten(t *testing.T) {
	for _, filename := range []string{"a.tar", "a.tar.gz"} {
		archive := sparseTar(1 << 40)
		if filename == "a.tar.gz" {
			archive = gzipMember(t, 6, archive)
		}
		storage := newTaggedStorage()
		packed := &countingWrites{ObjectStorage: storage.mem, key: packKey}
		storage.ObjectStorage = packed
		w := indexWorker(t, storage, filename, archive)
		assertRefused(t, w.Run(context.Background()), storage.mem, "a", envMaxCompressionRatio)
		assertStored(t, storage.mem, indexKey, false)
		assertStored(t, storage.mem, packKey, false)
		if packed.bytes > int64(len(gzipMemberHeader)) {
			t.Errorf("%s: %d bytes of pack were written", filename, packed.bytes)
		}
	}
}

// countingWrites counts what is sent to key.
type countingWrites struct {
	ObjectStorage
	key     string
	objects int
	bytes   int64
}

func (c *countingWrites) PutObject(ctx context.Context, key string, body io.Reader, size int64, contentType string, opts *PutOptions) error {
	if key == c.key {
		c.objects++
		counted := &offsetReader{r: body}
		defer func() { c.bytes += counted.n }()
		body = counted
	}
	return c.ObjectStorage.PutObject(ctx, key, body, size, contentType, opts)
}

func TestIndexStepKeepsTheExtractionLimits(t *testing.T) {
	for _, tc := range []struct {
		name     string
		filename string
		archive  []byte
		limits   ExtractionLimits
		envVar   string
	}{
		{"entries", "a.tar", tarOf(t, tarFile{"a", nil}, tarFile{"b", nil}, tarFile{"c", nil}), ExtractionLimits{MaxEntries: 2}, envMaxArchiveEntries},
		{"bytes", "a.tar", tarOf(t, tarFile{"a", make([]byte, 2000)}), ExtractionLimits{MaxTotalBytes: 1999}, envMaxExtractedBytes},
		// A tar of headers alone, so the entries add up to nothing.
		{"tar stream", "a.tar.gz", gzipMember(t, 9, append(make([]byte, 1<<20), 1)), ExtractionLimits{MaxEntries: 1, MaxTotalBytes: 1}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			storage := newTaggedStorage()
			w := indexWorker(t, storage, tc.filename, tc.archive)
			w.cfg.Limits = tc.limits.withDefaults()
			if _, err := w.buildContainerIndex(context.Background(), defaultIndexCaps); !errors.Is(err, errArchiveLimit) {
				t.Errorf("index build: err = %v, want errArchiveLimit", err)
			}
			assertStored(t, storage.mem, indexKey, false)
			if tc.envVar != "" {
				assertRefused(t, w.Run(context.Background()), storage.mem, "a", tc.envVar)
			}
		})
	}
}

// overlongFormat delivers more data than an entry declares.
type overlongFormat struct{}

func (overlongFormat) ExtractAllSequential(_ context.Context, fn func(ArchiveEntry, io.Reader) error) error {
	return fn(ArchiveEntry{Path: "a.txt", Size: 10, CompressedSize: 1}, strings.NewReader("more than ten bytes"))
}

func TestAnEntryLongerThanDeclaredIsRefused(t *testing.T) {
	w := indexWorker(t, newTaggedStorage(), "a.tar", nil)
	b, err := w.newIndexBuild(context.Background(), formatPack, defaultIndexCaps, 100)
	if err != nil {
		t.Fatal(err)
	}
	var kept bytes.Buffer
	err = b.addEntries(overlongFormat{}, func(_ ArchiveEntry, copyData func(io.Writer) (int64, error)) (int64, error) {
		_, err := copyData(&kept)
		return 0, err
	})
	if err == nil || kept.Len() > 10 {
		t.Errorf("err = %v after %d bytes, want an error after at most 10", err, kept.Len())
	}
}

func TestANameThatIsNotUTF8GivesNoIndex(t *testing.T) {
	var archive bytes.Buffer
	tw := tar.NewWriter(&archive)
	if err := tw.WriteHeader(&tar.Header{Name: "a\xff.txt", Mode: 0o644, Format: tar.FormatGNU}); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	w := indexWorker(t, newTaggedStorage(), "a.tar", archive.Bytes())
	if _, err := w.buildContainerIndex(context.Background(), defaultIndexCaps); !errors.Is(err, errNotIndexable) {
		t.Errorf("got %v, want the archive refused", err)
	}
}

func TestALongETagGivesNoIndex(t *testing.T) {
	for length, want := range map[int]bool{maxIndexETag: true, maxIndexETag + 1: false} {
		x := containerIndex{etag: strings.Repeat("e", length), entries: &entryTable{}, segments: &segmentTable{}}
		var out bytes.Buffer
		if err := x.writeTo(&out); (err == nil) != want {
			t.Errorf("etag of %d bytes: err = %v, want written %v", length, err, want)
		}
	}
}

func TestAFinishedExtractionGetsNoIndex(t *testing.T) {
	for _, phase := range []string{"completing", "reporting"} {
		storage := newTaggedStorage()
		w := indexWorker(t, storage, "a.tar", tarOf(t, tarFile{"a.txt", nil}))
		w.ensureContainerIndex(context.Background(), &JobCheckpoint{Phase: phase})
		assertStored(t, storage.mem, indexKey, false)
	}
}

func TestIndexCaps(t *testing.T) {
	files := []tarFile{{"one.txt", make([]byte, 5<<20)}, {"two.txt", make([]byte, 5<<20)}}
	// Level 1 ends blocks often enough for a second segment.
	archive := gzipMember(t, gzip.BestSpeed, tarOf(t, files...))
	manyMembers := func(n int) []byte {
		plain := tarOf(t, tarFile{"a.txt", make([]byte, 4000)})
		var out []byte
		for i := range n {
			out = append(out, gzipMember(t, 1, plain[len(plain)*i/n:len(plain)*(i+1)/n])...)
		}
		return out
	}
	for _, tc := range []struct {
		name    string
		archive []byte
		change  func(*indexCaps)
		format  string // of the index still written, empty for none
	}{
		{"defaults", archive, func(*indexCaps) {}, "tar.gz"},
		{"names", archive, func(c *indexCaps) { c.nameBytes = 13 }, ""},
		{"names that fit", archive, func(c *indexCaps) { c.nameBytes = 14 }, "tar.gz"},
		{"windows", archive, func(c *indexCaps) { c.windowBytes = deflateWindow - 1 }, "pack"},
		{"pack", archive, func(c *indexCaps) { c.windowBytes, c.packBytes = 0, 1000 }, ""},
		{"decoded segment", archive, func(c *indexCaps) { c.segmentBytes = 4 << 20 }, "pack"},
		{"segment data", manyMembers(5), func(c *indexCaps) { c.segmentData = 10 }, ""},
		{"segments", manyMembers(5), func(c *indexCaps) { c.segments = 4 }, "pack"},
		{"segments that fit", manyMembers(5), func(c *indexCaps) { c.segments = 5 }, "tar.gz"},
		{"no segments at all", manyMembers(5), func(c *indexCaps) { c.segments = 0 }, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			storage := newTaggedStorage()
			caps := defaultIndexCaps
			tc.change(&caps)
			report, err := indexWorker(t, storage, "a.tar.gz", tc.archive).buildContainerIndex(context.Background(), caps)
			if tc.format == "" {
				if err == nil {
					t.Errorf("built %+v, want an error", report)
				}
				assertStored(t, storage.mem, indexKey, false)
				assertStored(t, storage.mem, packKey, false)
				return
			}
			if err != nil || report.Format != tc.format {
				t.Fatalf("report = %+v, err = %v, want format %s", report, err, tc.format)
			}
			assertStored(t, storage.mem, packKey, tc.format == "pack")
		})
	}
}

func TestPageNamesOver16MiBAreNotWritten(t *testing.T) {
	for long, want := range map[int]bool{16: true, 17: false} {
		files := make([]tarFile, long*indexPageEntries)
		for i := range files {
			files[i].name = fmt.Sprintf("%05d", i)
			if i%indexPageEntries == 0 {
				files[i].name += strings.Repeat("n", 1_000_000)
			}
		}
		storage := newTaggedStorage()
		_, err := indexWorker(t, storage, "a.tar", tarOf(t, files...)).buildContainerIndex(context.Background(), defaultIndexCaps)
		if (err == nil) != want || (err != nil && !errors.Is(err, errNotIndexable)) {
			t.Errorf("%d pages: err = %v, want written %v", long, err, want)
		}
		assertStored(t, storage.mem, indexKey, want)
	}
}

func TestAPageOver2MiBIsNotWritten(t *testing.T) {
	names := func(length int) []tarFile {
		files := make([]tarFile, 3)
		for i := range files {
			files[i].name = fmt.Sprintf("%d/%s", i, strings.Repeat("n", length))
		}
		return files
	}
	for length, want := range map[int]bool{maxIndexPageBytes / 4: true, maxIndexPageBytes/3 + 10: false} {
		// A PAX record holds at most 1 MiB, so both lengths can be read.
		storage := newTaggedStorage()
		_, err := indexWorker(t, storage, "a.tar", tarOf(t, names(length)...)).buildContainerIndex(context.Background(), defaultIndexCaps)
		if (err == nil) != want {
			t.Errorf("names of %d bytes: err = %v, want written %v", length, err, want)
		}
		assertStored(t, storage.mem, indexKey, want)
	}
}

// oneBlock is a deflate stream of n zero bytes in a single block with fixed
// codes. n is 1 more than a multiple of 258.
func oneBlock(n int) []byte {
	var out []byte
	var bits, count uint
	put := func(value, width uint) {
		bits |= value << count
		for count += width; count >= 8; count -= 8 {
			out = append(out, byte(bits))
			bits >>= 8
		}
	}
	put(1|1<<1, 3)
	put(0b00001100, 8) // literal 0, its code is 00110000 from the first bit on
	for range (n - 1) / maxMatch {
		put(0b10100011, 8) // length 258
		put(0, 5)          // distance 1
	}
	put(0, 7) // end of block
	put(0, 7)
	return out
}

func TestABlockOverTheSegmentLimitGetsAPack(t *testing.T) {
	if defaultIndexCaps.segmentBytes != 32<<20 {
		t.Errorf("a segment may decode to %d bytes, readers accept 32 MiB", defaultIndexCaps.segmentBytes)
	}
	const blocks = 1200
	const n = blocks*maxMatch + 1
	const size = (n + 511) / 512 * 512
	var header bytes.Buffer
	if err := tar.NewWriter(&header).WriteHeader(&tar.Header{Name: "zeros.bin", Mode: 0o644, Size: size}); err != nil {
		t.Fatal(err)
	}
	archive := bytes.Join([][]byte{
		gzipMember(t, 6, header.Bytes()),
		gzipAround(oneBlock(n), make([]byte, n)),
		gzipMember(t, 6, make([]byte, size-n+1024)),
	}, nil)
	for limit, want := range map[int64]string{n: "tar.gz", n - 1: "pack"} {
		caps := defaultIndexCaps
		caps.segmentBytes = limit
		storage := newTaggedStorage()
		report, err := indexWorker(t, storage, "a.tar.gz", archive).buildContainerIndex(context.Background(), caps)
		if err != nil || report.Format != want {
			t.Fatalf("a block of %d bytes with a limit of %d: %+v, %v, want format %s", n, limit, report, err, want)
		}
		index, _ := storage.mem.GetData(indexKey)
		data := archive
		if want == "pack" {
			data, _ = storage.mem.GetData(packKey)
		}
		if got := parseIndex(t, index).contents(t, data)["zeros.bin"]; !bytes.Equal(got, make([]byte, size)) {
			t.Errorf("limit %d: zeros.bin has %d bytes, want %d zeros", limit, len(got), size)
		}
	}
}

func TestSegmentsFillMoreThanOnePage(t *testing.T) {
	plain := tarOf(t, tarFile{"a.bin", incompressible(600 * 8 << 10)}, tarFile{"b.txt", []byte("b")})
	var archive []byte
	members := 0
	for part := range slices.Chunk(plain, 8<<10) {
		archive = append(archive, gzipMember(t, gzip.NoCompression, part)...)
		members++
	}
	run := runIndexed(t, "a.tar.gz", archive, ExtractionConfig{})
	if got := len(run.parsed.segments); got != members || got <= indexPageSegments {
		t.Errorf("%d segments, want one for each of %d members", got, members)
	}
	run.assertSameAsExtracted(t)
}

func TestPackSegmentsFollowLargeEntries(t *testing.T) {
	const mib = packSegmentBytes
	large := bytes.Repeat(incompressible(1000), 2*mib/1000+1)[:2*mib+7]
	archive := append(sparseHeader("0.bin", 100), make([]byte, 512)...)
	archive = append(archive, tarOf(t,
		tarFile{"1-below.bin", incompressible(mib - 1)},
		tarFile{"2-exact.bin", incompressible(mib)},
		tarFile{"3-small.bin", large[:5000]}, // what the next segment starts with
		tarFile{"4-large.bin", large},
		tarFile{"5-end.txt", []byte("end")},
	)...)
	run := runIndexed(t, "a.tar", archive, ExtractionConfig{})
	var got []int64
	for _, s := range run.parsed.segments {
		got = append(got, s.logicalLen)
	}
	if want := []int64{mib, 99, mib, 5000, mib, mib, 7, 3}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("segments decode to %v, want %v", got, want)
	}
	whole, err := decodeStandard(run.pack, 1<<30)
	if err != nil || !bytes.Equal(whole, run.parsed.logicalData(t, run.pack)) {
		t.Errorf("the pack as one gzip member gives %d bytes, %v", len(whole), err)
	}
	run.assertSameAsExtracted(t)

	// A large entry is sent as a member of its own, made of its segments.
	for _, s := range run.parsed.segments[4:5] {
		data := run.pack[s.data:]
		var member []byte
		member = append(member, data[:s.dataLen]...)
		for _, next := range run.parsed.segments[5:7] {
			member = append(member, run.pack[next.data:][:next.dataLen]...)
		}
		member = append(member, 3, 0)
		if got, err := decodeStandard(gzipAround(member, large), 1<<30); err != nil || !bytes.Equal(got, large) {
			t.Errorf("the large entry's segments give %d bytes, %v", len(got), err)
		}
	}
}

func TestSameArchiveGivesTheSameBytes(t *testing.T) {
	archive := append(sparseHeader("0.bin", 5000), make([]byte, 512)...)
	archive = append(archive, tarOf(t, tarFile{"a.txt", bytes.Repeat([]byte("some text "), 200_000)}, tarFile{"b.bin", incompressible(300_000)})...)
	readers := map[string]func(io.Reader) io.Reader{
		"whole":     func(r io.Reader) io.Reader { return r },
		"half":      iotest.HalfReader,
		"odd sizes": func(r io.Reader) io.Reader { return &oddReader{r: r} },
	}
	for filename, archive := range map[string][]byte{"a.tar": archive, "a.tar.gz": gzipMember(t, 1, archive[1024:])} {
		var firstIndex, firstPack []byte
		for name, wrap := range readers {
			storage := newTaggedStorage()
			storage.ObjectStorage = &hookStorage{MemoryStorage: storage.mem, onGet: func(key string, body io.ReadCloser) io.ReadCloser {
				return struct {
					io.Reader
					io.Closer
				}{wrap(body), body}
			}}
			if _, err := indexWorker(t, storage, filename, archive).buildContainerIndex(context.Background(), defaultIndexCaps); err != nil {
				t.Fatal(err)
			}
			index, _ := storage.mem.GetData(indexKey)
			pack, _ := storage.mem.GetData(packKey)
			if firstIndex == nil {
				firstIndex, firstPack = index, pack
			}
			if !bytes.Equal(index, firstIndex) || !bytes.Equal(pack, firstPack) {
				t.Errorf("%s, %s: the bytes differ", filename, name)
			}
		}
	}
}

type oddReader struct {
	r io.Reader
	n int
}

func (o *oddReader) Read(p []byte) (int, error) {
	o.n = (o.n*7 + 13) % 4099
	return o.r.Read(p[:min(len(p), o.n+1)])
}

func TestGzipDataAfterTheTarIsChecked(t *testing.T) {
	archive := gzipMember(t, 6, tarOf(t, tarFile{"a.txt", []byte("a")}))
	archive[len(archive)-8] ^= 1
	storage := newTaggedStorage()
	w := indexWorker(t, storage, "a.tar.gz", archive)
	if _, err := w.buildContainerIndex(context.Background(), defaultIndexCaps); !errors.Is(err, errGzipChecksum) {
		t.Errorf("err = %v, want errGzipChecksum", err)
	}
	assertStored(t, storage.mem, indexKey, false)
}

func TestALongIndexBuildKeepsTheJobFresh(t *testing.T) {
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	clock := &fakeClock{}
	storage := newTaggedStorage()
	storage.ObjectStorage = &hookStorage{MemoryStorage: storage.mem, onGet: func(_ string, body io.ReadCloser) io.ReadCloser {
		return struct {
			io.Reader
			io.Closer
		}{readerFunc(func(p []byte) (int, error) {
			clock.advance(30 * time.Second)
			return body.Read(p[:min(len(p), 512)])
		}), body}
	}}
	w := clock.use(indexWorker(t, storage, "a.tar", tarOf(t, tarFile{"a.bin", make([]byte, 8000)})))
	w.cfg.WorkerAPIURL = ts.URL
	_ = w.updateJobStatus(context.Background(), "running", 0, 0)
	if _, err := w.buildContainerIndex(context.Background(), defaultIndexCaps); err != nil {
		t.Fatal(err)
	}
	// 18 blocks take 9 minutes.
	if got := len(srv.statuses()) - 1; got < 3 || got > 5 {
		t.Errorf("%d status updates, want one every %s", got, statusUpdateInterval)
	}
}

func TestR2BodiesNameTheVersionTheyRead(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"0123-4"`)
		http.ServeContent(w, r, "", time.Time{}, strings.NewReader("0123456789"))
	}))
	defer srv.Close()
	client, err := NewR2Client(context.Background(), R2Config{Endpoint: srv.URL, AccessKeyID: "id", SecretAccessKey: "test", Bucket: "b", PathStyle: true})
	if err != nil {
		t.Fatal(err)
	}
	source := &pinnedArchive{ObjectStorage: client, key: "k"}
	whole, err := source.GetObject(context.Background(), "k")
	if err != nil {
		t.Fatal(err)
	}
	_ = whole.Close()
	at, err := source.NewReaderAt(context.Background(), "k")
	if err != nil {
		t.Fatal(err)
	}
	part := make([]byte, 3)
	if _, err := at.ReadAt(part, 4); err != nil || string(part) != "456" {
		t.Errorf("ReadAt gave %q, %v", part, err)
	}
	if info, err := source.info(); err != nil || info != (objectInfo{size: 10, etag: "0123-4"}) {
		t.Errorf("info = %+v, %v", info, err)
	}
}

func TestLoadConfigArchiveIndex(t *testing.T) {
	for value, want := range map[string]bool{"": false, "false": false, "true": true} {
		vars := extractorVars()
		vars["ARCHIVE_INDEX"] = value
		cfg, err := loadConfig(envFrom(vars))
		if err != nil || cfg.ArchiveIndex != want {
			t.Errorf("ARCHIVE_INDEX=%q: %v, %v, want %v", value, cfg != nil && cfg.ArchiveIndex, err, want)
		}
	}
	vars := extractorVars()
	vars["ARCHIVE_INDEX"] = "maybe"
	if _, err := loadConfig(envFrom(vars)); err == nil || !strings.Contains(err.Error(), "ARCHIVE_INDEX") {
		t.Errorf("err = %v, want one that names ARCHIVE_INDEX", err)
	}
}

// FuzzIndex checks that the index of any archive that can be extracted gives
// what extraction stored.
func FuzzIndex(f *testing.F) {
	plain := tarOf(f, tarFile{"a/b.txt", []byte("some data")}, tarFile{"a/../c", make([]byte, 600)}, tarFile{"a/b.txt", []byte("again")})
	f.Add(plain, uint8(0))
	f.Add(sparseTar(3000), uint8(0))
	f.Add(plain, uint8(1))
	f.Add(sparseTar(3000), uint8(1))
	f.Add(gzipMember(f, 6, plain), uint8(2))
	f.Add(append(gzipMember(f, 0, plain[:700]), gzipMember(f, 9, plain[700:])...), uint8(2))
	f.Fuzz(func(t *testing.T, archive []byte, kind uint8) {
		filename := "a.tar.gz"
		switch kind % 3 {
		case 0:
			filename = "a.tar"
		case 1:
			archive = gzipMember(t, gzip.BestSpeed, archive)
		}
		storage := newTaggedStorage()
		w := indexWorker(t, storage, filename, archive)
		w.cfg.Limits = ExtractionLimits{MaxEntries: 1000, MaxTotalBytes: 4 << 20, MaxRatio: 100}
		if err := w.Run(context.Background()); err != nil {
			return
		}
		index, ok := storage.mem.GetData(indexKey)
		if !ok {
			// Extraction stops at the end of the tar, before a broken end of
			// the gzip file that the index build refuses.
			if kind%3 == 2 {
				return
			}
			t.Fatal("the archive was extracted but has no index")
		}
		run := indexedRun{storage: storage.mem, archive: archive, index: index, parsed: parseIndex(t, index)}
		run.pack, _ = storage.mem.GetData(packKey)
		run.assertSameAsExtracted(t)
	})
}

func TestIndexCoversDuplicates(t *testing.T) {
	run := runIndexed(t, "a.tar", tarOf(t, tarFile{"a.txt", []byte("first")}, tarFile{"b.txt", nil}, tarFile{"./a.txt", []byte("last")}), ExtractionConfig{})
	if got := string(run.parsed.contents(t, run.archive)["a.txt"]); got != "last" {
		t.Errorf("a.txt = %q, want the last entry of that name", got)
	}
	if run.parsed.recordsSeen != 3 || len(run.parsed.entries) != 2 {
		t.Errorf("%d records seen, %d listed, want 3 and 2", run.parsed.recordsSeen, len(run.parsed.entries))
	}
	run.assertSameAsExtracted(t)
}
