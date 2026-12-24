package main

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
)

// swapStorage replaces the archive once the entry list is stored.
type swapStorage struct {
	*MemoryStorage
	key         string
	replacement []byte
}

func (s swapStorage) PutObject(ctx context.Context, key string, body io.Reader, size int64, contentType string, opts *PutOptions) error {
	if err := s.MemoryStorage.PutObject(ctx, key, body, size, contentType, opts); err != nil {
		return err
	}
	if !strings.HasSuffix(key, "/_entry_list.jsonl") {
		return nil
	}
	return s.MemoryStorage.PutObject(ctx, s.key, bytes.NewReader(s.replacement), int64(len(s.replacement)), contentType, nil)
}

func TestTarReplacedAfterListingStaysWithinTheCaps(t *testing.T) {
	const mib = 1 << 20
	var directories []*tar.Header
	for i := range 4 {
		directories = append(directories, &tar.Header{Name: fmt.Sprintf("d%d/", i), Typeflag: tar.TypeDir})
	}
	for _, tc := range []struct {
		name        string
		replacement []byte
		envVar      string
	}{
		{"bytes", zerosTar(t, &tar.Header{Name: "a.bin", Size: 2 * mib}), "MAX_EXTRACTED_BYTES"},
		{"entries", zerosTar(t, directories...), "MAX_ARCHIVE_ENTRIES"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mem := NewMemoryStorage()
			storage := swapStorage{MemoryStorage: mem, key: "assets/a/a.tar", replacement: tc.replacement}
			listed := zerosTar(t, &tar.Header{Name: "a.bin", Size: 1})
			err := runArchive(t, storage, "a", "a.tar", listed, ExtractionConfig{
				Limits: ExtractionLimits{MaxTotalBytes: mib, MaxEntries: 3},
			})
			if !errors.Is(err, errArchiveLimit) || !strings.Contains(err.Error(), tc.envVar) {
				t.Errorf("Run error = %v, want errArchiveLimit naming %s", err, tc.envVar)
			}
			if got := extractedFiles(mem, "a"); len(got) > 0 {
				t.Errorf("stored %v, want nothing past the cap", got)
			}
		})
	}
}
