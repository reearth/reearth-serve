package main

import (
	"context"
	"io"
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
			slow := func(body io.ReadCloser) io.ReadCloser {
				return struct {
					io.Reader
					io.Closer
				}{readerFunc(func(p []byte) (int, error) {
					clock.advance(readTakes)
					return body.Read(p[:min(len(p), 512)])
				}), body}
			}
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
