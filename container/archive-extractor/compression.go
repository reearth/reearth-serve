package main

import (
	"bufio"
	"compress/bzip2"
	"compress/gzip"
	"errors"
	"io"

	"github.com/klauspost/compress/zstd"
)

// tarCompression is how a tar stream is compressed.
type tarCompression struct {
	name string
	// open is nil for a tar that is not compressed.
	open func(r io.Reader, limits ExtractionLimits) (io.ReadCloser, error)
	// checkTail makes the extractor read past the end of the tar data, so that
	// damage only a final checksum shows is reported. Gzip archives never had
	// this check, and some that extract today have other data at the end.
	checkTail bool
}

var (
	uncompressed    = tarCompression{}
	gzipCompression = tarCompression{
		name: "gzip",
		open: func(r io.Reader, _ ExtractionLimits) (io.ReadCloser, error) { return gzip.NewReader(r) },
	}
	bzip2Compression = tarCompression{
		name: "bzip2",
		open: func(r io.Reader, _ ExtractionLimits) (io.ReadCloser, error) {
			return io.NopCloser(bzip2.NewReader(r)), nil
		},
		checkTail: true,
	}
	xzCompression = tarCompression{
		name: "xz",
		open: func(r io.Reader, limits ExtractionLimits) (io.ReadCloser, error) {
			return io.NopCloser(newXZReader(r, limits.MaxDecoderMemory)), nil
		},
		checkTail: true,
	}
	zstdCompression = tarCompression{name: "zstd", open: newZstdReader, checkTail: true}
)

// zstdReader reports a frame that needs too much memory as a refused archive.
type zstdReader struct {
	*zstd.Decoder
	maxMemory int64
}

// newZstdReader allows windows of half the memory limit. The decoder then has
// room for two windows and moves its data once per window. With room for little
// more than one it moves a whole window for every MiB.
func newZstdReader(r io.Reader, limits ExtractionLimits) (io.ReadCloser, error) {
	maxWindow := uint64(max(limits.MaxDecoderMemory/2, zstd.MinWindowSize))
	d, err := zstd.NewReader(bufio.NewReaderSize(r, decoderBufferSize),
		zstd.WithDecoderConcurrency(1),
		zstd.WithDecoderLowmem(false),
		zstd.WithDecoderMaxWindow(maxWindow),
		zstd.WithDecoderMaxMemory(maxWindow))
	if err != nil {
		return nil, err
	}
	return &zstdReader{Decoder: d, maxMemory: limits.MaxDecoderMemory}, nil
}

func (z *zstdReader) Read(p []byte) (int, error) {
	n, err := z.Decoder.Read(p)
	if errors.Is(err, zstd.ErrWindowSizeExceeded) || errors.Is(err, zstd.ErrDecoderSizeExceeded) {
		err = errDecoderMemory(z.maxMemory)
	}
	return n, err
}

func (z *zstdReader) Close() error {
	z.Decoder.Close()
	return nil
}
