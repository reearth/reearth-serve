package main

import (
	"bufio"
	"bytes"
	"compress/bzip2"
	"encoding/binary"
	"errors"
	"io"

	"github.com/klauspost/compress/flate"
	"github.com/ulikunitz/xz/lzma"
)

// sevenZipCodec is a compression method or filter of the 7z format.
type sevenZipCodec struct {
	name     string
	propSize int
	// dictionary returns the dictionary size that valid properties declare. It
	// is nil for a codec without one.
	dictionary func(props []byte) (int64, error)
	open       func(c sevenZipCoder, r io.Reader) (io.Reader, error)
}

var sevenZipCodecs = map[uint64]*sevenZipCodec{
	0x00: {name: "Copy", open: func(_ sevenZipCoder, r io.Reader) (io.Reader, error) { return r, nil }},
	0x03: {name: "Delta", propSize: 1, open: func(c sevenZipCoder, r io.Reader) (io.Reader, error) {
		return newDeltaReader(r, c.props[0]), nil
	}},
	0x21: {name: "LZMA2", propSize: 1, dictionary: lzma2Dictionary, open: openSevenZipLZMA2},

	0x030101:   {name: "LZMA", propSize: 5, dictionary: lzmaDictionary, open: openSevenZipLZMA},
	0x03030103: {name: "BCJ", open: func(_ sevenZipCoder, r io.Reader) (io.Reader, error) { return newX86Reader(r, 0), nil }},
	0x040108:   {name: "Deflate", open: func(_ sevenZipCoder, r io.Reader) (io.Reader, error) { return flate.NewReader(r), nil }},
	0x040202:   {name: "BZip2", open: func(_ sevenZipCoder, r io.Reader) (io.Reader, error) { return bzip2.NewReader(r), nil }},
}

// unsupportedSevenZipCodecs names the methods a refusal can explain.
var unsupportedSevenZipCodecs = map[uint64]string{
	0x05:       "PPC filter",
	0x06:       "IA64 filter",
	0x07:       "ARM filter",
	0x08:       "ARMT filter",
	0x09:       "SPARC filter",
	0x0a:       "ARM64 filter",
	0x0b:       "RISCV filter",
	0x0303011b: "BCJ2 filter",
	0x03030205: "PPC filter",
	0x03030401: "IA64 filter",
	0x03030501: "ARM filter",
	0x03030701: "ARMT filter",
	0x03030805: "SPARC filter",
	0x030401:   "PPMd",
	0x040109:   "Deflate64",
	0x06f10701: "encryption",
}

func lzmaDictionary(props []byte) (int64, error) {
	if _, err := lzma.PropertiesForCode(props[0]); err != nil {
		return 0, err
	}
	return int64(binary.LittleEndian.Uint32(props[1:])), nil
}

func lzma2Dictionary(props []byte) (int64, error) {
	return lzma.DecodeDictCap(props[0])
}

// openSevenZipLZMA puts the header of the .lzma format before the data, which
// is how the library takes the properties.
func openSevenZipLZMA(c sevenZipCoder, r io.Reader) (io.Reader, error) {
	header := make([]byte, 0, lzma.HeaderLen)
	header = append(header, c.props[0])
	header = binary.LittleEndian.AppendUint32(header, uint32(c.dictionary))
	header = binary.LittleEndian.AppendUint64(header, uint64(c.size))
	in := bufio.NewReaderSize(io.MultiReader(bytes.NewReader(header), r), decoderBufferSize)
	return lzma.ReaderConfig{DictCap: int(c.dictionary)}.NewReader(in)
}

func openSevenZipLZMA2(c sevenZipCoder, r io.Reader) (io.Reader, error) {
	in := bufio.NewReaderSize(r, decoderBufferSize)
	return lzma.Reader2Config{DictCap: int(c.dictionary)}.NewReader2(in)
}

// exactReader returns size bytes of r and fails when r has fewer.
type exactReader struct {
	r    io.Reader
	left int64
}

func (e *exactReader) Read(p []byte) (int, error) {
	if e.left == 0 {
		return 0, io.EOF
	}
	n, err := e.r.Read(p[:min(int64(len(p)), e.left)])
	e.left -= int64(n)
	if e.left == 0 {
		return n, nil
	}
	if errors.Is(err, io.EOF) {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}
