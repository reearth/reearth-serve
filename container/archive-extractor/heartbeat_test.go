package main

import (
	"context"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// The cleanup cron takes a job that is silent for long for one whose container died.
func TestLongListingKeepsReporting(t *testing.T) {
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	storage := &hookStorage{MemoryStorage: NewMemoryStorage()}
	cfg := storeArchive(t, storage, "tar", buildArchive(t, "tar", entryNames(1)))
	cfg.WorkerAPIURL = ts.URL
	worker := NewExtractionWorker(storage, cfg)
	worker.heartbeat = 5 * time.Millisecond

	reports := 0
	storage.onAccess = func(key string) error {
		if !strings.HasSuffix(key, "/_entry_list.jsonl") {
			return nil
		}
		for deadline := time.Now().Add(10 * time.Second); reports < 4 && time.Now().Before(deadline); {
			time.Sleep(time.Millisecond)
			reports = len(srv.statuses())
		}
		return nil
	}
	if err := worker.Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if reports < 4 {
		t.Errorf("%d reports while the list was written, want 4", reports)
	}
	if status := srv.last()["status"]; status != "completed" {
		t.Errorf("last status = %v, want completed", status)
	}
}

func TestStoppedHeartbeatHasNoBeatOnItsWay(t *testing.T) {
	var ended atomic.Bool
	started := make(chan struct{}, 1)
	stop := startHeartbeat(context.Background(), time.Millisecond, func() {
		select {
		case started <- struct{}{}:
		default:
		}
		time.Sleep(20 * time.Millisecond)
		if ended.Load() {
			t.Error("a beat went on after the heartbeat had stopped")
		}
	})
	<-started
	stop()
	ended.Store(true)
	stop()
	time.Sleep(30 * time.Millisecond)
}
