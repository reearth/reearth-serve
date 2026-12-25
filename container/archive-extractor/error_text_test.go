package main

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"
)

const errorTextCap = 1 << 10

// rejectingStorage refuses every extracted file without reading it.
type rejectingStorage struct{ *checkpointStorage }

func (s rejectingStorage) PutObject(ctx context.Context, key string, body io.Reader, size int64, contentType string, opts *PutOptions) error {
	if strings.Contains(key, "/files/") {
		return errors.New("rejected " + key + ": key too long")
	}
	return s.checkpointStorage.PutObject(ctx, key, body, size, contentType, opts)
}

func assertCut(t *testing.T, what, got, ending string) {
	t.Helper()
	if len(got) > errorTextCap || !utf8.ValidString(got) || !strings.Contains(got, "bytes cut") || !strings.HasSuffix(got, ending) {
		t.Errorf("%s is %d bytes (valid UTF-8: %t), want at most %d, marked as cut and ending in %q: %.80q",
			what, len(got), utf8.ValidString(got), errorTextCap, ending, got)
	}
}

func TestCheckpointCutsLongErrorText(t *testing.T) {
	for shift := range utf8.RuneLen('あ') {
		long := strings.Repeat("a", shift) + strings.Repeat("あ", 40_000) + ".txt"
		for name, tc := range map[string]struct{ path, reason string }{
			"skipped": {"../" + long, "outside the extraction root"},
			"failed":  {long, "key too long"},
		} {
			t.Run(name, func(t *testing.T) {
				storage := rejectingStorage{&checkpointStorage{MemoryStorage: NewMemoryStorage()}}
				archive := zerosTar(t, &tar.Header{Name: tc.path, Size: 1})
				runErr := runArchive(t, storage, "a", "a.tar", archive, ExtractionConfig{})
				if !errors.Is(runErr, errNothingStored) {
					t.Fatalf("Run error = %v, want that nothing was stored", runErr)
				}
				errs := beforeStartingOver(t, storage.checkpoints).Errors
				if len(errs) != 1 {
					t.Fatalf("checkpoint holds %d errors, want 1", len(errs))
				}
				assertCut(t, "path", errs[0].Path, ".txt")
				assertCut(t, "error", errs[0].Error, tc.reason)
				if msg := runErr.Error(); len(msg) > 3*errorTextCap || !strings.HasSuffix(msg, tc.reason) {
					t.Errorf("Run error is %d bytes, want at most %d ending in %q", len(msg), 3*errorTextCap, tc.reason)
				}
			})
		}
	}
}

func TestCompletedJobCutsLongErrorText(t *testing.T) {
	captureLog(t)
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	archive := zerosTar(t, &tar.Header{Name: "../" + strings.Repeat("a", 100_000) + ".txt", Size: 1}, &tar.Header{Name: "ok.txt", Size: 1})
	if err := runArchive(t, NewMemoryStorage(), "a", "a.tar", archive, ExtractionConfig{WorkerAPIURL: ts.URL}); err != nil {
		t.Fatal(err)
	}
	if msg := lastJobError(srv); len(msg) > 3*errorTextCap || !strings.HasSuffix(msg, "outside the extraction root") {
		t.Errorf("job error is %d bytes, want at most %d ending in the reason", len(msg), 3*errorTextCap)
	}
}

func TestLoadingACheckpointCutsLongErrorText(t *testing.T) {
	long := strings.Repeat("a", 100_000)
	old, err := json.Marshal(JobCheckpoint{
		Phase:      "extracting",
		ErrorCount: 2,
		Errors:     []EntryError{{Index: 1, Path: long + ".txt", Error: long + ": boom"}, {Index: 2, Path: "b.txt", Error: "boom"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	storage := NewMemoryStorage()
	if err := storage.PutObject(ctx, "assets/a/_archive/_checkpoint.json", bytes.NewReader(old), int64(len(old)), "application/json", nil); err != nil {
		t.Fatal(err)
	}
	cp, err := NewCheckpointManager(storage, "assets/a").Load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	assertCut(t, "path", cp.Errors[0].Path, ".txt")
	assertCut(t, "error", cp.Errors[0].Error, ": boom")
	if want := (EntryError{Index: 2, Path: "b.txt", Error: "boom"}); cp.Errors[1] != want {
		t.Errorf("short error = %+v, want %+v", cp.Errors[1], want)
	}
}
