package main

import (
	"context"
	"errors"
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
