package main

import (
	"bytes"
	"io"
)

// Data cut into tiny DEFLATE blocks is slow to decode. Compressors
// make blocks of several KiB, and of 600 bytes with the least memory. Smaller
// ones come from programs that flush after each line they write (ADR-011).
const (
	minBlockBytes   = 256
	freeSmallBlocks = 1 << 10
)

// deflateBlocks counts the blocks of a DEFLATE stream and notes where it ends.
type deflateBlocks struct {
	count int64
	end   int64
}

// newDeflateReader decodes one DEFLATE stream and ignores what follows it. The
// counts are complete when it has returned io.EOF.
func newDeflateReader(r io.Reader) (io.Reader, *deflateBlocks) {
	blocks := &deflateBlocks{}
	return newGzipStream(io.MultiReader(bytes.NewReader(gzipMemberHeader), r), blocks), blocks
}

// wasteful is whether blocks are so small that the data should be compressed again.
func (d *deflateBlocks) wasteful(decoded int64) bool {
	return d.count > freeSmallBlocks+decoded/minBlockBytes
}

func (d *deflateBlocks) memberStart(int64) error {
	d.count++
	return nil
}

func (d *deflateBlocks) blockStart(int64, []byte) error {
	d.count++
	return nil
}

func (d *deflateBlocks) decoded([]byte) error { return nil }

func (d *deflateBlocks) memberEnd(dataEnd int64) error {
	d.end = dataEnd - int64(len(gzipMemberHeader))
	return io.EOF
}
