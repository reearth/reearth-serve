package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"hash"
	"io"
	"log"
	"sync/atomic"
)

// integrityVerified is what the Worker's ledger calls a hash that was computed
// over the stored bytes (ADR-017 §1).
const integrityVerified = "verified"

// maxKeyBytes is the longest key S3 and R2 accept.
const maxKeyBytes = 1024

// entryHashes names one uploaded entry's content two ways.
type entryHashes struct {
	md5    string // "md5:<hex>" of the entry's own bytes
	sha256 string // hex, of the bytes in the store, after gzip; empty when not known
	size   *int64 // of the entry, when its directory may hold it modulo 2^32
}

// storedReader hashes an upload's body as the storage client reads it.
type storedReader struct {
	r      io.Reader
	length int64 // what the client is told, negative when not known
	h      hash.Hash
	n      int64
	// broken is set when r fails or does not have the length that the client was
	// told, so that the store is not to blame.
	broken atomic.Bool
}

func newStoredReader(body io.Reader, length int64) *storedReader {
	return &storedReader{r: body, length: length, h: sha256.New()}
}

// The HTTP transport may still poll for EOF when an upload has returned, so a
// read without bytes must not touch the state.
func (s *storedReader) Read(p []byte) (int, error) {
	n, err := s.r.Read(p)
	if n > 0 {
		_, _ = s.h.Write(p[:n])
		s.n += int64(n)
	}
	wrongLength := s.length >= 0 && (s.n > s.length || err == io.EOF && s.n < s.length)
	if err != nil && err != io.EOF || wrongLength {
		s.broken.Store(true)
	}
	return n, err
}

// refusedError is an upload that the store may accept later: its data could be
// read, and its key is not too long.
type refusedError struct{ err error }

func (e *refusedError) Error() string { return "upload: " + e.err.Error() }
func (e *refusedError) Unwrap() error { return e.err }

func (s *storedReader) uploadError(key string, err error) error {
	if s.broken.Load() || len(key) > maxKeyBytes {
		return fmt.Errorf("upload: %w", err)
	}
	return &refusedError{err}
}

// sum is empty when the client did not read exactly the length it was given.
func (s *storedReader) sum() string {
	if s.length >= 0 && s.n != s.length {
		return ""
	}
	return hex.EncodeToString(s.h.Sum(nil))
}

func (e *FileEntry) setSHA256(sum string) {
	e.SHA256, e.Integrity = sum, ""
	if sum != "" {
		e.Integrity = integrityVerified
	}
}

// AddFailed notes an entry that was not stored. An earlier entry of the same
// path may be, and the failed upload may have replaced it. No store accepts a
// longer path, so there is nothing to note about one.
//
// A full chunk is tried once per manifestChunkSize entries and not on each: a
// store that rejects every upload would hold up every failure with one more.
func (mw *ManifestWriter) AddFailed(ctx context.Context, path string, chunkIndex *int) {
	if len(path) > maxKeyBytes {
		return
	}
	mw.chunk = append(mw.chunk, FileEntry{Path: path, ContentType: DetectContentType(path), Failed: true})
	if len(mw.chunk)%manifestChunkSize != 0 {
		return
	}
	if err := mw.FlushChunk(ctx, chunkIndex); err != nil {
		log.Printf("failed to write manifest chunk: %v", err)
	}
}
