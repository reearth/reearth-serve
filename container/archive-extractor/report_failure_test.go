package main

import (
	"context"
	"errors"
	"fmt"
	"net/http/httptest"
	"net/url"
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

func TestAFailureReportDoesNotSayWhereTheArchiveIsStored(t *testing.T) {
	report := func(key string) string {
		srv := &statusServer{}
		ts := httptest.NewServer(srv)
		defer ts.Close()
		w := NewExtractionWorker(NewMemoryStorage(), ExtractionConfig{
			JobID: "j", AssetID: "a", ArchiveKey: key, ArchiveFormat: "zip", WorkerAPIURL: ts.URL,
		})
		escaped := (&url.URL{Path: key}).EscapedPath()
		err := fmt.Errorf("head object %s: Head \"https://store.example/bucket/%s\": refused", key, escaped)
		logText := strings.Repeat("an earlier line\n", 40) + "zip: archive key=" + key + " size=20\nextraction failed: " + err.Error()
		if err := w.reportFailure(context.Background(), err, logText); err != nil {
			t.Fatal(err)
		}
		msg, _ := srv.bodies[len(srv.bodies)-1]["error"].(string)
		return msg
	}

	own := report("assets/a/my site.zip")
	shared := report("blobs/w1/" + strings.Repeat("ab", 32) + "/0123456789abcdef0123456789abcdef")
	if own != shared {
		t.Errorf("the report depends on the key:\n%q\n%q", own, shared)
	}
	if !strings.Contains(own, "size=20") || strings.Contains(own, "assets/") || strings.Contains(shared, "blobs/") {
		t.Errorf("report = %q", own)
	}
}
