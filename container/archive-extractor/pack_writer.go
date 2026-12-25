package main

import (
	"fmt"
	"hash/crc32"
	"io"

	"github.com/klauspost/compress/flate"
)

const packSegmentBytes = 1 << 20

// packWriter writes the entries of an archive as one gzip member that can be
// decoded from the start of every segment. It holds one segment.
type packWriter struct {
	w        io.Writer
	written  int64
	deflate  *flate.Writer
	segments *segmentTable

	pending []byte
	logical int64 // where pending starts
	crc     uint32
}

func newPackWriter(w io.Writer, segments *segmentTable) (*packWriter, error) {
	p := &packWriter{w: w, segments: segments, pending: make([]byte, 0, packSegmentBytes)}
	var err error
	if p.deflate, err = flate.NewWriter(writerFunc(p.writeOut), flate.DefaultCompression); err != nil {
		return nil, err
	}
	_, err = p.writeOut(gzipMemberHeader)
	return p, err
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(b []byte) (int, error) { return f(b) }

func (p *packWriter) writeOut(b []byte) (int, error) {
	if limit := p.segments.caps.packBytes; p.written+int64(len(b)) > limit {
		return 0, fmt.Errorf("%w: a pack of more than %d bytes", errNotIndexable, limit)
	}
	n, err := p.w.Write(b)
	p.written += int64(n)
	return n, err
}

func (p *packWriter) offset() int64 { return p.logical + int64(len(p.pending)) }

func (p *packWriter) Write(b []byte) (int, error) {
	n := 0
	for n < len(b) {
		taken := copy(p.pending[len(p.pending):cap(p.pending)], b[n:])
		p.pending = p.pending[:len(p.pending)+taken]
		n += taken
		if len(p.pending) == cap(p.pending) {
			if err := p.endSegment(); err != nil {
				return n, err
			}
		}
	}
	return n, nil
}

// endSegment writes pending as deflate blocks that end on a byte boundary and
// refer to nothing before them.
func (p *packWriter) endSegment() error {
	if len(p.pending) == 0 {
		return nil
	}
	start := p.written
	p.deflate.Reset(writerFunc(p.writeOut))
	if _, err := p.deflate.Write(p.pending); err != nil {
		return err
	}
	if err := p.deflate.Flush(); err != nil {
		return err
	}
	if err := p.segments.add(segment{
		logical:    p.logical,
		logicalLen: int64(len(p.pending)),
		data:       start,
		dataLen:    p.written - start,
		crc:        crc32.ChecksumIEEE(p.pending),
	}); err != nil {
		return err
	}
	p.crc = crc32.Update(p.crc, crc32.IEEETable, p.pending)
	p.logical += int64(len(p.pending))
	p.pending = p.pending[:0]
	return nil
}

func (p *packWriter) finish() error {
	if err := p.endSegment(); err != nil {
		return err
	}
	const emptyFinalBlock = "\x03\x00"
	if _, err := p.writeOut([]byte(emptyFinalBlock)); err != nil {
		return err
	}
	_, err := p.writeOut(gzipTrailer(p.crc, p.logical))
	return err
}
