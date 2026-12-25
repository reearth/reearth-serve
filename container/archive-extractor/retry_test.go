package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"path"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeClock stands in for a worker's clock and retry delay. A delay is
// recorded instead of waited for.
type fakeClock struct {
	mu     sync.Mutex
	t      time.Time
	delays []time.Duration
}

func (c *fakeClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

func (c *fakeClock) sleep(ctx context.Context, d time.Duration) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.delays = append(c.delays, d)
	return ctx.Err()
}

func (c *fakeClock) use(w *ExtractionWorker) *ExtractionWorker {
	w.now, w.sleep = c.now, c.sleep
	return w
}

// withoutStop makes a run record every refused upload as failed.
func withoutStop(w *ExtractionWorker) *ExtractionWorker {
	w.refusedLimit = 0
	return w
}

// hookStorage lets a test act on entry uploads and archive reads, and keeps
// every checkpoint written while entries are being extracted.
type hookStorage struct {
	*MemoryStorage
	onPut   func(ctx context.Context, name string) error
	onRange func(offset int64, body io.ReadCloser) io.ReadCloser
	onGet   func(key string, body io.ReadCloser) io.ReadCloser
	// onAccess runs before every operation, and its error fails the operation.
	onAccess func(key string) error

	mu          sync.Mutex
	checkpoints []JobCheckpoint
}

func (s *hookStorage) access(key string) error {
	if s.onAccess == nil {
		return nil
	}
	return s.onAccess(key)
}

func (s *hookStorage) HeadObject(ctx context.Context, key string) (int64, error) {
	if err := s.access(key); err != nil {
		return 0, err
	}
	return s.MemoryStorage.HeadObject(ctx, key)
}

func (s *hookStorage) DeleteObject(ctx context.Context, key string) error {
	if err := s.access(key); err != nil {
		return err
	}
	return s.MemoryStorage.DeleteObject(ctx, key)
}

func (s *hookStorage) GetObject(ctx context.Context, key string) (io.ReadCloser, error) {
	if err := s.access(key); err != nil {
		return nil, err
	}
	body, err := s.MemoryStorage.GetObject(ctx, key)
	if err == nil && s.onGet != nil {
		body = s.onGet(key, body)
	}
	return body, err
}

func (s *hookStorage) GetObjectRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error) {
	if err := s.access(key); err != nil {
		return nil, err
	}
	body, err := s.MemoryStorage.GetObjectRange(ctx, key, offset, length)
	if err == nil && s.onRange != nil {
		body = s.onRange(offset, body)
	}
	return body, err
}

func (s *hookStorage) PutObject(ctx context.Context, key string, body io.Reader, size int64, contentType string, opts *PutOptions) error {
	if err := s.access(key); err != nil {
		return err
	}
	if _, name, ok := strings.Cut(key, "/files/"); ok && s.onPut != nil {
		if err := s.onPut(ctx, name); err != nil {
			return err
		}
	}
	if strings.HasSuffix(key, "/_checkpoint.json") {
		data, err := io.ReadAll(body)
		if err != nil {
			return err
		}
		var cp JobCheckpoint
		if err := json.Unmarshal(data, &cp); err != nil {
			return err
		}
		if cp.Phase == "extracting" {
			s.mu.Lock()
			s.checkpoints = append(s.checkpoints, cp)
			s.mu.Unlock()
		}
		body = bytes.NewReader(data)
	}
	return s.MemoryStorage.PutObject(ctx, key, body, size, contentType, opts)
}

func (s *statusServer) last() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.bodies[len(s.bodies)-1]
}

func entryNames(n int) []string {
	names := make([]string, n)
	for i := range names {
		names[i] = fmt.Sprintf("%05d.bin", i)
	}
	return names
}

// buildArchive writes one entry per name, in order, with the name as content.
func buildArchive(t *testing.T, format string, names []string) []byte {
	t.Helper()
	var buf bytes.Buffer
	var write func(name string) error
	var closer io.Closer
	switch format {
	case "zip":
		zw := zip.NewWriter(&buf)
		closer = zw
		write = func(name string) error {
			w, err := zw.Create(name)
			if err != nil {
				return err
			}
			_, err = io.WriteString(w, name)
			return err
		}
	case "tar":
		tw := tar.NewWriter(&buf)
		closer = tw
		write = func(name string) error {
			if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0644, Size: int64(len(name))}); err != nil {
				return err
			}
			_, err := io.WriteString(tw, name)
			return err
		}
	}
	for _, name := range names {
		if err := write(name); err != nil {
			t.Fatal(err)
		}
	}
	if err := closer.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// buildUnsupportedZip writes n entries with a compression method that
// archive/zip has no decompressor for, and then the given files without one.
func buildUnsupportedZip(t *testing.T, n int, readable ...string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, name := range entryNames(n) {
		w, err := zw.CreateRaw(&zip.FileHeader{Name: name, Method: 99, CompressedSize64: 1, UncompressedSize64: 1})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte{0}); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range readable {
		w, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(name)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func storeArchive(t *testing.T, storage ObjectStorage, format string, data []byte) ExtractionConfig {
	t.Helper()
	cfg := ExtractionConfig{AssetID: "A", ArchiveFilename: "upload." + format, ArchiveFormat: format}
	cfg.ArchiveKey = cfg.keyRoot() + "/" + cfg.ArchiveFilename
	if err := storage.PutObject(context.Background(), cfg.ArchiveKey, bytes.NewReader(data), int64(len(data)), "", nil); err != nil {
		t.Fatal(err)
	}
	return cfg
}

func captureLog(t *testing.T) *logBuffer {
	t.Helper()
	saved := log.Writer()
	buf := &logBuffer{}
	log.SetOutput(buf)
	t.Cleanup(func() { log.SetOutput(saved) })
	return buf
}

func TestRunStopsAtTheRetryLimit(t *testing.T) {
	const entries, wantRetries = 6000, 10_000
	logs := captureLog(t)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()

	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildUnsupportedZip(t, entries))
	cfg.WorkerAPIURL = ts.URL
	clock := &fakeClock{}
	err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background())
	if err == nil || !strings.Contains(err.Error(), "retry limit reached: 10000 retries used") {
		t.Fatalf("Run error = %v, want the retry limit", err)
	}
	if got := len(clock.delays); got != wantRetries {
		t.Errorf("retry delays = %d, want %d", got, wantRetries)
	}
	if got := strings.Count(logs.String(), "retry limit"); got != 1 {
		t.Errorf("retry limit logged %d times, want 1", got)
	}
	const atTheStop = 1
	if got := len(storage.checkpoints); got != atTheStop {
		t.Errorf("%d checkpoints although no time passed, want only the one at the stop", got)
	}

	want := fmt.Sprintf("the first of %d: ", entries)
	if err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background()); !errors.Is(err, errNothingStored) || !strings.Contains(err.Error(), want) {
		t.Fatalf("resumed Run error = %v, want that nothing was stored and %q", err, want)
	}
}

// One entry at a time, so the checkpoint's error count takes every value. With
// parallel entries it can jump over each multiple of CheckpointEvery.
func TestFailuresAreNotCheckpointedByCount(t *testing.T) {
	const every, entries = 10, 25
	for _, format := range []string{"zip", "tar"} {
		t.Run(format, func(t *testing.T) {
			captureLog(t)
			srv := &statusServer{}
			ts := httptest.NewServer(srv)
			defer ts.Close()
			storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
			cfg := storeArchive(t, storage, format, buildArchive(t, format, entryNames(entries)))
			cfg.WorkerAPIURL = ts.URL
			cfg.MaxConcurrency = 1
			cfg.CheckpointEvery = every
			storage.onPut = func(context.Context, string) error { return errInjected }

			clock := &fakeClock{}
			want := fmt.Sprintf("the first of %d: ", entries)
			if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background()); !errors.Is(err, errNothingStored) || !strings.Contains(err.Error(), want) {
				t.Fatalf("Run error = %v, want that nothing was stored and %q", err, want)
			}
			if got := len(storage.checkpoints); got != 0 {
				t.Errorf("%d checkpoints although no time passed and nothing was stored, want none", got)
			}
		})
	}
}

func TestEntryDeniedARetryIsExtractedByTheNextRun(t *testing.T) {
	names := entryNames(4)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", names))
	cfg.WorkerAPIURL = ts.URL
	cfg.MaxConcurrency = 1
	clock := &fakeClock{}
	var attempted []string
	storage.onPut = func(_ context.Context, name string) error {
		attempted = append(attempted, name)
		return errInjected
	}
	w := clock.use(withoutStop(NewExtractionWorker(storage, cfg)))
	w.retryLimit = extractEntryAttempts - 1
	if err := w.Run(context.Background()); !errors.Is(err, errRetryLimitReached) {
		t.Fatalf("first Run error = %v, want the retry limit", err)
	}
	if want := []string{names[0], names[0], names[0], names[1]}; !slices.Equal(attempted, want) {
		t.Errorf("first run attempted %v, want %v", attempted, want)
	}

	storage.onPut = nil
	if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background()); err != nil {
		t.Fatalf("resumed Run: %v", err)
	}
	want := fmt.Sprintf("1 of %d entries failed to extract; first: %s", len(names), names[0])
	if msg, _ := srv.last()["error"].(string); !strings.HasPrefix(msg, want) {
		t.Errorf("completion error = %q, want prefix %q", msg, want)
	}
	if got := len(readManifest(t, storage.MemoryStorage, "A")); got != len(names)-1 {
		t.Errorf("manifest has %d entries, want %d", got, len(names)-1)
	}
}

func TestEntryThatSucceedsGivesItsRetriesBack(t *testing.T) {
	const entries, every, retryLimit = 20_000, 16, 1000
	captureLog(t)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", entryNames(entries)))
	cfg.WorkerAPIURL = ts.URL
	clock := &fakeClock{}
	var mu sync.Mutex
	seen := make(map[string]bool, entries)
	storage.onPut = func(_ context.Context, name string) error {
		mu.Lock()
		defer mu.Unlock()
		if seen[name] {
			return nil
		}
		seen[name] = true
		if len(seen)%every == 0 {
			return errors.New("injected dropped connection")
		}
		return nil
	}

	w := clock.use(NewExtractionWorker(storage, cfg))
	w.retryLimit = retryLimit
	if err := w.Run(context.Background()); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if got := len(clock.delays); got != entries/every {
		t.Errorf("retried %d times, want %d", got, entries/every)
	}
	if msg, ok := srv.last()["error"]; ok {
		t.Errorf("completion error = %v, want none", msg)
	}
	if got := len(readManifest(t, storage.MemoryStorage, "A")); got != entries {
		t.Errorf("manifest has %d entries, want %d", got, entries)
	}
}

func TestRetryDelayStopsWhenContextEnds(t *testing.T) {
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildUnsupportedZip(t, 1))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w := NewExtractionWorker(storage, cfg)
	delay := w.sleep
	w.sleep = func(ctx context.Context, d time.Duration) error {
		cancel()
		return delay(ctx, d)
	}

	start := time.Now()
	err := w.Run(ctx)
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Errorf("Run took %s after its context ended", elapsed)
	}
	if !errors.Is(err, context.Canceled) {
		t.Errorf("Run error = %v, want context.Canceled", err)
	}
}

func TestRunStoppedDuringFailuresResumesAfterThem(t *testing.T) {
	const entries, stored, stopAt = 60, 5, 45
	names := entryNames(entries)
	for i := 10; i < entries; i += 10 {
		names[i] = "../" + names[i]
	}

	for _, format := range []string{"zip", "tar"} {
		t.Run(format, func(t *testing.T) {
			srv := &statusServer{}
			ts := httptest.NewServer(srv)
			defer ts.Close()
			storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
			cfg := storeArchive(t, storage, format, buildArchive(t, format, names))
			cfg.WorkerAPIURL = ts.URL
			cfg.MaxConcurrency = 1

			ctx, stop := context.WithCancel(context.Background())
			defer stop()
			clock := &fakeClock{}
			var attempted []int
			storage.onPut = func(ctx context.Context, name string) error {
				clock.advance(20 * time.Second)
				i := slices.Index(names, name)
				attempted = append(attempted, i)
				if i < stored {
					return nil
				}
				if i == stopAt {
					stop()
				}
				if err := ctx.Err(); err != nil {
					return err
				}
				return errors.New("injected upload failure")
			}

			if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(ctx); !errors.Is(err, context.Canceled) {
				t.Fatalf("first Run error = %v, want context.Canceled", err)
			}
			if len(storage.checkpoints) == 0 {
				t.Fatal("no checkpoint written while entries failed")
			}
			saved := storage.checkpoints[len(storage.checkpoints)-1]
			if saved.LastProcessedIndex < stopAt-10 {
				t.Errorf("LastProcessedIndex = %d after %d settled entries", saved.LastProcessedIndex, stopAt)
			}

			attempted = nil
			if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background()); err != nil {
				t.Fatalf("resumed Run: %v", err)
			}
			if first := attempted[0]; first <= saved.LastProcessedIndex {
				t.Errorf("resumed run repeated entry %d, checkpoint was at %d", first, saved.LastProcessedIndex)
			}

			last := srv.last()
			want := fmt.Sprintf("%d of %d entries failed", entries-stored, entries)
			if msg, _ := last["error"].(string); !strings.HasPrefix(msg, want) {
				t.Errorf("completion error = %q, want prefix %q", msg, want)
			}
			for _, body := range srv.bodies {
				if n, _ := body["fileCount"].(float64); n > stored {
					t.Errorf("status reported %v files, only %d were stored", n, stored)
				}
			}
			if got := len(readManifest(t, storage.MemoryStorage, "A")); got != stored {
				t.Errorf("manifest has %d entries, want %d", got, stored)
			}
		})
	}
}

// Entries settle out of order in the parallel path, so a checkpoint can hold
// errors of entries that the resumed run extracts again.
func TestResumeCountsAnErrorAboveTheResumeIndexOnce(t *testing.T) {
	const entries = 40
	names := entryNames(entries)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", names))
	cfg.WorkerAPIURL = ts.URL
	cfg.MaxConcurrency = 2

	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	clock := &fakeClock{}
	storage.onPut = func(ctx context.Context, name string) error {
		clock.advance(20 * time.Second)
		switch name {
		case names[0]:
			<-ctx.Done()
			return ctx.Err()
		case names[entries-10]:
			stop()
		}
		return errors.New("injected upload failure")
	}
	if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("first Run error = %v, want context.Canceled", err)
	}
	if len(storage.checkpoints) == 0 {
		t.Fatal("no checkpoint written while entries failed")
	}
	saved := storage.checkpoints[len(storage.checkpoints)-1]
	if saved.LastProcessedIndex != -1 || len(saved.Errors) == 0 {
		t.Fatalf("checkpoint at %d with %d errors, want -1 with some", saved.LastProcessedIndex, len(saved.Errors))
	}

	storage.onPut = func(context.Context, string) error { return errors.New("injected upload failure") }
	want := fmt.Sprintf("the first of %d: ", entries)
	if err := clock.use(withoutStop(NewExtractionWorker(storage, cfg))).Run(context.Background()); !errors.Is(err, errNothingStored) || !strings.Contains(err.Error(), want) {
		t.Fatalf("resumed Run error = %v, want that nothing was stored and %q", err, want)
	}
}

func TestDeletedAssetStopsARunOfFailures(t *testing.T) {
	const entries = 200
	names := entryNames(entries)
	skipped := make([]string, entries)
	for i, name := range names {
		skipped[i] = "../" + name
	}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if path.Base(r.URL.Path) == "exists" {
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	for _, format := range []string{"zip", "tar"} {
		t.Run(format+"/failed", func(t *testing.T) {
			storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
			cfg := storeArchive(t, storage, format, buildArchive(t, format, names))
			cfg.WorkerAPIURL = ts.URL
			cfg.MaxConcurrency = 1
			clock := &fakeClock{}
			attempted := map[string]bool{}
			storage.onPut = func(_ context.Context, name string) error {
				clock.advance(20 * time.Second)
				attempted[name] = true
				return errors.New("injected upload failure")
			}
			err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background())
			if err == nil {
				t.Error("Run succeeded although the asset was deleted")
			}
			if len(attempted) > 10 {
				t.Errorf("run attempted %d of %d entries after the asset was deleted", len(attempted), entries)
			}
		})
		t.Run(format+"/skipped", func(t *testing.T) {
			storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
			cfg := storeArchive(t, storage, format, buildArchive(t, format, skipped))
			cfg.WorkerAPIURL = ts.URL
			clock := &fakeClock{}
			w := clock.use(NewExtractionWorker(storage, cfg))
			w.now = func() time.Time {
				clock.advance(20 * time.Second)
				return clock.now()
			}
			if err := w.Run(context.Background()); !errors.Is(err, errAssetExpired) {
				t.Errorf("Run error = %v, want errAssetExpired", err)
			}
		})
	}
}

type droppedBody struct {
	io.Reader
	io.Closer
}

// dropConnection fails like a dropped connection after the given bytes.
func dropConnection(body io.ReadCloser, after int64) io.ReadCloser {
	return droppedBody{io.MultiReader(io.LimitReader(body, after), errReader{}), body}
}

type errReader struct{}

func (errReader) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

// A tar run reads one connection from start to end. When that connection
// drops, the entry being read is not at fault and the next run must store it.
func TestDroppedTarConnectionLeavesTheEntryForTheNextRun(t *testing.T) {
	names := entryNames(20)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "tar", buildArchive(t, "tar", names))
	cfg.WorkerAPIURL = ts.URL
	clock := &fakeClock{}
	storage.onPut = func(context.Context, string) error {
		clock.advance(statusUpdateInterval)
		return nil
	}
	const headerAndPadding = 1024
	reads := 0
	storage.onGet = func(key string, body io.ReadCloser) io.ReadCloser {
		if key != cfg.ArchiveKey {
			return body
		}
		if reads++; reads == 2 {
			return dropConnection(body, 10*headerAndPadding+512+3)
		}
		return body
	}

	if err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background()); err == nil {
		t.Fatal("Run succeeded although the archive connection dropped")
	}
	if err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background()); err != nil {
		t.Fatalf("resumed Run: %v", err)
	}
	if msg, ok := srv.last()["error"]; ok {
		t.Errorf("completion error = %v, want none", msg)
	}
	if got := len(readManifest(t, storage.MemoryStorage, "A")); got != len(names) {
		t.Errorf("manifest has %d entries, want %d", got, len(names))
	}
}

func TestSlowArchiveWithDroppedConnectionsStoresEveryFile(t *testing.T) {
	const entries = 20_000
	captureLog(t)
	names := entryNames(entries)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", names))
	cfg.WorkerAPIURL = ts.URL
	clock := &fakeClock{}
	var mu sync.Mutex
	seen := map[int64]bool{}
	dropped := 0
	storage.onRange = func(offset int64, body io.ReadCloser) io.ReadCloser {
		clock.advance(time.Second)
		mu.Lock()
		defer mu.Unlock()
		if seen[offset] {
			return body
		}
		seen[offset] = true
		if len(seen)%3 != 0 {
			return body
		}
		dropped++
		return dropConnection(body, 1)
	}

	if err := clock.use(NewExtractionWorker(storage, cfg)).Run(context.Background()); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if dropped != entries/3 || len(clock.delays) != dropped {
		t.Errorf("dropped %d connections and retried %d times, want %d of each", dropped, len(clock.delays), entries/3)
	}
	if msg, ok := srv.last()["error"]; ok {
		t.Errorf("completion error = %v, want none", msg)
	}
	for _, name := range names {
		if data, _ := storage.GetData("assets/A/files/" + name); string(data) != name {
			t.Fatalf("stored %q = %q", name, data)
		}
	}
	if got := len(readManifest(t, storage.MemoryStorage, "A")); got != entries {
		t.Errorf("manifest has %d entries, want %d", got, entries)
	}
}
