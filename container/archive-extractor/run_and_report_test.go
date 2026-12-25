package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
)

// eventStorage records what is stored next to what is reported.
type eventStorage struct {
	*MemoryStorage
	refuse func(key string) bool

	mu     sync.Mutex
	events []string
}

func (s *eventStorage) add(event string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, event)
}

func (s *eventStorage) PutObject(ctx context.Context, key string, body io.Reader, size int64, contentType string, opts *PutOptions) error {
	if s.refuse(key) {
		return errInjected
	}
	s.add("stored " + key)
	return s.MemoryStorage.PutObject(ctx, key, body, size, contentType, opts)
}

func TestNothingIsStoredAfterTheFinalReport(t *testing.T) {
	const logKey = "assets/A/_archive/_log.txt"
	isLog := func(key string) bool { return key == logKey }
	for name, tc := range map[string]struct {
		refuse     func(key string) bool
		httpStatus int // of the answer to the final report
		reported   string
		stored     bool
		wantErr    error
	}{
		"completed":                     {func(string) bool { return false }, 200, "completed", true, nil},
		"completed, log refused":        {isLog, 200, "completed", false, nil},
		"completed, not acknowledged":   {func(string) bool { return false }, 500, "completed", true, errCompletionNotReported},
		"failed":                        {func(key string) bool { return strings.Contains(key, "/files/") }, 200, "failed", true, errNothingStored},
		"failed, log refused":           {func(key string) bool { return isLog(key) || strings.Contains(key, "/files/") }, 200, "failed", false, errNothingStored},
		"failed because of the listing": {func(key string) bool { return strings.HasSuffix(key, "/_entry_list.jsonl") }, 200, "failed", true, errInjected},
	} {
		t.Run(name, func(t *testing.T) {
			captureLog(t)
			fastStatusRetries(t)
			storage := &eventStorage{MemoryStorage: NewMemoryStorage(), refuse: tc.refuse}
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct{ Status string }
				if json.NewDecoder(r.Body).Decode(&body) != nil || body.Status == "running" {
					return
				}
				storage.add("reported " + body.Status)
				w.WriteHeader(tc.httpStatus)
			}))
			defer ts.Close()
			cfg := storeArchive(t, storage, "zip", buildArchive(t, "zip", entryNames(3)))
			cfg.WorkerAPIURL = ts.URL
			logs := &logBuffer{}
			_, _ = logs.Write([]byte("what happened"))

			err := (&fakeClock{}).use(withoutStop(NewExtractionWorker(storage, cfg))).RunAndReport(context.Background(), logs)
			if !errors.Is(err, tc.wantErr) {
				t.Errorf("err = %v, want %v", err, tc.wantErr)
			}
			final := slices.Index(storage.events, "reported "+tc.reported)
			if final < 0 {
				t.Fatalf("events = %q, want %q reported", storage.events, tc.reported)
			}
			for _, event := range storage.events[final:] {
				if event != "reported "+tc.reported {
					t.Errorf("%q came after the final report", event)
				}
			}
			if text, _ := storage.GetData(logKey); tc.stored && string(text) != "what happened" {
				t.Errorf("stored log = %q", text)
			}
			if got := slices.Contains(storage.events[:final], "stored "+logKey); got != tc.stored {
				t.Errorf("log stored before the final report = %t, want %t; events = %q", got, tc.stored, storage.events)
			}
		})
	}
}
