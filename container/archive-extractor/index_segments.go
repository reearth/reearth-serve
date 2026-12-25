package main

import (
	"hash/crc32"
)

const gzipSegmentBytes = 4 << 20

// A read decodes the whole segments it touches, so its cost follows their
// compressed bytes and their number, not only the bytes it returns. Tiny gzip
// members and empty deflate blocks cost much and give little. A segment
// therefore ends once its data is maxBlockWaste more than it decodes to, and no
// run of segments may cost more than twice what it decodes to and
// maxSegmentWaste.
const (
	segmentCost     = 2 << 10 // what it takes to start decoding one, as bytes of data
	maxBlockWaste   = 1 << 20
	maxSegmentWaste = 4 << 20
)

// gzipSegments cuts a tar.gz at block boundaries into segments that each decode
// to gzipSegmentBytes or a little more, or to less when much of their data
// decodes to nothing. A segment that decodes to nothing is left out.
type gzipSegments struct {
	table   *segmentTable
	logical int64
	current segment
	lowest  int64 // the least waste before any segment so far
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
	n := int64(g.table.len())
	waste := func(segments, data, logical int64) int64 { return segments*segmentCost + data - 2*logical }
	before := waste(n, g.current.data, g.current.logical)
	if n == 0 || before < g.lowest {
		g.lowest = before
	}
	if waste(n+1, dataEnd, g.logical)-g.lowest > maxSegmentWaste {
		return errSegmentsWasteful
	}
	return g.table.add(g.current)
}

func (g *gzipSegments) memberStart(dataOffset int64) error {
	g.start(dataOffset*8, nil)
	return nil
}

func (g *gzipSegments) blockStart(bitOffset int64, window []byte) error {
	data := bitOffset/8 - g.current.data
	if g.current.logicalLen < gzipSegmentBytes && data < g.current.logicalLen+maxBlockWaste {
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
