package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
)

var errDisputedPaths = errors.New("manifest chunks disagree about a path")

// manifestMerge decides which chunk lines the final manifest keeps. A path has
// several lines when the archive repeats it, or when a resumed run stored it
// again. Lines with different bytes, or a failed upload next to a stored entry,
// leave it open which bytes the store holds: uploads run side by side, so the
// order of the lines is not the order of the writes. The path is then disputed
// and is listed without a SHA-256.
//
// Lines are written as they are read, and a dispute can show up after the
// path's first line is out. The first pass then ends in an error, so that
// nothing is stored, and a second pass knows every dispute from the start.
type manifestMerge struct {
	settled  map[string]int // disputed path to its last stored line, from the first pass
	disputed map[string]int // the same, as this pass finds it
	seen     map[string]storedLine
	failed   map[string]struct{} // paths whose upload failed before any line stored them
	line     int
}

type storedLine struct {
	sum  [sha256.Size]byte
	line int
}

func newManifestMerge(settled map[string]int) *manifestMerge {
	return &manifestMerge{settled: settled, disputed: make(map[string]int), seen: make(map[string]storedLine), failed: make(map[string]struct{})}
}

// keep returns the line to write, or nil. A line that is not an entry is
// written as it is.
func (m *manifestMerge) keep(line []byte) []byte {
	var e FileEntry
	if err := json.Unmarshal(line, &e); err != nil || e.Path == "" {
		return line
	}
	index := m.line
	m.line++

	if last, ok := m.settled[e.Path]; ok {
		if index != last {
			return nil
		}
		e.setSHA256("")
		out, _ := json.Marshal(e)
		return out
	}

	before, stored := m.seen[e.Path]
	if e.Failed {
		if stored {
			m.disputed[e.Path] = before.line
		} else {
			m.failed[e.Path] = struct{}{}
		}
		return nil
	}
	now := storedLine{line: index}
	_, _ = hex.Decode(now.sum[:], []byte(e.SHA256))
	m.seen[e.Path] = now
	if !stored {
		if _, failed := m.failed[e.Path]; failed {
			m.disputed[e.Path] = index
		}
		return line
	}
	if now.sum != before.sum {
		m.disputed[e.Path] = index
	}
	return nil
}

func (m *manifestMerge) finish() error {
	if len(m.disputed) > 0 {
		return errDisputedPaths
	}
	return nil
}

// Finalize combines all manifest chunks into the final _manifest.jsonl.
func (mw *ManifestWriter) Finalize(ctx context.Context, totalChunks int) error {
	merge := newManifestMerge(nil)
	err := mw.writeFinal(ctx, totalChunks, merge)
	if errors.Is(err, errDisputedPaths) {
		err = mw.writeFinal(ctx, totalChunks, newManifestMerge(merge.disputed))
	}
	return err
}
