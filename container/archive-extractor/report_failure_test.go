package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestOnlyAnArchiveOverALimitIsReportedAsPermanent(t *testing.T) {
	const mib = 1 << 20
	for _, tc := range []struct {
		name      string
		limits    ExtractionLimits
		retries   int
		want      error
		permanent bool
	}{
		{"more entries than the cap", ExtractionLimits{MaxEntries: 1}, extractRetryLimit, errArchiveLimit, true},
		// The entries use up what they may decode to beyond their declared sizes, which names a limit too.
		{"a stop at the retry limit", ExtractionLimits{MaxTotalBytes: 7 * mib / 2}, extractEntryAttempts - 1, errRetryLimitReached, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := &statusServer{}
			ts := httptest.NewServer(srv)
			defer ts.Close()
			storage := NewMemoryStorage()
			cfg := storeArchive(t, storage, "zip", rawZip(t,
				deflatedZeros(t, "a.gml", 2048, mib),
				deflatedZeros(t, "b.gml", 2048, mib),
			))
			cfg.WorkerAPIURL = ts.URL
			cfg.MaxConcurrency = 1
			cfg.Limits = tc.limits
			w := (&fakeClock{}).use(NewExtractionWorker(storage, cfg))
			w.retryLimit = tc.retries

			err := w.Run(context.Background())
			if !errors.Is(err, tc.want) {
				t.Fatalf("Run error = %v, want %v", err, tc.want)
			}
			if err := w.reportFailure(context.Background(), err, "log line"); err != nil {
				t.Fatal(err)
			}
			body := srv.bodies[len(srv.bodies)-1]
			if got := body["permanent"] == true; body["status"] != "failed" || got != tc.permanent {
				t.Errorf("reported %v, want failed with permanent %t", body, tc.permanent)
			}
			if msg, _ := body["error"].(string); !strings.Contains(msg, "log line") {
				t.Errorf("error %q lacks the log", msg)
			}
		})
	}
}

const sharedKey = "blobs/w1/abababababababababababababababababababababababababababababababab/0123456789abcdef0123456789abcdef"

func TestAFailureReportDoesNotSayWhereTheArchiveIsStored(t *testing.T) {
	// The store cannot be reached, so its client names the URL it asked for.
	r2, err := NewR2Client(context.Background(), R2Config{
		Endpoint: "http://127.0.0.1:1", AccessKeyID: "k", SecretAccessKey: "s", Bucket: "bucket", Region: "auto", PathStyle: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	report := func(key string) string {
		srv := &statusServer{}
		ts := httptest.NewServer(srv)
		defer ts.Close()
		w := NewExtractionWorker(NewMemoryStorage(), ExtractionConfig{
			JobID: "j", AssetID: "a", ArchiveKey: key, ArchiveFormat: "zip", WorkerAPIURL: ts.URL,
		})
		_, err := r2.HeadObject(context.Background(), key)
		if err == nil || !strings.Contains(err.Error(), "/bucket/") {
			t.Fatalf("HeadObject error = %v, want one with the URL", err)
		}
		logText := strings.Repeat("an earlier line\n", 40) + "zip: archive key=" + key + " size=20\nextraction failed: refused"
		if err := w.reportFailure(context.Background(), err, logText); err != nil {
			t.Fatal(err)
		}
		msg, _ := srv.bodies[len(srv.bodies)-1]["error"].(string)
		return msg
	}

	shared := report(sharedKey)
	for _, key := range []string{"assets/a/site.zip", "assets/a/my site (1).zip", "assets/a/a+b=c&d@e:f$g,h;i.zip", "assets/a/地図%20.zip"} {
		if own := report(key); own != shared {
			t.Errorf("the report depends on the key:\n%q\n%q", own, shared)
		}
	}
	if !strings.Contains(shared, "size=20") || strings.Contains(shared, "blobs/") {
		t.Errorf("report = %q", shared)
	}
}

// farRangesFail refuses ranges past the end of the archive, naming its key as the S3 client does.
type farRangesFail struct{ *MemoryStorage }

func (s farRangesFail) GetObjectRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error) {
	if offset >= 1<<16-1 {
		return nil, fmt.Errorf("failed to get object range %s [%d]: Get \"https://store.example/bucket/%s\": refused", key, offset, key)
	}
	return s.MemoryStorage.GetObjectRange(ctx, key, offset, length)
}

func TestACompletedJobWithFailedEntriesDoesNotSayWhereTheArchiveIsStored(t *testing.T) {
	// The last local header claims 65535 extra bytes, so the entry starts past the end.
	damaged := func(name string) []byte {
		data := rawZip(t, deflatedZeros(t, "good.txt", 16, 16), deflatedZeros(t, name, 16, 16))
		at := bytes.LastIndex(data, []byte("PK\x03\x04"))
		data[at+28], data[at+29] = 0xff, 0xff
		return data
	}
	run := func(key, entry string) string {
		srv := &statusServer{}
		ts := httptest.NewServer(srv)
		defer ts.Close()
		storage := NewMemoryStorage()
		data := damaged(entry)
		if err := storage.PutObject(context.Background(), key, bytes.NewReader(data), int64(len(data)), "application/zip", nil); err != nil {
			t.Fatal(err)
		}
		w := (&fakeClock{}).use(NewExtractionWorker(farRangesFail{storage}, ExtractionConfig{
			JobID: "j", AssetID: "a", ArchiveKey: key, ArchiveFilename: "x.zip", ArchiveFormat: "zip", WorkerAPIURL: ts.URL, MaxConcurrency: 1,
		}))
		if err := w.Run(context.Background()); err != nil {
			t.Fatal(err)
		}
		last := srv.bodies[len(srv.bodies)-1]
		msg, _ := last["error"].(string)
		if last["status"] != "completed" || !strings.Contains(msg, "1 of 2 entries failed") {
			t.Fatalf("reported %v", last)
		}
		return msg
	}

	// A long name makes the message long enough to be cut inside the key.
	for _, length := range []int{8, 150, 220, 600, 640, 700, 900} {
		entry := strings.Repeat("n", length)
		own, shared := run("assets/a/x.zip", entry), run(sharedKey, entry)
		if own != shared || strings.Contains(shared, "0123456789") || strings.Contains(shared, "abab") {
			t.Errorf("name of %d bytes: the report depends on the key:\n%q\n%q", length, own, shared)
		}
	}
}

// unreadableStorage fails every read, naming the key as the S3 client does.
type unreadableStorage struct{ *MemoryStorage }

func (s unreadableStorage) GetObject(_ context.Context, key string) (io.ReadCloser, error) {
	return nil, fmt.Errorf("failed to get object %s: Get \"https://store.example/bucket/%s\": refused", key, key)
}

func TestAFailedIndexDoesNotLogWhereTheArchiveIsStored(t *testing.T) {
	logged := captureLog(t)
	w := NewExtractionWorker(unreadableStorage{NewMemoryStorage()}, ExtractionConfig{
		AssetID: "a", ArchiveKey: sharedKey, ArchiveFilename: "x.tar", ArchiveFormat: "tar", ArchiveIndex: true,
	})
	w.ensureContainerIndex(context.Background(), &JobCheckpoint{})
	if text := logged.String(); !strings.Contains(text, "not built") || strings.Contains(text, "blobs/") {
		t.Errorf("log = %q, want the failure without the key", text)
	}
}
