package main

import (
	"hash/crc32"
)

const gzipSegmentBytes = 4 << 20

// gzipSegments cuts a tar.gz at block boundaries into segments that each decode
// to gzipSegmentBytes or a little more. A segment that decodes to nothing is
// left out.
type gzipSegments struct {
	table   *segmentTable
	logical int64
	current segment
}

func (g *gzipSegments) start(bitOffset int64, window []byte) {
	g.current = segment{
		logical: g.logical,
		data:    bitOffset / 8,
		bit:     uint8(bitOffset % 8),
		window:  append(g.current.window[:0], window...),
	}
}

func (g *gzipSegments) end(dataEnd int64) error {
	if g.current.logicalLen == 0 {
		return nil
	}
	g.current.dataLen = dataEnd - g.current.data
	return g.table.add(g.current)
}

func (g *gzipSegments) memberStart(dataOffset int64) error {
	g.start(dataOffset*8, nil)
	return nil
}

func (g *gzipSegments) blockStart(bitOffset int64, window []byte) error {
	if g.current.logicalLen < gzipSegmentBytes {
		return nil
	}
	if err := g.end((bitOffset + 7) / 8); err != nil {
		return err
	}
	g.start(bitOffset, window)
	return nil
}

func (g *gzipSegments) decoded(p []byte) error {
	g.logical += int64(len(p))
	g.current.logicalLen += int64(len(p))
	g.current.crc = crc32.Update(g.current.crc, crc32.IEEETable, p)
	if g.current.logicalLen > g.table.caps.segmentBytes {
		return errSegmentTooLong
	}
	return nil
}

func (g *gzipSegments) memberEnd(dataEnd int64) error {
	g.current.endsMember = true
	return g.end(dataEnd)
}
