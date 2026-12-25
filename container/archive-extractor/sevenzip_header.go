package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"math/bits"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// The 7z header is described in DOC/7zFormat.txt of the 7-Zip sources.
const (
	sevenZipEnd             = 0x00
	sevenZipHeaderID        = 0x01
	sevenZipArchiveProps    = 0x02
	sevenZipMainStreams     = 0x04
	sevenZipFilesInfo       = 0x05
	sevenZipPackInfo        = 0x06
	sevenZipUnpackInfo      = 0x07
	sevenZipSubStreams      = 0x08
	sevenZipSize            = 0x09
	sevenZipCRC             = 0x0a
	sevenZipFolderID        = 0x0b
	sevenZipUnpackSizes     = 0x0c
	sevenZipStreamCounts    = 0x0d
	sevenZipEmptyStream     = 0x0e
	sevenZipEmptyFile       = 0x0f
	sevenZipAnti            = 0x10
	sevenZipNames           = 0x11
	sevenZipEncodedHeaderID = 0x17
)

const (
	// maxSevenZipHeader leaves a million entries about 120 UTF-16 units of name
	// each.
	maxSevenZipHeader = 256 << 20
	// maxSevenZipCoders bounds the decoders open at one time. A usual archive
	// chains a filter and a compression method.
	maxSevenZipCoders = 8
	// codersPerSevenZipFile bounds the coders of a header with many folders. A
	// folder of one file has a compressor and at most one filter.
	codersPerSevenZipFile = 2
	// maxSevenZipName is the longest path Windows accepts, in UTF-16 units.
	maxSevenZipName = 32767
)

func sevenZipCorrupt(format string, args ...any) error {
	return fmt.Errorf("invalid 7z header: "+format, args...)
}

var errSevenZipShort = sevenZipCorrupt("unexpected end")

// sevenZipHeader is a checked archive header. The bit vectors and names point
// into the header's bytes.
type sevenZipHeader struct {
	folders []sevenZipFolder
	streams []sevenZipStream

	files       int
	emptyStream bitVector
	emptyFile   bitVector
	anti        bitVector
	names       []byte
}

// sevenZipFolder is one compressed stream, which holds the data of several
// files back to back.
type sevenZipFolder struct {
	offset      int64 // from the start of the archive
	packed      int64
	coders      []sevenZipCoder // in decoding order
	firstStream int
	streams     int
}

func (f *sevenZipFolder) size() int64 { return f.coders[len(f.coders)-1].size }

type sevenZipCoder struct {
	codec      *sevenZipCodec
	props      []byte
	size       int64 // of the output
	dictionary int64
}

// sevenZipStream is the data of one file.
type sevenZipStream struct {
	size     int64
	checksum optionalCRC
}

type optionalCRC struct {
	sum     uint32
	defined bool
}

func (c optionalCRC) matches(sum uint32) bool { return !c.defined || c.sum == sum }

type sevenZipFile struct {
	index       int
	path        string
	isDirectory bool
	stream      int // -1 for a file without data
}

// bitVector is read from the most significant bit of each byte.
type bitVector []byte

func (v bitVector) get(i int) bool { return v != nil && v[i/8]&(0x80>>(i%8)) != 0 }

// check requires v to be absent or to have exactly n bits.
func (v bitVector) check(n int) error {
	if v != nil && len(v) != (n+7)/8 {
		return sevenZipCorrupt("a file property has %d bytes for %d files", len(v), n)
	}
	return nil
}

func (v bitVector) count(n int) int {
	if v == nil {
		return 0
	}
	total := 0
	for _, b := range v[:n/8] {
		total += bits.OnesCount8(b)
	}
	if n%8 != 0 {
		total += bits.OnesCount8(v[n/8] >> (8 - n%8))
	}
	return total
}

// sevenZipParser reads a header front to back. Every count is checked against
// the bytes that are left before anything is allocated for it.
type sevenZipParser struct {
	b           []byte
	archiveSize int64
	limits      ExtractionLimits
	coders      int
}

func (p *sevenZipParser) take(n uint64) ([]byte, error) {
	if n > uint64(len(p.b)) {
		return nil, errSevenZipShort
	}
	taken := p.b[:n:n]
	p.b = p.b[n:]
	return taken, nil
}

func (p *sevenZipParser) byte() (byte, error) {
	b, err := p.take(1)
	if err != nil {
		return 0, err
	}
	return b[0], nil
}

// number reads an integer. The leading one bits of its first byte count the
// bytes that follow.
func (p *sevenZipParser) number() (uint64, error) {
	first, err := p.byte()
	if err != nil {
		return 0, err
	}
	extra := bits.LeadingZeros8(^first)
	b, err := p.take(uint64(extra))
	if err != nil {
		return 0, err
	}
	var n uint64
	for i, c := range b {
		n |= uint64(c) << (8 * i)
	}
	if extra < 8 {
		n |= uint64(first&(0x7f>>extra)) << (8 * extra)
	}
	return n, nil
}

func (p *sevenZipParser) size() (int64, error) {
	n, err := p.number()
	if err != nil {
		return 0, err
	}
	if n > math.MaxInt64 {
		return 0, sevenZipCorrupt("size %d is out of range", n)
	}
	return int64(n), nil
}

// count reads the number of items that follow, each of which takes at least
// minBytes, and refuses more than an archive may have entries.
func (p *sevenZipParser) count(minBytes int) (int, error) {
	n, err := p.number()
	if err != nil {
		return 0, err
	}
	if n > uint64(p.limits.MaxEntries) {
		return 0, fmt.Errorf("%w: more than %d entries (%s)", errArchiveLimit, p.limits.MaxEntries, envMaxArchiveEntries)
	}
	if n > uint64(len(p.b)/minBytes) {
		return 0, errSevenZipShort
	}
	return int(n), nil
}

func (p *sevenZipParser) expect(id byte) error {
	got, err := p.byte()
	if err != nil {
		return err
	}
	if got != id {
		return sevenZipCorrupt("found property %#x, want %#x", got, id)
	}
	return nil
}

// skipTo skips properties until one of ids.
func (p *sevenZipParser) skipTo(ids ...byte) (byte, error) {
	for {
		got, err := p.byte()
		if err != nil {
			return 0, err
		}
		for _, id := range ids {
			if got == id {
				return id, nil
			}
		}
		size, err := p.number()
		if err != nil {
			return 0, err
		}
		if _, err := p.take(size); err != nil {
			return 0, err
		}
	}
}

func (p *sevenZipParser) bitVector(n int) (bitVector, error) {
	v, err := p.take(uint64(n+7) / 8)
	return bitVector(v), err
}

func (p *sevenZipParser) checksums(n int, yield func(i int, crc optionalCRC)) error {
	all, err := p.byte()
	if err != nil {
		return err
	}
	var defined bitVector
	if all == 0 {
		if defined, err = p.bitVector(n); err != nil {
			return err
		}
	}
	for i := range n {
		if all == 0 && !defined.get(i) {
			continue
		}
		b, err := p.take(4)
		if err != nil {
			return err
		}
		yield(i, optionalCRC{sum: binary.LittleEndian.Uint32(b), defined: true})
	}
	return nil
}

func (p *sevenZipParser) internalData() error {
	external, err := p.byte()
	if err != nil {
		return err
	}
	if external != 0 {
		return fmt.Errorf("%w: 7z header data in a separate stream", errArchiveUnsupported)
	}
	return nil
}

// parseSevenZipHeader reads a header that is not compressed.
func parseSevenZipHeader(b []byte, archiveSize int64, limits ExtractionLimits) (*sevenZipHeader, error) {
	p := &sevenZipParser{b: b, archiveSize: archiveSize, limits: limits}
	if err := p.expect(sevenZipHeaderID); err != nil {
		return nil, err
	}
	h := &sevenZipHeader{}
	id, err := p.byte()
	if err != nil {
		return nil, err
	}
	if id == sevenZipArchiveProps {
		if _, err := p.skipTo(sevenZipEnd); err != nil {
			return nil, err
		}
		if id, err = p.byte(); err != nil {
			return nil, err
		}
	}
	if id == sevenZipMainStreams {
		if h.folders, h.streams, err = p.streams(); err != nil {
			return nil, err
		}
		if id, err = p.byte(); err != nil {
			return nil, err
		}
	}
	if id == sevenZipFilesInfo {
		if err := p.filesInfo(h); err != nil {
			return nil, err
		}
		if id, err = p.byte(); err != nil {
			return nil, err
		}
	}
	if id != sevenZipEnd {
		return nil, sevenZipCorrupt("unexpected property %#x", id)
	}
	if len(p.b) > 0 {
		return nil, sevenZipCorrupt("%d bytes after the end", len(p.b))
	}
	if withData := h.files - h.emptyStream.count(h.files); withData != len(h.streams) {
		return nil, sevenZipCorrupt("%d files have data, but there are %d streams", withData, len(h.streams))
	}
	return h, nil
}

// parseEncodedSevenZipHeader reads the description of a compressed header.
func parseEncodedSevenZipHeader(b []byte, archiveSize int64, limits ExtractionLimits) (*sevenZipFolder, optionalCRC, error) {
	p := &sevenZipParser{b: b, archiveSize: archiveSize, limits: limits}
	if err := p.expect(sevenZipEncodedHeaderID); err != nil {
		return nil, optionalCRC{}, err
	}
	folders, streams, err := p.streams()
	if err != nil {
		return nil, optionalCRC{}, err
	}
	if len(folders) != 1 || len(streams) != 1 {
		return nil, optionalCRC{}, sevenZipCorrupt("the compressed header has %d parts", len(streams))
	}
	if size := folders[0].size(); size > maxSevenZipHeader {
		return nil, optionalCRC{}, errSevenZipHeaderSize(uint64(size))
	}
	return &folders[0], streams[0].checksum, nil
}

func errSevenZipHeaderSize(size uint64) error {
	return fmt.Errorf("%w: 7z header of %d bytes, more than %d", errArchiveLimit, size, maxSevenZipHeader)
}

func (p *sevenZipParser) streams() ([]sevenZipFolder, []sevenZipStream, error) {
	id, err := p.byte()
	if err != nil {
		return nil, nil, err
	}
	var packed []int64
	var offset int64
	if id == sevenZipPackInfo {
		if offset, packed, err = p.packInfo(); err != nil {
			return nil, nil, err
		}
		if id, err = p.byte(); err != nil {
			return nil, nil, err
		}
	}
	var folders []sevenZipFolder
	var checksums []optionalCRC
	if id == sevenZipUnpackInfo {
		if folders, checksums, err = p.unpackInfo(); err != nil {
			return nil, nil, err
		}
		if id, err = p.byte(); err != nil {
			return nil, nil, err
		}
	}
	if len(packed) != len(folders) {
		return nil, nil, sevenZipCorrupt("%d packed streams for %d folders", len(packed), len(folders))
	}
	for i, size := range packed {
		folders[i].offset, folders[i].packed = offset, size
		offset += size
	}

	var streams []sevenZipStream
	if id == sevenZipSubStreams {
		if streams, err = p.subStreams(folders, checksums); err != nil {
			return nil, nil, err
		}
		if id, err = p.byte(); err != nil {
			return nil, nil, err
		}
	} else {
		streams = make([]sevenZipStream, len(folders))
		for i := range folders {
			folders[i].firstStream, folders[i].streams = i, 1
			streams[i] = sevenZipStream{size: folders[i].size(), checksum: checksums[i]}
		}
	}
	if id != sevenZipEnd {
		return nil, nil, sevenZipCorrupt("unexpected property %#x", id)
	}
	return folders, streams, nil
}

func (p *sevenZipParser) packInfo() (offset int64, sizes []int64, err error) {
	if offset, err = p.size(); err != nil {
		return 0, nil, err
	}
	left := p.archiveSize - sevenZipSignatureSize
	if offset > left {
		return 0, nil, errSevenZipCutShort
	}
	left -= offset
	offset += sevenZipSignatureSize

	count, err := p.count(1)
	if err != nil {
		return 0, nil, err
	}
	if err := p.expect(sevenZipSize); err != nil {
		return 0, nil, err
	}
	sizes = make([]int64, count)
	for i := range sizes {
		if sizes[i], err = p.size(); err != nil {
			return 0, nil, err
		}
		if sizes[i] > left {
			return 0, nil, errSevenZipCutShort
		}
		left -= sizes[i]
	}
	id, err := p.byte()
	if err != nil {
		return 0, nil, err
	}
	if id == sevenZipCRC {
		if err := p.checksums(count, func(int, optionalCRC) {}); err != nil {
			return 0, nil, err
		}
		if id, err = p.byte(); err != nil {
			return 0, nil, err
		}
	}
	if id != sevenZipEnd {
		return 0, nil, sevenZipCorrupt("unexpected property %#x", id)
	}
	return offset, sizes, nil
}

func (p *sevenZipParser) unpackInfo() ([]sevenZipFolder, []optionalCRC, error) {
	if err := p.expect(sevenZipFolderID); err != nil {
		return nil, nil, err
	}
	// A folder takes a coder count, a coder's flags and a coder's size.
	count, err := p.count(3)
	if err != nil {
		return nil, nil, err
	}
	if err := p.internalData(); err != nil {
		return nil, nil, err
	}
	folders := make([]sevenZipFolder, count)
	// The sizes come in the order the coders are listed in, not the order they
	// run in.
	var listed []*int64
	for i := range folders {
		order, err := p.folder(&folders[i])
		if err != nil {
			return nil, nil, err
		}
		for _, at := range order {
			listed = append(listed, &folders[i].coders[at].size)
		}
	}
	if err := p.expect(sevenZipUnpackSizes); err != nil {
		return nil, nil, err
	}
	for _, size := range listed {
		if *size, err = p.size(); err != nil {
			return nil, nil, err
		}
	}
	if err := p.checkFolders(folders); err != nil {
		return nil, nil, err
	}

	checksums := make([]optionalCRC, count)
	id, err := p.byte()
	if err != nil {
		return nil, nil, err
	}
	if id == sevenZipCRC {
		if err := p.checksums(count, func(i int, crc optionalCRC) { checksums[i] = crc }); err != nil {
			return nil, nil, err
		}
		if id, err = p.byte(); err != nil {
			return nil, nil, err
		}
	}
	if id != sevenZipEnd {
		return nil, nil, sevenZipCorrupt("unexpected property %#x", id)
	}
	return folders, checksums, nil
}

// folder reads the coders of f. order holds, for each coder as listed, its
// place in f.coders.
func (p *sevenZipParser) folder(f *sevenZipFolder) (order []int, err error) {
	n, err := p.number()
	if err != nil {
		return nil, err
	}
	if n == 0 {
		return nil, sevenZipCorrupt("folder without coders")
	}
	if n > maxSevenZipCoders {
		return nil, fmt.Errorf("%w: a 7z folder has %d coders, more than %d", errArchiveLimit, n, maxSevenZipCoders)
	}
	count := int(n)
	p.coders += count
	if most := codersPerSevenZipFile*p.limits.MaxEntries + maxSevenZipCoders; p.coders > most {
		return nil, fmt.Errorf("%w: more than %d coders in one 7z (%s)", errArchiveLimit, most, envMaxArchiveEntries)
	}
	listed := make([]sevenZipCoder, count)
	for i := range listed {
		if listed[i], err = p.coder(); err != nil {
			return nil, err
		}
	}

	// Every coder has one input and one output, so the coders form a chain when
	// each output but the last feeds the input of a different coder.
	var inputOf, feeds [maxSevenZipCoders]int
	for i := range count {
		inputOf[i], feeds[i] = -1, -1
	}
	for range count - 1 {
		in, err := p.number()
		if err != nil {
			return nil, err
		}
		out, err := p.number()
		if err != nil {
			return nil, err
		}
		if in >= n || out >= n || inputOf[in] != -1 || feeds[out] != -1 {
			return nil, sevenZipCorrupt("invalid coder connection")
		}
		inputOf[in], feeds[out] = int(out), int(in)
	}
	at := 0
	for inputOf[at] != -1 {
		at++
	}
	order = make([]int, count)
	f.coders = make([]sevenZipCoder, 0, count)
	for ; at != -1; at = feeds[at] {
		order[at] = len(f.coders)
		f.coders = append(f.coders, listed[at])
	}
	if len(f.coders) != count {
		return nil, sevenZipCorrupt("coders are connected in a circle")
	}
	return order, nil
}

func (p *sevenZipParser) coder() (sevenZipCoder, error) {
	const (
		idSizeMask  = 0x0f
		hasStreams  = 0x10
		hasProps    = 0x20
		reservedBit = 0xc0
		maxIDSize   = 8
	)
	flags, err := p.byte()
	if err != nil {
		return sevenZipCoder{}, err
	}
	if flags&reservedBit != 0 || flags&idSizeMask > maxIDSize {
		return sevenZipCoder{}, sevenZipCorrupt("coder flags %#x", flags)
	}
	idBytes, err := p.take(uint64(flags & idSizeMask))
	if err != nil {
		return sevenZipCoder{}, err
	}
	var id uint64
	for _, b := range idBytes {
		id = id<<8 | uint64(b)
	}
	codec, ok := sevenZipCodecs[id]
	if !ok {
		name, known := unsupportedSevenZipCodecs[id]
		if !known {
			name = fmt.Sprintf("method %x", idBytes)
		}
		return sevenZipCoder{}, fmt.Errorf("%w: 7z %s", errArchiveUnsupported, name)
	}
	if flags&hasStreams != 0 {
		in, err := p.number()
		if err != nil {
			return sevenZipCoder{}, err
		}
		out, err := p.number()
		if err != nil {
			return sevenZipCoder{}, err
		}
		if in != 1 || out != 1 {
			return sevenZipCoder{}, sevenZipCorrupt("%s with %d inputs and %d outputs", codec.name, in, out)
		}
	}
	c := sevenZipCoder{codec: codec}
	if flags&hasProps != 0 {
		size, err := p.number()
		if err != nil {
			return sevenZipCoder{}, err
		}
		if c.props, err = p.take(size); err != nil {
			return sevenZipCoder{}, err
		}
	}
	if len(c.props) != codec.propSize {
		return sevenZipCoder{}, sevenZipCorrupt("%s with %d bytes of properties", codec.name, len(c.props))
	}
	if codec.dictionary != nil {
		if c.dictionary, err = codec.dictionary(c.props); err != nil {
			return sevenZipCoder{}, sevenZipCorrupt("%s properties: %v", codec.name, err)
		}
	}
	return c, nil
}

// checkFolders cuts each dictionary to what its data can use and refuses a
// folder whose dictionaries do not fit in memory together. It also refuses
// coders that pass each other more data than the archive may expand to, which
// the declared file sizes would not show.
func (p *sevenZipParser) checkFolders(folders []sevenZipFolder) error {
	maxBetween, envVar := p.limits.byteCap(p.archiveSize)
	left := maxBetween
	for _, f := range folders {
		var memory int64
		for i := range f.coders {
			c := &f.coders[i]
			if c.codec.dictionary != nil {
				c.dictionary = usableDictionary(c.dictionary, c.size)
				memory += c.dictionary
			}
			if i == len(f.coders)-1 {
				continue
			}
			if c.size > left {
				return fmt.Errorf("%w: 7z filters read more than %d bytes (%s)", errArchiveLimit, maxBetween, envVar)
			}
			left -= c.size
		}
		if memory > p.limits.MaxDecoderMemory {
			return errDecoderMemory(p.limits.MaxDecoderMemory)
		}
	}
	return nil
}

func (p *sevenZipParser) subStreams(folders []sevenZipFolder, checksums []optionalCRC) ([]sevenZipStream, error) {
	for i := range folders {
		folders[i].streams = 1
	}
	id, err := p.skipTo(sevenZipStreamCounts, sevenZipSize, sevenZipCRC, sevenZipEnd)
	if err != nil {
		return nil, err
	}
	if id == sevenZipStreamCounts {
		for i := range folders {
			if folders[i].streams, err = p.count(1); err != nil {
				return nil, err
			}
		}
		if id, err = p.skipTo(sevenZipSize, sevenZipCRC, sevenZipEnd); err != nil {
			return nil, err
		}
	}
	total, listedSizes := 0, 0
	for i := range folders {
		folders[i].firstStream = total
		total += folders[i].streams
		listedSizes += max(folders[i].streams-1, 0)
		if total > p.limits.MaxEntries {
			return nil, fmt.Errorf("%w: more than %d entries (%s)", errArchiveLimit, p.limits.MaxEntries, envMaxArchiveEntries)
		}
	}
	if listedSizes > len(p.b) || (listedSizes > 0 && id != sevenZipSize) {
		return nil, errSevenZipShort
	}

	streams := make([]sevenZipStream, total)
	for i := range folders {
		f := &folders[i]
		if f.streams == 0 {
			continue
		}
		own := streams[f.firstStream : f.firstStream+f.streams]
		left := f.size()
		for j := range own[:len(own)-1] {
			if own[j].size, err = p.size(); err != nil {
				return nil, err
			}
			if own[j].size > left {
				return nil, sevenZipCorrupt("files are larger than their folder")
			}
			left -= own[j].size
		}
		own[len(own)-1].size = left
	}
	if id == sevenZipSize {
		if id, err = p.skipTo(sevenZipCRC, sevenZipEnd); err != nil {
			return nil, err
		}
	}

	// The checksum of a folder with one file is that file's, and is not listed
	// again.
	var unknown []*optionalCRC
	for i, f := range folders {
		own := streams[f.firstStream : f.firstStream+f.streams]
		if len(own) == 1 && checksums[i].defined {
			own[0].checksum = checksums[i]
			continue
		}
		for j := range own {
			unknown = append(unknown, &own[j].checksum)
		}
	}
	if id == sevenZipCRC {
		if err := p.checksums(len(unknown), func(i int, crc optionalCRC) { *unknown[i] = crc }); err != nil {
			return nil, err
		}
		if _, err := p.skipTo(sevenZipEnd); err != nil {
			return nil, err
		}
	}
	return streams, nil
}

func (p *sevenZipParser) filesInfo(h *sevenZipHeader) error {
	// Every name takes at least its two-byte terminator.
	files, err := p.count(2)
	if err != nil {
		return err
	}
	h.files = files
	for {
		id, err := p.byte()
		if err != nil {
			return err
		}
		if id == sevenZipEnd {
			break
		}
		size, err := p.number()
		if err != nil {
			return err
		}
		data, err := p.take(size)
		if err != nil {
			return err
		}
		var property *[]byte
		switch id {
		case sevenZipEmptyStream:
			property = (*[]byte)(&h.emptyStream)
		case sevenZipEmptyFile:
			property = (*[]byte)(&h.emptyFile)
		case sevenZipAnti:
			property = (*[]byte)(&h.anti)
		case sevenZipNames:
			property = &h.names
		default:
			continue
		}
		if *property != nil {
			return sevenZipCorrupt("file property %#x is listed twice", id)
		}
		*property = data
	}

	if err := h.emptyStream.check(files); err != nil {
		return err
	}
	empty := h.emptyStream.count(files)
	if err := errors.Join(h.emptyFile.check(empty), h.anti.check(empty)); err != nil {
		return err
	}
	if files == 0 {
		return nil
	}
	names := &sevenZipParser{b: h.names}
	if err := names.internalData(); err != nil {
		return err
	}
	h.names = names.b
	return checkSevenZipNames(h.names, files)
}

// checkSevenZipNames requires n zero-terminated names of valid UTF-16LE. A
// zero inside a name shows as one name too many.
func checkSevenZipNames(b []byte, n int) error {
	if len(b)%2 != 0 {
		return sevenZipCorrupt("a file name is cut short")
	}
	names, length, high := 0, 0, false
	for i := 0; i < len(b); i += 2 {
		unit := rune(binary.LittleEndian.Uint16(b[i:]))
		low := unit >= 0xdc00 && unit < 0xe000
		if low != high {
			return sevenZipCorrupt("file name %d is not valid UTF-16", names)
		}
		high = unit >= 0xd800 && unit < 0xdc00
		if unit == 0 {
			names++
			length = 0
			continue
		}
		length++
		if length > maxSevenZipName {
			return fmt.Errorf("%w: a file name is longer than %d characters", errArchiveLimit, maxSevenZipName)
		}
	}
	if names != n || length > 0 {
		return sevenZipCorrupt("%d names for %d files", names, n)
	}
	return nil
}

// eachFile calls yield for the files in order. An anti-item is left out: it
// tells an update to delete a file and has nothing to extract.
func (h *sevenZipHeader) eachFile(yield func(sevenZipFile) error) error {
	names := h.names
	empty, stream := 0, 0
	for i := range h.files {
		var path string
		path, names = nextSevenZipName(names)
		f := sevenZipFile{index: i, path: path, stream: -1}
		if h.emptyStream.get(i) {
			n := empty
			empty++
			if h.anti.get(n) {
				continue
			}
			f.isDirectory = !h.emptyFile.get(n)
		} else {
			f.stream = stream
			stream++
		}
		if err := yield(f); err != nil {
			return err
		}
	}
	return nil
}

// nextSevenZipName decodes the first of names, which have been checked.
func nextSevenZipName(names []byte) (string, []byte) {
	var name strings.Builder
	for i := 0; ; i += 2 {
		unit := rune(binary.LittleEndian.Uint16(names[i:]))
		switch {
		case unit == 0:
			return name.String(), names[i+2:]
		case utf16.IsSurrogate(unit):
			i += 2
			unit = utf16.DecodeRune(unit, rune(binary.LittleEndian.Uint16(names[i:])))
		}
		name.Grow(utf8.RuneLen(unit))
		name.WriteRune(unit)
	}
}

var errSevenZipCutShort = errors.New("7z archive is cut short, or is one volume of several")
