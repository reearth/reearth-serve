package main

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
)

// checkpointStorage keeps every checkpoint the run writes.
type checkpointStorage struct {
	*MemoryStorage
	checkpoints []JobCheckpoint
}

func (s *checkpointStorage) PutObject(ctx context.Context, key string, body io.Reader, size int64, contentType string, opts *PutOptions) error {
	if strings.HasSuffix(key, "/_checkpoint.json") {
		data, err := io.ReadAll(body)
		if err != nil {
			return err
		}
		var cp JobCheckpoint
		if err := json.Unmarshal(data, &cp); err != nil {
			return err
		}
		s.checkpoints = append(s.checkpoints, cp)
		body = bytes.NewReader(data)
	}
	return s.MemoryStorage.PutObject(ctx, key, body, size, contentType, opts)
}

func lastJobError(srv *statusServer) string {
	srv.mu.Lock()
	defer srv.mu.Unlock()
	msg, _ := srv.bodies[len(srv.bodies)-1]["error"].(string)
	return msg
}

func TestCheckpointKeepsTheFirstErrorsAndTheTotal(t *testing.T) {
	const skipped = 250
	files := map[string]string{"ok.txt": "ok"}
	var headers []*tar.Header
	for i := range skipped {
		name := fmt.Sprintf("../%03d.txt", i)
		files[name] = "x"
		headers = append(headers, &tar.Header{Name: name, Size: 1})
	}
	headers = append(headers, &tar.Header{Name: "ok.txt", Size: 1})

	for name, archive := range map[string][]byte{
		"a.zip": buildZipArchive(files),
		"a.tar": zerosTar(t, headers...),
	} {
		t.Run(name, func(t *testing.T) {
			srv := &statusServer{}
			ts := httptest.NewServer(srv)
			defer ts.Close()

			storage := &checkpointStorage{MemoryStorage: NewMemoryStorage()}
			err := runArchive(t, storage, "a", name, archive, ExtractionConfig{WorkerAPIURL: ts.URL})
			assertExtracted(t, err, storage.MemoryStorage, "a", 1)

			for _, cp := range storage.checkpoints {
				if len(cp.Errors) > 100 {
					t.Fatalf("%s checkpoint holds %d errors, want at most 100", cp.Phase, len(cp.Errors))
				}
			}
			if msg := lastJobError(srv); !strings.HasPrefix(msg, "250 of 251 entries failed to extract; first: ../") {
				t.Errorf("job error = %q, want all 250 failures counted", msg)
			}
		})
	}
}

func TestCheckpointWithoutAnErrorCountKeepsItsTotal(t *testing.T) {
	var errs []EntryError
	for i := range 250 {
		errs = append(errs, EntryError{Index: i, Path: fmt.Sprintf("%d.txt", i), Error: "boom"})
	}
	old, err := json.Marshal(map[string]any{
		"phase": "reporting", "totalEntries": 300, "processedCount": 50, "errors": errs,
	})
	if err != nil {
		t.Fatal(err)
	}
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()

	storage := NewMemoryStorage()
	ctx := context.Background()
	if err := storage.PutObject(ctx, "assets/a/_archive/_checkpoint.json", bytes.NewReader(old), int64(len(old)), "application/json", nil); err != nil {
		t.Fatal(err)
	}
	cp, err := NewCheckpointManager(storage, "assets/a").Load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(cp.Errors) > 100 {
		t.Errorf("loaded checkpoint holds %d errors, want at most 100", len(cp.Errors))
	}

	w := NewExtractionWorker(storage, ExtractionConfig{AssetID: "a", WorkerAPIURL: ts.URL})
	if err := w.Run(ctx); err != nil {
		t.Fatal(err)
	}
	if msg, want := lastJobError(srv), "250 of 300 entries failed to extract; first: 0.txt: boom"; msg != want {
		t.Errorf("job error = %q, want %q", msg, want)
	}
}

func entryErrors(s *checkpointStorage) []string {
	var out []string
	for _, e := range s.checkpoints[len(s.checkpoints)-1].Errors {
		out = append(out, e.Error)
	}
	return out
}
