package main

import (
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
	"math/bits"
	"sync"
)

const (
	deflateWindow   = 32 << 10
	maxMatch        = 258
	inflateInBytes  = 64 << 10
	inflateOutBytes = deflateWindow + 128<<10
	maxGzipString   = 512 // compress/gzip refuses a longer name or comment

	maxCodeBits  = 15
	fastCodeBits = 10
	maxLitCodes  = 286
	maxDistCodes = 30
	// The longest length code, its extra bits, and the same for the distance.
	maxSymbolBits = 15 + 5 + 15 + 13
)

var (
	errGzipHeader   = errors.New("gzip: invalid header")
	errGzipChecksum = errors.New("gzip: member does not match its checksum or length")
	errDeflate      = errors.New("deflate: invalid data")
)

// gzipMarks receives the places in a gzip file where decoding can start again.
// An error stops the stream.
type gzipMarks interface {
	memberStart(dataOffset int64) error
	// blockStart is called for every block but the first of a member. The
	// window is what the member's earlier blocks decoded to, at most 32 KiB,
	// and is valid during the call only.
	blockStart(bitOffset int64, window []byte) error
	decoded(p []byte) error
	memberEnd(dataEnd int64) error
}

type inflateState int

const (
	atMember inflateState = iota
	atBlock
	inStored
	inCodes
	atTrailer
)

// gzipStream decodes a gzip file of any number of members, as compress/gzip
// does, and reports block boundaries, which compress/gzip does not expose.
type gzipStream struct {
	src    io.Reader
	srcErr error
	marks  gzipMarks

	in      []byte
	inPos   int
	inEnd   int
	inStart int64 // offset of in[0] in the file

	// The low nbits bits of bitBuf are read from in and not used yet. Higher
	// bits may already hold the bits that follow them.
	bitBuf uint64
	nbits  uint

	out    []byte
	outPos int // first byte not returned yet
	outEnd int

	state       inflateState
	members     int
	finalBlock  bool
	blocks      bool // the member had a block before this one
	storedLeft  int
	lit, dist   *huffman
	dynLit      huffman
	dynDist     huffman
	memberSize  int64
	memberCRC   uint32
	headerCRC   uint32
	err         error
	codeLengths [maxLitCodes + maxDistCodes]uint8
}

func newGzipStream(src io.Reader, marks gzipMarks) *gzipStream {
	return &gzipStream{
		src:   src,
		marks: marks,
		in:    make([]byte, inflateInBytes),
		out:   make([]byte, inflateOutBytes),
	}
}

func (z *gzipStream) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for z.outPos == z.outEnd {
		if z.err != nil {
			return 0, z.err
		}
		z.err = z.step()
	}
	n := copy(p, z.out[z.outPos:z.outEnd])
	z.outPos += n
	return n, nil
}

// step decodes up to the next block boundary or until out is full. All output
// has been returned when it is called.
func (z *gzipStream) step() error {
	if len(z.out)-z.outEnd < len(z.out)/2 {
		z.outEnd = copy(z.out, z.out[z.outEnd-deflateWindow:z.outEnd])
		z.outPos = z.outEnd
	}
	switch z.state {
	case atMember:
		return z.startMember()
	case atBlock:
		return z.startBlock()
	case atTrailer:
		return z.endMember()
	}

	start := z.outEnd
	var err error
	if z.state == inStored {
		err = z.copyStored()
	} else {
		err = z.decodeCodes()
	}
	decoded := z.out[start:z.outEnd]
	z.memberSize += int64(len(decoded))
	z.memberCRC = crc32.Update(z.memberCRC, crc32.IEEETable, decoded)
	if err != nil {
		return err
	}
	return z.marks.decoded(decoded)
}

func (z *gzipStream) startMember() error {
	z.headerCRC = 0
	var fixed [10]byte
	for i := range fixed {
		b, err := z.headerByte()
		if err != nil {
			if i == 0 && z.members > 0 && err == io.ErrUnexpectedEOF {
				return io.EOF
			}
			return err
		}
		fixed[i] = b
	}
	if fixed[0] != 0x1f || fixed[1] != 0x8b || fixed[2] != 8 {
		return errGzipHeader
	}
	const hasCRC, hasExtra, hasName, hasComment = 1 << 1, 1 << 2, 1 << 3, 1 << 4
	flags := fixed[3]
	if flags&hasExtra != 0 {
		length, err := z.headerUint16()
		if err != nil {
			return err
		}
		for range length {
			if _, err := z.headerByte(); err != nil {
				return err
			}
		}
	}
	for _, flag := range []byte{hasName, hasComment} {
		if flags&flag != 0 {
			if err := z.skipHeaderString(); err != nil {
				return err
			}
		}
	}
	if flags&hasCRC != 0 {
		want := uint16(z.headerCRC)
		got, err := z.headerUint16()
		if err != nil {
			return err
		}
		if got != want {
			return errGzipHeader
		}
	}
	z.members++
	z.memberSize, z.memberCRC, z.blocks = 0, 0, false
	z.state = atBlock
	return z.marks.memberStart(z.bitOffset() / 8)
}

func (z *gzipStream) headerByte() (byte, error) {
	b, err := z.takeByte()
	if err == nil {
		z.headerCRC = crc32.Update(z.headerCRC, crc32.IEEETable, []byte{b})
	}
	return b, err
}

func (z *gzipStream) headerUint16() (uint16, error) {
	lo, err := z.headerByte()
	if err != nil {
		return 0, err
	}
	hi, err := z.headerByte()
	return uint16(lo) | uint16(hi)<<8, err
}

func (z *gzipStream) skipHeaderString() error {
	for range maxGzipString {
		b, err := z.headerByte()
		if err != nil || b == 0 {
			return err
		}
	}
	return errGzipHeader
}

func (z *gzipStream) endMember() error {
	z.dropBits(z.nbits % 8)
	if err := z.marks.memberEnd(z.bitOffset() / 8); err != nil {
		return err
	}
	var trailer [gzipTrailerSize]byte
	for i := range trailer {
		b, err := z.takeByte()
		if err != nil {
			return err
		}
		trailer[i] = b
	}
	if binary.LittleEndian.Uint32(trailer[:4]) != z.memberCRC || binary.LittleEndian.Uint32(trailer[4:]) != uint32(z.memberSize) {
		return errGzipChecksum
	}
	z.state = atMember
	return nil
}

func (z *gzipStream) startBlock() error {
	if z.blocks {
		window := z.out[z.outEnd-int(min(z.memberSize, deflateWindow)) : z.outEnd]
		if err := z.marks.blockStart(z.bitOffset(), window); err != nil {
			return err
		}
	}
	z.blocks = true
	header, err := z.takeBits(3)
	if err != nil {
		return err
	}
	z.finalBlock = header&1 != 0
	switch header >> 1 {
	case 0:
		return z.startStored()
	case 1:
		z.lit, z.dist = fixedCodes()
	case 2:
		if err := z.readDynamicCodes(); err != nil {
			return err
		}
	default:
		return errDeflate
	}
	z.state = inCodes
	return nil
}

func (z *gzipStream) endBlock() {
	z.state = atBlock
	if z.finalBlock {
		z.state = atTrailer
	}
}

func (z *gzipStream) startStored() error {
	z.dropBits(z.nbits % 8)
	lengths, err := z.takeBits(32)
	if err != nil {
		return err
	}
	if uint16(lengths) != ^uint16(lengths>>16) {
		return errDeflate
	}
	z.storedLeft = int(uint16(lengths))
	z.state = inStored
	return nil
}

func (z *gzipStream) copyStored() error {
	for z.storedLeft > 0 && z.outEnd < len(z.out) {
		if z.nbits > 0 {
			z.out[z.outEnd] = byte(z.bitBuf)
			z.dropBits(8)
			z.outEnd++
			z.storedLeft--
			continue
		}
		if z.inPos == z.inEnd && !z.load() {
			return z.endOfInput()
		}
		n := copy(z.out[z.outEnd:min(len(z.out), z.outEnd+z.storedLeft)], z.in[z.inPos:z.inEnd])
		z.inPos += n
		z.outEnd += n
		z.storedLeft -= n
	}
	if z.storedLeft == 0 {
		z.endBlock()
	}
	return nil
}

var codeLengthOrder = [...]uint8{16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15}

func (z *gzipStream) readDynamicCodes() error {
	counts, err := z.takeBits(14)
	if err != nil {
		return err
	}
	litCodes := int(counts&31) + 257
	distCodes := int(counts>>5&31) + 1
	lengthCodes := int(counts>>10) + 4
	if litCodes > maxLitCodes || distCodes > maxDistCodes {
		return errDeflate
	}

	var ordered [len(codeLengthOrder)]uint8
	for _, symbol := range codeLengthOrder[:lengthCodes] {
		length, err := z.takeBits(3)
		if err != nil {
			return err
		}
		ordered[symbol] = uint8(length)
	}
	if !z.dynLit.init(ordered[:]) {
		return errDeflate
	}

	lengths := z.codeLengths[:litCodes+distCodes]
	for i := 0; i < len(lengths); {
		symbol, err := z.takeSymbol(&z.dynLit)
		if err != nil {
			return err
		}
		if symbol < 16 {
			lengths[i] = uint8(symbol)
			i++
			continue
		}
		var length uint8
		var extra uint
		repeat := 3
		switch symbol {
		case 16:
			if i == 0 {
				return errDeflate
			}
			length, extra = lengths[i-1], 2
		case 17:
			extra = 3
		default:
			repeat, extra = 11, 7
		}
		more, err := z.takeBits(extra)
		if err != nil {
			return err
		}
		repeat += int(more)
		if repeat > len(lengths)-i {
			return errDeflate
		}
		for range repeat {
			lengths[i] = length
			i++
		}
	}
	if !z.dynLit.init(lengths[:litCodes]) || !z.dynDist.init(lengths[litCodes:]) {
		return errDeflate
	}
	z.lit, z.dist = &z.dynLit, &z.dynDist
	return nil
}

var (
	lengthBase  = [...]uint16{3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258}
	lengthExtra = [...]uint8{0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0}
	distBase    = [maxDistCodes]uint16{1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577}
	distExtra   = [maxDistCodes]uint8{0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13}
)

func (z *gzipStream) decodeCodes() error {
	const endOfBlock = 256
	start := z.outEnd
	for len(z.out)-z.outEnd >= maxMatch {
		z.refill()
		symbol, err := z.takeSymbol(z.lit)
		if err != nil {
			return err
		}
		if symbol < endOfBlock {
			z.out[z.outEnd] = byte(symbol)
			z.outEnd++
			continue
		}
		if symbol == endOfBlock {
			z.endBlock()
			return nil
		}
		symbol -= endOfBlock + 1
		if symbol >= len(lengthBase) {
			return errDeflate
		}
		extra, err := z.takeBits(uint(lengthExtra[symbol]))
		if err != nil {
			return err
		}
		length := int(lengthBase[symbol]) + int(extra)

		if symbol, err = z.takeSymbol(z.dist); err != nil {
			return err
		}
		if symbol >= maxDistCodes {
			return errDeflate
		}
		if extra, err = z.takeBits(uint(distExtra[symbol])); err != nil {
			return err
		}
		distance := int(distBase[symbol]) + int(extra)
		if int64(distance) > z.memberSize+int64(z.outEnd-start) {
			return errDeflate
		}
		z.copyMatch(distance, length)
	}
	return nil
}

func (z *gzipStream) copyMatch(distance, length int) {
	end := z.outEnd + length
	from := z.outEnd - distance
	// A match may overlap its own output, so each pass copies what exists.
	for z.outEnd < end {
		z.outEnd += copy(z.out[z.outEnd:end], z.out[from:z.outEnd])
	}
}

func (z *gzipStream) bitOffset() int64 {
	return (z.inStart+int64(z.inPos))*8 - int64(z.nbits)
}

// load replaces in, which has been read to its end.
func (z *gzipStream) load() bool {
	if z.srcErr != nil {
		return false
	}
	z.inStart += int64(z.inEnd)
	z.inPos = 0
	z.inEnd, z.srcErr = io.ReadAtLeast(z.src, z.in, 1)
	return z.inEnd > 0
}

func (z *gzipStream) endOfInput() error {
	if z.srcErr != nil && z.srcErr != io.EOF {
		return z.srcErr
	}
	return io.ErrUnexpectedEOF
}

// refill adds as many bits as there are, up to at least maxSymbolBits.
func (z *gzipStream) refill() {
	if z.nbits >= maxSymbolBits {
		return
	}
	if z.inEnd-z.inPos >= 8 {
		z.bitBuf |= binary.LittleEndian.Uint64(z.in[z.inPos:]) << z.nbits
		z.inPos += int(63-z.nbits) / 8
		z.nbits |= 56
		return
	}
	for z.nbits <= 56 {
		if z.inPos == z.inEnd && !z.load() {
			return
		}
		z.bitBuf |= uint64(z.in[z.inPos]) << z.nbits
		z.inPos++
		z.nbits += 8
	}
}

func (z *gzipStream) dropBits(n uint) {
	z.bitBuf >>= n
	z.nbits -= n
	if z.nbits == 0 {
		z.bitBuf = 0
	}
}

func (z *gzipStream) takeBits(n uint) (uint32, error) {
	if z.nbits < n {
		z.refill()
		if z.nbits < n {
			return 0, z.endOfInput()
		}
	}
	v := uint32(z.bitBuf & (1<<n - 1))
	z.dropBits(n)
	return v, nil
}

func (z *gzipStream) takeByte() (byte, error) {
	b, err := z.takeBits(8)
	return byte(b), err
}

func (z *gzipStream) takeSymbol(h *huffman) (int, error) {
	if z.nbits < maxCodeBits {
		z.refill()
	}
	symbol, n := h.decode(z.bitBuf)
	if n > z.nbits {
		return 0, z.endOfInput()
	}
	if n == 0 {
		return 0, errDeflate
	}
	z.dropBits(n)
	return symbol, nil
}

// huffman decodes one canonical Huffman code. Codes of up to fastCodeBits bits
// are looked up at once, longer ones are followed bit by bit.
type huffman struct {
	fast    [1 << fastCodeBits]uint16 // symbol<<4 | code length, 0 for a longer or unused code
	count   [maxCodeBits + 1]uint16
	symbols [288]uint16 // in the order of their codes
}

// init accepts what compress/flate accepts: a complete code, a single one-bit
// code, or no code, which fails when it is used.
func (h *huffman) init(lengths []uint8) bool {
	h.fast = [1 << fastCodeBits]uint16{}
	h.count = [maxCodeBits + 1]uint16{}
	longest := 0
	for _, n := range lengths {
		if n > 0 {
			h.count[n]++
			longest = max(longest, int(n))
		}
	}
	if longest == 0 {
		return true
	}

	var nextCode, nextSymbol [maxCodeBits + 2]int
	for n := 1; n <= maxCodeBits; n++ {
		nextSymbol[n+1] = nextSymbol[n] + int(h.count[n])
		nextCode[n+1] = (nextCode[n] + int(h.count[n])) << 1
	}
	used := nextCode[longest] + int(h.count[longest])
	if used != 1<<longest && (used != 1 || longest != 1) {
		return false
	}

	for symbol, n := range lengths {
		if n == 0 {
			continue
		}
		code := nextCode[n]
		nextCode[n]++
		h.symbols[nextSymbol[n]] = uint16(symbol)
		nextSymbol[n]++
		if n > fastCodeBits {
			continue
		}
		first := int(bits.Reverse16(uint16(code)) >> (16 - n))
		for i := first; i < len(h.fast); i += 1 << n {
			h.fast[i] = uint16(symbol)<<4 | uint16(n)
		}
	}
	return true
}

// decode returns the symbol at the low end of b and the length of its code, or
// a length of 0 when no code matches.
func (h *huffman) decode(b uint64) (int, uint) {
	if f := h.fast[b&(1<<fastCodeBits-1)]; f != 0 {
		return int(f >> 4), uint(f & 15)
	}
	code, first, index := 0, 0, 0
	for n := uint(1); n <= maxCodeBits; n++ {
		code |= int(b & 1)
		b >>= 1
		count := int(h.count[n])
		if code < first+count {
			return int(h.symbols[index+code-first]), n
		}
		index += count
		first = (first + count) << 1
		code <<= 1
	}
	return 0, 0
}

var fixedCodes = sync.OnceValues(func() (*huffman, *huffman) {
	lengths := make([]uint8, 288)
	for i := range lengths {
		switch {
		case i < 144:
			lengths[i] = 8
		case i < 256:
			lengths[i] = 9
		case i < 280:
			lengths[i] = 7
		default:
			lengths[i] = 8
		}
	}
	lit, dist := new(huffman), new(huffman)
	lit.init(lengths)
	for i := range 32 {
		lengths[i] = 5
	}
	dist.init(lengths[:32])
	return lit, dist
})
