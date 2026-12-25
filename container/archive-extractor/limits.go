package main

import (
	"errors"
	"fmt"
	"io"
	"math"
	"sync/atomic"
)

// ExtractionLimits caps what one archive may expand to.
type ExtractionLimits struct {
	MaxEntries    int   // entries listed, directories included
	MaxTotalBytes int64 // sum of what each entry may write
	MaxRatio      int64 // bytes written per archive byte

	// MaxDecoderMemory caps the dictionaries of the decoders open at one time.
	// The other tables of an LZMA decoder, up to 6 MiB for each of the at most
	// eight coders of a 7z folder, come on top.
	MaxDecoderMemory int64
}

const (
	envMaxArchiveEntries   = "MAX_ARCHIVE_ENTRIES"
	envMaxExtractedBytes   = "MAX_EXTRACTED_BYTES"
	envMaxCompressionRatio = "MAX_COMPRESSION_RATIO"
	envMaxDecoderMemory    = "MAX_DECODER_MEMORY_BYTES"
)

// The basis for these values is in ADR-010, follow-up 2026-12-24.
var defaultExtractionLimits = ExtractionLimits{
	MaxEntries:    1_000_000,
	MaxTotalBytes: 4 << 40,
	MaxRatio:      100,

	MaxDecoderMemory: 3 << 29,
}

// ratioFloorBytes is the byte cap MaxRatio never lowers below, so a small
// archive of highly compressible data still extracts.
const ratioFloorBytes = 1 << 30

// tarOverheadPerEntry covers an entry's header blocks, a PAX path of up to
// about 2 KiB, and padding.
const tarOverheadPerEntry = 4 << 10

var errArchiveLimit = errors.New("archive exceeds extraction limits")

// errArchiveUnsupported marks an archive that uses a feature this extractor
// does not implement.
var errArchiveUnsupported = errors.New("archive is not supported")

func errDecoderMemory(limit int64) error {
	return fmt.Errorf("%w: the archive needs more than %d bytes of decoder memory (%s)",
		errArchiveLimit, limit, envMaxDecoderMemory)
}

func (l ExtractionLimits) withDefaults() ExtractionLimits {
	if l.MaxEntries <= 0 {
		l.MaxEntries = defaultExtractionLimits.MaxEntries
	}
	if l.MaxTotalBytes <= 0 {
		l.MaxTotalBytes = defaultExtractionLimits.MaxTotalBytes
	}
	if l.MaxRatio <= 0 {
		l.MaxRatio = defaultExtractionLimits.MaxRatio
	}
	if l.MaxDecoderMemory <= 0 {
		l.MaxDecoderMemory = defaultExtractionLimits.MaxDecoderMemory
	}
	return l
}

// byteCap returns the byte cap for an archive and the variable that sets it.
func (l ExtractionLimits) byteCap(archiveSize int64) (int64, string) {
	ratioCap := max(ratioFloorBytes, saturatingMul(l.MaxRatio, archiveSize))
	if ratioCap < l.MaxTotalBytes {
		return ratioCap, envMaxCompressionRatio
	}
	return l.MaxTotalBytes, envMaxExtractedBytes
}

// capTarStream bounds a decompressed tar stream. Headers are not part of any
// entry's size, so the entry budget alone does not bound them.
func (l ExtractionLimits) capTarStream(r io.Reader, archiveSize int64) io.Reader {
	byteCap, envVar := l.byteCap(archiveSize)
	streamCap := saturatingAdd(byteCap, saturatingMul(tarOverheadPerEntry, int64(l.MaxEntries)))
	return newCappedReader(r, streamCap, fmt.Errorf("%w: tar stream decompresses to more than %d bytes (%s)",
		errArchiveLimit, streamCap, envVar))
}

// extractionBudget admits listed entries until the archive would pass its
// limits.
type extractionBudget struct {
	maxEntries  int
	maxBytes    int64
	maxBytesEnv string
	archiveSize int64
	entries     int
	bytes       int64
}

func newExtractionBudget(limits ExtractionLimits, archiveSize int64) *extractionBudget {
	maxBytes, envVar := limits.byteCap(archiveSize)
	return &extractionBudget{
		maxEntries:  limits.MaxEntries,
		maxBytes:    maxBytes,
		maxBytesEnv: envVar,
		archiveSize: archiveSize,
	}
}

func (b *extractionBudget) checkEntryCount(n int) error {
	if n > b.maxEntries {
		return fmt.Errorf("%w: more than %d entries (%s)", errArchiveLimit, b.maxEntries, envMaxArchiveEntries)
	}
	return nil
}

func (b *extractionBudget) admit(e ArchiveEntry) error {
	b.entries++
	if err := b.checkEntryCount(b.entries); err != nil {
		return err
	}
	if e.IsDirectory || e.Superseded {
		return nil
	}
	if e.Size < 0 || e.CompressedSize < 0 {
		return fmt.Errorf("%w: entry %d declares more than %d bytes (%s)", errArchiveLimit, e.Index, int64(math.MaxInt64), envMaxExtractedBytes)
	}
	// A transmuxed entry is written at its compressed size, which nothing
	// forces to be the smaller of the two.
	size := max(e.Size, e.CompressedSize)
	if size > b.maxBytes-b.bytes {
		return fmt.Errorf("%w: entries expand to more than %d bytes, the cap for a %d-byte archive (%s)",
			errArchiveLimit, b.maxBytes, b.archiveSize, b.maxBytesEnv)
	}
	b.bytes += size
	return nil
}

func saturatingMul(a, b int64) int64 {
	if a > 0 && b > math.MaxInt64/a {
		return math.MaxInt64
	}
	return a * b
}

func saturatingAdd(a, b int64) int64 {
	if b > math.MaxInt64-a {
		return math.MaxInt64
	}
	return a + b
}

// cappedReader fails with overflow when r holds more than left bytes. It looks
// one byte ahead and withholds the last read on overflow, because an object
// store commits a sized upload as soon as its last byte arrives.
type cappedReader struct {
	r        io.Reader
	left     int64
	overflow error
	err      error

	// An upload can fail while its transport still reads the body.
	overflowed atomic.Bool
}

func newCappedReader(r io.Reader, limit int64, overflow error) *cappedReader {
	return &cappedReader{r: r, left: max(limit, 0), overflow: overflow}
}

// overageAllowance is what the entries of one run may together decode to
// beyond their declared sizes. The budget has counted only the declared ones.
type overageAllowance struct {
	left      atomic.Int64
	exhausted error
}

func newOverageAllowance(limits ExtractionLimits, archiveSize int64) *overageAllowance {
	maxBytes, envVar := limits.byteCap(archiveSize)
	a := &overageAllowance{exhausted: fmt.Errorf("%w: entries decode to more than %d bytes beyond their declared sizes (%s)",
		errArchiveLimit, maxBytes, envVar)}
	a.left.Store(maxBytes)
	return a
}

// overageReader takes every byte past an entry's declared size from the run's
// allowance.
type overageReader struct {
	r         io.Reader
	declared  int64
	allowance *overageAllowance
}

func (o *overageReader) Read(p []byte) (int, error) {
	n, err := o.r.Read(p)
	o.declared -= int64(n)
	if o.declared < 0 {
		if o.allowance.left.Add(o.declared) < 0 {
			return n, o.allowance.exhausted
		}
		o.declared = 0
	}
	return n, err
}

func errLargerThanDeclared(e ArchiveEntry) error {
	return fmt.Errorf("entry is larger than its declared %d bytes", e.Size)
}

func newEntryReader(r io.Reader, e ArchiveEntry) *cappedReader {
	return newCappedReader(r, e.Size, errLargerThanDeclared(e))
}

func (c *cappedReader) Read(p []byte) (int, error) {
	if c.err != nil {
		return 0, c.err
	}
	if len(p) == 0 {
		return 0, nil
	}
	var n int
	if c.left > 0 {
		n, c.err = c.r.Read(p[:min(int64(len(p)), c.left)])
		c.left -= int64(n)
		if c.left > 0 || c.err != nil {
			return n, c.err
		}
	}
	var next [1]byte
	if _, err := io.ReadFull(c.r, next[:]); err != nil {
		c.err = err
		return n, err
	}
	c.overflowed.Store(true)
	c.err = c.overflow
	return 0, c.err
}
