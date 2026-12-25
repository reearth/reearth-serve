package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"hash"
	"hash/crc32"
	"hash/crc64"
	"io"

	"github.com/ulikunitz/xz/lzma"
)

// The xz container is parsed here, and only its LZMA2 data is left to the
// library: the library keeps a record of every block until the stream ends, so
// a stream of many tiny blocks would use memory without bound. The format is
// described in https://tukaani.org/xz/xz-file-format.txt.

var (
	xzHeaderMagic = []byte{0xfd, '7', 'z', 'X', 'Z', 0}
	xzFooterMagic = []byte{'Y', 'Z'}
)

const (
	xzHeaderSize = 12
	xzFooterSize = 12

	xzFilterDelta = 0x03
	xzFilterX86   = 0x04
	xzFilterLZMA2 = 0x21
)

var xzChecks = map[byte]func() hash.Hash{
	0x00: nil,
	0x01: func() hash.Hash { return littleEndianSum{crc32.NewIEEE()} },
	0x04: func() hash.Hash { return littleEndianSum{crc64.New(crc64.MakeTable(crc64.ECMA))} },
	0x0a: sha256.New,
}

// littleEndianSum reverses a checksum that hash/crc32 and hash/crc64 append in
// big endian order.
type littleEndianSum struct{ hash.Hash }

func (h littleEndianSum) Sum(b []byte) []byte {
	sum := h.Hash.Sum(b)
	for i, j := len(b), len(sum)-1; i < j; i, j = i+1, j-1 {
		sum[i], sum[j] = sum[j], sum[i]
	}
	return sum
}

func xzCorrupt(format string, args ...any) error {
	return fmt.Errorf("xz: "+format, args...)
}

// xzReader decodes a sequence of xz streams.
type xzReader struct {
	in        *countingReader
	maxMemory int64
	streams   int
	newCheck  func() hash.Hash
	flags     [2]byte
	blocks    xzBlockList
	block     *xzBlock
	err       error
}

func newXZReader(r io.Reader, maxMemory int64) *xzReader {
	return &xzReader{
		in:        &countingReader{r: bufio.NewReaderSize(r, decoderBufferSize)},
		maxMemory: maxMemory,
	}
}

func (x *xzReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for x.err == nil {
		if x.block == nil {
			x.err = x.nextBlock()
			continue
		}
		n, err := x.block.Read(p)
		if err == io.EOF {
			err = x.endBlock()
		}
		x.err = err
		if n > 0 {
			return n, nil
		}
	}
	return 0, x.err
}

// nextBlock opens the next block, reading any stream headers, indexes and
// padding before it. It returns io.EOF after the last stream.
func (x *xzReader) nextBlock() error {
	if x.blocks.hash == nil {
		if err := x.startStream(); err != nil {
			return err
		}
	}
	size, err := x.in.ReadByte()
	if err != nil {
		return unexpectedEOF(err)
	}
	if size == 0 {
		if err := x.endStream(); err != nil {
			return err
		}
		x.blocks = xzBlockList{}
		return nil
	}
	x.block, err = x.openBlock(size)
	return err
}

func (x *xzReader) startStream() error {
	var header [xzHeaderSize]byte
	for {
		_, err := io.ReadFull(x.in, header[:4])
		if err == io.EOF && x.streams > 0 {
			return io.EOF
		}
		if err != nil {
			return unexpectedEOF(err)
		}
		if x.streams == 0 || header[0]|header[1]|header[2]|header[3] != 0 {
			break
		}
	}
	if _, err := io.ReadFull(x.in, header[4:]); err != nil {
		return unexpectedEOF(err)
	}
	if !bytes.Equal(header[:6], xzHeaderMagic) {
		return xzCorrupt("no stream header")
	}
	flags := header[6:8]
	if crc32.ChecksumIEEE(flags) != binary.LittleEndian.Uint32(header[8:]) {
		return xzCorrupt("stream header checksum mismatch")
	}
	newCheck, ok := xzChecks[flags[1]]
	if flags[0] != 0 || !ok {
		return fmt.Errorf("%w: xz stream flags %x", errArchiveUnsupported, flags)
	}
	x.flags = [2]byte(flags)
	x.newCheck = newCheck
	x.blocks = xzBlockList{hash: sha256.New()}
	x.streams++
	return nil
}

// endStream checks the index, whose first byte has been read, and the footer.
func (x *xzReader) endStream() error {
	start := x.in.n - 1
	sum := crc32.NewIEEE()
	_, _ = sum.Write([]byte{0})
	x.in.sum = sum
	defer func() { x.in.sum = nil }()

	count, err := readXZNumber(x.in)
	if err != nil {
		return err
	}
	if count != x.blocks.count {
		return xzCorrupt("index lists %d blocks, stream has %d", count, x.blocks.count)
	}
	listed := xzBlockList{hash: sha256.New()}
	for range count {
		unpadded, err := readXZNumber(x.in)
		if err != nil {
			return err
		}
		uncompressed, err := readXZNumber(x.in)
		if err != nil {
			return err
		}
		listed.add(unpadded, uncompressed)
	}
	if !bytes.Equal(listed.hash.Sum(nil), x.blocks.hash.Sum(nil)) {
		return xzCorrupt("index does not match the blocks")
	}
	if err := x.readPadding(start); err != nil {
		return err
	}
	x.in.sum = nil
	indexSize := x.in.n - start + 4

	var tail [4 + xzFooterSize]byte
	if _, err := io.ReadFull(x.in, tail[:]); err != nil {
		return unexpectedEOF(err)
	}
	footer := tail[4:]
	switch {
	case binary.LittleEndian.Uint32(tail[:]) != sum.Sum32():
		return xzCorrupt("index checksum mismatch")
	case !bytes.Equal(footer[10:], xzFooterMagic),
		binary.LittleEndian.Uint32(footer) != crc32.ChecksumIEEE(footer[4:10]),
		[2]byte(footer[8:10]) != x.flags,
		(int64(binary.LittleEndian.Uint32(footer[4:]))+1)*4 != indexSize:
		return xzCorrupt("invalid stream footer")
	}
	return nil
}

// readPadding reads the zero bytes that align what began at start.
func (x *xzReader) readPadding(start int64) error {
	for (x.in.n-start)%4 != 0 {
		b, err := x.in.ReadByte()
		if err != nil {
			return unexpectedEOF(err)
		}
		if b != 0 {
			return xzCorrupt("nonzero padding")
		}
	}
	return nil
}

// xzBlockList stands for the sizes of a stream's blocks, in constant memory.
type xzBlockList struct {
	count uint64
	hash  hash.Hash
}

func (l *xzBlockList) add(unpadded, uncompressed uint64) {
	l.count++
	var record [16]byte
	binary.LittleEndian.PutUint64(record[:], unpadded)
	binary.LittleEndian.PutUint64(record[8:], uncompressed)
	_, _ = l.hash.Write(record[:])
}

type xzBlock struct {
	r          io.Reader
	check      hash.Hash
	headerSize int64
	dataStart  int64
	// The sizes the header declares, or -1.
	compressed   int64
	uncompressed int64
	read         int64
}

func (x *xzReader) openBlock(sizeByte byte) (*xzBlock, error) {
	header := make([]byte, (int(sizeByte)+1)*4)
	header[0] = sizeByte
	if _, err := io.ReadFull(x.in, header[1:]); err != nil {
		return nil, unexpectedEOF(err)
	}
	fields, sum := header[1:len(header)-4], header[len(header)-4:]
	if crc32.ChecksumIEEE(header[:len(header)-4]) != binary.LittleEndian.Uint32(sum) {
		return nil, xzCorrupt("block header checksum mismatch")
	}
	r := bytes.NewReader(fields)
	flags, _ := r.ReadByte()
	if flags&0x3c != 0 {
		return nil, fmt.Errorf("%w: xz block flags %#x", errArchiveUnsupported, flags)
	}

	b := &xzBlock{headerSize: int64(len(header)), compressed: -1, uncompressed: -1}
	for _, f := range []struct {
		present byte
		size    *int64
	}{{0x40, &b.compressed}, {0x80, &b.uncompressed}} {
		if flags&f.present == 0 {
			continue
		}
		n, err := readXZNumber(r)
		if err != nil {
			return nil, err
		}
		*f.size = int64(n)
	}

	b.dataStart = x.in.n
	filters := int(flags&3) + 1
	var undo []func(io.Reader) io.Reader
	for i := range filters {
		id, props, err := readXZFilter(r)
		if err != nil {
			return nil, err
		}
		last := i == filters-1
		switch {
		case last && id == xzFilterLZMA2 && len(props) == 1:
			b.r, err = x.openLZMA2(props[0], b.uncompressed)
			if err != nil {
				return nil, err
			}
		case !last && id == xzFilterDelta && len(props) == 1:
			undo = append(undo, func(r io.Reader) io.Reader { return newDeltaReader(r, props[0]) })
		case !last && id == xzFilterX86 && (len(props) == 0 || len(props) == 4):
			var position uint32
			if len(props) == 4 {
				position = binary.LittleEndian.Uint32(props)
			}
			undo = append(undo, func(r io.Reader) io.Reader { return newX86Reader(r, position) })
		default:
			return nil, fmt.Errorf("%w: xz filter %#x", errArchiveUnsupported, id)
		}
	}
	for r.Len() > 0 {
		if c, _ := r.ReadByte(); c != 0 {
			return nil, xzCorrupt("nonzero padding")
		}
	}
	for i := len(undo) - 1; i >= 0; i-- {
		b.r = undo[i](b.r)
	}
	if x.newCheck != nil {
		b.check = x.newCheck()
	}
	return b, nil
}

func readXZFilter(r *bytes.Reader) (id uint64, props []byte, err error) {
	if id, err = readXZNumber(r); err != nil {
		return 0, nil, err
	}
	size, err := readXZNumber(r)
	if err != nil {
		return 0, nil, err
	}
	if size > uint64(r.Len()) {
		return 0, nil, xzCorrupt("filter properties are cut short")
	}
	props = make([]byte, size)
	_, err = io.ReadFull(r, props)
	return id, props, err
}

func (x *xzReader) openLZMA2(dictCode byte, uncompressed int64) (io.Reader, error) {
	declared, err := lzma.DecodeDictCap(dictCode)
	if err != nil {
		return nil, xzCorrupt("invalid dictionary size")
	}
	dict := usableDictionary(declared, uncompressed)
	if dict > x.maxMemory {
		return nil, errDecoderMemory(x.maxMemory)
	}
	return lzma.Reader2Config{DictCap: int(dict)}.NewReader2(x.in)
}

func (b *xzBlock) Read(p []byte) (int, error) {
	n, err := b.r.Read(p)
	b.read += int64(n)
	if b.uncompressed >= 0 && b.read > b.uncompressed {
		return 0, xzCorrupt("block is larger than declared")
	}
	if b.check != nil {
		_, _ = b.check.Write(p[:n])
	}
	return n, err
}

func (x *xzReader) endBlock() error {
	b := x.block
	x.block = nil
	compressed := x.in.n - b.dataStart
	if (b.compressed >= 0 && b.compressed != compressed) || (b.uncompressed >= 0 && b.uncompressed != b.read) {
		return xzCorrupt("block sizes differ from the declared ones")
	}
	if err := x.readPadding(b.dataStart); err != nil {
		return err
	}
	checkSize := 0
	if b.check != nil {
		checkSize = b.check.Size()
		stored := make([]byte, checkSize)
		if _, err := io.ReadFull(x.in, stored); err != nil {
			return unexpectedEOF(err)
		}
		if !bytes.Equal(stored, b.check.Sum(nil)) {
			return xzCorrupt("block checksum mismatch")
		}
	}
	x.blocks.add(uint64(b.headerSize+compressed)+uint64(checkSize), uint64(b.read))
	return nil
}

// readXZNumber reads a variable-length integer of at most 63 bits.
func readXZNumber(r io.ByteReader) (uint64, error) {
	var n uint64
	for shift := 0; shift < 63; shift += 7 {
		b, err := r.ReadByte()
		if err != nil {
			return 0, unexpectedEOF(err)
		}
		n |= uint64(b&0x7f) << shift
		if b&0x80 == 0 {
			if b == 0 && shift > 0 {
				break
			}
			return n, nil
		}
	}
	return 0, xzCorrupt("invalid integer")
}

// countingReader counts the bytes read and adds them to sum if it is set.
type countingReader struct {
	r   *bufio.Reader
	n   int64
	sum hash.Hash
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	if c.sum != nil {
		_, _ = c.sum.Write(p[:n])
	}
	return n, err
}

func (c *countingReader) ReadByte() (byte, error) {
	b, err := c.r.ReadByte()
	if err != nil {
		return 0, err
	}
	c.n++
	if c.sum != nil {
		_, _ = c.sum.Write([]byte{b})
	}
	return b, nil
}

// usableDictionary is the part of a declared LZMA dictionary that data of the
// given size can refer to. A negative size means that it is not known.
func usableDictionary(declared, size int64) int64 {
	if size >= 0 {
		declared = min(declared, size)
	}
	return max(declared, lzma.MinDictCap)
}

func unexpectedEOF(err error) error {
	if errors.Is(err, io.EOF) {
		return io.ErrUnexpectedEOF
	}
	return err
}
