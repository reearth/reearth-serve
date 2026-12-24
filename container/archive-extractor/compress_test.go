package main

import (
	"bytes"
	"context"
	"io"
	"math/rand/v2"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// slowReader takes a second for each read.
type slowReader struct {
	r       io.Reader
	reading atomic.Bool
	reads   atomic.Int64
}

func (s *slowReader) Read(p []byte) (int, error) {
	s.reading.Store(true)
	defer s.reading.Store(false)
	s.reads.Add(1)
	time.Sleep(time.Second)
	return s.r.Read(p)
}

// synctest also fails a test that leaves a blocked goroutine behind.
func TestFailedGzipUploadStopsReadingTheEntry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const size = 1 << 20
		src := &slowReader{r: bytes.NewReader(incompressible(size))}
		storage := rejectingStorage{&checkpointStorage{MemoryStorage: NewMemoryStorage()}}
		w := NewExtractionWorker(storage, ExtractionConfig{AssetID: "a"})

		_, err := w.uploadFromReader(context.Background(), ArchiveEntry{NormalizedPath: "a.json", Size: size}, src)
		if err == nil || !strings.Contains(err.Error(), "key too long") {
			t.Errorf("upload error = %v, want the storage's", err)
		}
		if src.reading.Load() {
			t.Error("the entry is still being read after the upload returned")
		}
		reads := src.reads.Load()
		time.Sleep(time.Hour)
		if got := src.reads.Load(); got != reads {
			t.Errorf("the entry was read %d more times after the upload returned", got-reads)
		}
	})
}

func incompressible(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.NewChaCha8([32]byte{}).Read(b)
	return b
}
