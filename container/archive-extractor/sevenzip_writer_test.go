package main

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"io"
	"slices"
	"testing"
	"unicode/utf16"

	"github.com/klauspost/compress/flate"
	"github.com/ulikunitz/xz/lzma"
)

// szBytes builds 7z header data.
type szBytes []byte

func (b *szBytes) raw(data ...byte) { *b = append(*b, data...) }

// number writes n in the nine-byte form, which is valid for every value.
func (b *szBytes) number(n uint64) {
	*b = binary.LittleEndian.AppendUint64(append(*b, 0xff), n)
}

func (b *szBytes) property(id byte, data []byte) {
	b.raw(id)
	b.number(uint64(len(data)))
	b.raw(data...)
}

func (b *szBytes) vector(bits []bool) {
	packed := make([]byte, (len(bits)+7)/8)
	for i, set := range bits {
		if set {
			packed[i/8] |= 0x80 >> (i % 8)
		}
	}
	b.raw(packed...)
}

func (b *szBytes) checksums(sums []optionalCRC) {
	defined := make([]bool, len(sums))
	for i, s := range sums {
		defined[i] = s.defined
	}
	b.raw(0)
	b.vector(defined)
	for _, s := range sums {
		if s.defined {
			*b = binary.LittleEndian.AppendUint32(*b, s.sum)
		}
	}
}

type szCoder struct {
	id     []byte
	props  []byte
	encode func(t testing.TB, data []byte) []byte
}

func same(_ testing.TB, data []byte) []byte { return data }

func szCopy() szCoder { return szCoder{id: []byte{0}, encode: same} }

func szLZMA(dictionary uint32) szCoder {
	props := lzma.Properties{LC: 3, PB: 2}
	return szCoder{
		id:    []byte{3, 1, 1},
		props: binary.LittleEndian.AppendUint32([]byte{props.Code()}, dictionary),
		encode: func(t testing.TB, data []byte) []byte {
			var buf bytes.Buffer
			w, err := lzma.WriterConfig{Properties: &props, DictCap: 1 << 16, Size: int64(len(data)), SizeInHeader: true}.NewWriter(&buf)
			writeAll(t, w, err, data)
			return buf.Bytes()[lzma.HeaderLen:]
		},
	}
}

func szLZMA2(dictionaryCode byte) szCoder {
	return szCoder{id: []byte{0x21}, props: []byte{dictionaryCode}, encode: func(t testing.TB, data []byte) []byte {
		var buf bytes.Buffer
		w, err := lzma.Writer2Config{DictCap: 1 << 16}.NewWriter2(&buf)
		writeAll(t, w, err, data)
		return buf.Bytes()
	}}
}

func szDeflate() szCoder {
	return szCoder{id: []byte{4, 1, 8}, encode: func(t testing.TB, data []byte) []byte {
		var buf bytes.Buffer
		w, err := flate.NewWriter(&buf, flate.BestCompression)
		writeAll(t, w, err, data)
		return buf.Bytes()
	}}
}

func szDelta(distance int) szCoder {
	return szCoder{id: []byte{3}, props: []byte{byte(distance - 1)}, encode: func(_ testing.TB, data []byte) []byte {
		out := bytes.Clone(data)
		for i := distance; i < len(data); i++ {
			out[i] = data[i] - data[i-distance]
		}
		return out
	}}
}

func writeAll(t testing.TB, w io.WriteCloser, err error, data []byte) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
}

// szFile is a file with data in a folder, or an entry without data.
type szFile struct {
	name      string
	data      string
	directory bool
	anti      bool
	noCRC     bool
	wrongCRC  bool
}

// szFolder holds the files that have data. coders are in decoding order.
type szFolder struct {
	coders []szCoder
	files  []szFile
}

type szArchive struct {
	folders []szFolder
	// withoutData are listed before the files of the folders.
	withoutData []szFile
	encoded     []szCoder // compresses the header when set
}

func (a szArchive) bytes(t testing.TB) []byte {
	t.Helper()
	packed, header := a.parts(t)
	if a.encoded == nil {
		return szWrap(packed, header)
	}
	info := szBytes{sevenZipEncodedHeaderID}
	body := szStreamsInfo(t, &info, uint64(len(packed)), []szFolder{{
		coders: a.encoded,
		files:  []szFile{{data: string(header)}},
	}})
	return szWrap(append(packed, body...), info)
}

// szWrap puts the signature header before the packed streams and the header
// after them.
func szWrap(packed, header []byte) []byte {
	start := binary.LittleEndian.AppendUint64(nil, uint64(len(packed)))
	start = binary.LittleEndian.AppendUint64(start, uint64(len(header)))
	start = binary.LittleEndian.AppendUint32(start, crc32.ChecksumIEEE(header))
	out := append(bytes.Clone(sevenZipSignature), 0, 4)
	out = binary.LittleEndian.AppendUint32(out, crc32.ChecksumIEEE(start))
	return slices.Concat(out, start, packed, header)
}

func (a szArchive) parts(t testing.TB) (packed, header []byte) {
	t.Helper()
	h := szBytes{sevenZipHeaderID}
	if len(a.folders) > 0 {
		h.raw(sevenZipMainStreams)
		packed = szStreamsInfo(t, &h, 0, a.folders)
	}
	files := slices.Clone(a.withoutData)
	for _, f := range a.folders {
		files = append(files, f.files...)
	}
	h.raw(sevenZipFilesInfo)
	h.number(uint64(len(files)))
	h.szFiles(files, len(a.withoutData))
	h.raw(sevenZipEnd, sevenZipEnd)
	return packed, h
}

func (b *szBytes) szFiles(files []szFile, withoutData int) {
	names := szBytes{0}
	emptyStream := make([]bool, len(files))
	var emptyFile, anti []bool
	for i, f := range files {
		for _, unit := range utf16.Encode([]rune(f.name + "\x00")) {
			names = binary.LittleEndian.AppendUint16(names, unit)
		}
		if i < withoutData {
			emptyStream[i] = true
			emptyFile = append(emptyFile, !f.directory)
			anti = append(anti, f.anti)
		}
	}
	if withoutData > 0 {
		for _, v := range []struct {
			id   byte
			bits []bool
		}{{sevenZipEmptyStream, emptyStream}, {sevenZipEmptyFile, emptyFile}, {sevenZipAnti, anti}} {
			var data szBytes
			data.vector(v.bits)
			b.property(v.id, data)
		}
	}
	b.property(0x19, make([]byte, 3))
	b.property(sevenZipNames, names)
}

func szStreamsInfo(t testing.TB, h *szBytes, offset uint64, folders []szFolder) []byte {
	t.Helper()
	var packed []byte
	var packSizes, coderSizes []uint64
	var coders szBytes
	for _, f := range folders {
		var data []byte
		for _, file := range f.files {
			data = append(data, file.data...)
		}
		sizes := make([]uint64, len(f.coders))
		for i := len(f.coders) - 1; i >= 0; i-- {
			sizes[i] = uint64(len(data))
			data = f.coders[i].encode(t, data)
		}
		packed = append(packed, data...)
		packSizes = append(packSizes, uint64(len(data)))
		// 7-Zip lists the filter first and the compression method last.
		slices.Reverse(sizes)
		coderSizes = append(coderSizes, sizes...)
		coders.number(uint64(len(f.coders)))
		for _, c := range slices.Backward(f.coders) {
			coders.coder(c)
		}
		for i := range len(f.coders) - 1 {
			coders.number(uint64(i))
			coders.number(uint64(i + 1))
		}
	}

	h.raw(sevenZipPackInfo)
	h.number(offset)
	h.number(uint64(len(folders)))
	h.raw(sevenZipSize)
	for _, n := range packSizes {
		h.number(n)
	}
	h.raw(sevenZipEnd, sevenZipUnpackInfo, sevenZipFolderID)
	h.number(uint64(len(folders)))
	h.raw(0)
	h.raw(coders...)
	h.raw(sevenZipUnpackSizes)
	for _, n := range coderSizes {
		h.number(n)
	}
	h.raw(sevenZipEnd, sevenZipSubStreams, sevenZipStreamCounts)
	var sums []optionalCRC
	for _, f := range folders {
		h.number(uint64(len(f.files)))
		for _, file := range f.files {
			sum := crc32.ChecksumIEEE([]byte(file.data))
			if file.wrongCRC {
				sum++
			}
			sums = append(sums, optionalCRC{sum: sum, defined: !file.noCRC})
		}
	}
	h.raw(sevenZipSize)
	for _, f := range folders {
		for i := range len(f.files) - 1 {
			h.number(uint64(len(f.files[i].data)))
		}
	}
	h.raw(sevenZipCRC)
	h.checksums(sums)
	h.raw(sevenZipEnd, sevenZipEnd)
	return packed
}

func (b *szBytes) coder(c szCoder) {
	flags := byte(len(c.id))
	if len(c.props) > 0 {
		flags |= 0x20
	}
	b.raw(flags)
	b.raw(c.id...)
	if len(c.props) > 0 {
		b.number(uint64(len(c.props)))
		b.raw(c.props...)
	}
}

// putStartHeaderSize changes the size of the header an archive declares and
// repairs the start header's checksum.
func putStartHeaderSize(archive []byte, size uint64) {
	binary.LittleEndian.PutUint64(archive[20:], size)
	binary.LittleEndian.PutUint32(archive[8:], crc32.ChecksumIEEE(archive[12:32]))
}
