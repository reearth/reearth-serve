package main

import (
	"archive/zip"
	"bytes"
	"context"
	"io"
	"math/rand/v2"
	"net/http/httptest"
	"testing"
	"time"
)

// A job whose status is older than the stuck threshold is started again.
func TestALongArchiveKeepsTheJobFresh(t *testing.T) {
	const readTakes = 30 * time.Second
	big := tarOf(t, tarFile{"a.bin", make([]byte, 40*512)})
	for name, archive := range map[string][]byte{"a.tar": big, "a.tar.gz": gzipMember(t, 0, big), "a.7z": szArchive{folders: []szFolder{
		{coders: []szCoder{szCopy()}, files: []szFile{{name: "a.bin", data: string(make([]byte, 40*512))}}},
	}}.bytes(t)} {
		t.Run(name, func(t *testing.T) {
			srv := &statusServer{}
			ts := httptest.NewServer(srv)
			defer ts.Close()
			clock := &fakeClock{}
			slow := slowBody(clock, readTakes)
			storage := &hookStorage{
				MemoryStorage: NewMemoryStorage(),
				onGet:         func(_ string, body io.ReadCloser) io.ReadCloser { return slow(body) },
				onRange:       func(_ int64, body io.ReadCloser) io.ReadCloser { return slow(body) },
			}
			w := clock.use(indexWorker(t, storage, name, archive))
			w.cfg.ArchiveIndex, w.cfg.WorkerAPIURL = false, ts.URL
			_ = w.updateJobStatus(context.Background(), "running", 0, 0)
			ext, err := w.createExtractor(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			before := len(srv.statuses())
			err = ext.(SequentialExtractor).ExtractAllSequential(context.Background(), func(_ ArchiveEntry, r io.Reader) error {
				_, err := io.Copy(io.Discard, r)
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			// 40 blocks of data take 20 minutes.
			if got := len(srv.statuses()) - before; got < 9 || got > 12 {
				t.Errorf("%d status updates, want one every %s", got, statusUpdateInterval)
			}
		})
	}
}

// slowBody hands out 512 bytes at a time, and each takes a while.
func slowBody(clock *fakeClock, readTakes time.Duration) func(io.ReadCloser) io.ReadCloser {
	return func(body io.ReadCloser) io.ReadCloser {
		return struct {
			io.Reader
			io.Closer
		}{readerFunc(func(p []byte) (int, error) {
			clock.advance(readTakes)
			return body.Read(p[:min(len(p), 512)])
		}), body}
	}
}

// A zip's entries are read one by one: as stored, as deflated bytes that go on
// unchanged, and as deflated bytes that are unpacked.
func TestALargeFileInAZipKeepsTheJobFresh(t *testing.T) {
	data := make([]byte, 40*512)
	source := rand.New(rand.NewPCG(1, 2))
	for i := range data {
		data[i] = byte(source.Uint32())
	}
	for name, method := range map[string]uint16{"stored.bin": zip.Store, "deflated.txt": zip.Deflate, "deflated.bin": zip.Deflate} {
		t.Run(name, func(t *testing.T) {
			var archive bytes.Buffer
			zw := zip.NewWriter(&archive)
			f, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: method})
			if err != nil {
				t.Fatal(err)
			}
			_, _ = f.Write(data)
			if err := zw.Close(); err != nil {
				t.Fatal(err)
			}
			srv := &statusServer{}
			ts := httptest.NewServer(srv)
			defer ts.Close()
			clock := &fakeClock{}
			slow := slowBody(clock, 30*time.Second)
			storage := &hookStorage{
				MemoryStorage: NewMemoryStorage(),
				onRange:       func(_ int64, body io.ReadCloser) io.ReadCloser { return slow(body) },
			}
			w := clock.use(indexWorker(t, storage, "a.zip", archive.Bytes()))
			w.cfg.ArchiveIndex, w.cfg.WorkerAPIURL = false, ts.URL
			_ = w.updateJobStatus(context.Background(), "running", 0, 0)
			ext, err := w.createExtractor(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			var entry ArchiveEntry
			_ = ext.ListEntries(context.Background(), func(e ArchiveEntry) error { entry = e; return nil })
			entry.NormalizedPath = entry.Path
			before := len(srv.statuses())
			overage := newOverageAllowance(w.cfg.Limits, int64(archive.Len()))
			if _, err := w.extractAndUpload(context.Background(), ext, entry, overage, &retryBudget{}); err != nil {
				t.Fatal(err)
			}
			// 40 blocks of data take 20 minutes.
			if got := len(srv.statuses()) - before; got < 9 || got > 12 {
				t.Errorf("%d status updates, want one every %s", got, statusUpdateInterval)
			}
		})
	}
}
