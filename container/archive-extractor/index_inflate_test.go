package main

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"math/rand/v2"
	"os"
	"strings"
	"testing"
	"testing/iotest"
)

// blockMark is a place a gzipStream reported, with everything needed to decode
// from there.
type blockMark struct {
	bitOffset int64
	window    []byte
	logical   int64
}

type recordedMarks struct {
	marks   []blockMark
	members int
	ends    []int64
	size    int64
}

func (r *recordedMarks) memberStart(dataOffset int64) error {
	r.members++
	r.marks = append(r.marks, blockMark{bitOffset: dataOffset * 8, logical: r.size})
	return nil
}

func (r *recordedMarks) blockStart(bitOffset int64, window []byte) error {
	r.marks = append(r.marks, blockMark{bitOffset: bitOffset, window: bytes.Clone(window), logical: r.size})
	return nil
}

func (r *recordedMarks) decoded(p []byte) error { r.size += int64(len(p)); return nil }

func (r *recordedMarks) memberEnd(dataEnd int64) error { r.ends = append(r.ends, dataEnd); return nil }

type noMarks struct{}

func (noMarks) memberStart(int64) error        { return nil }
func (noMarks) blockStart(int64, []byte) error { return nil }
func (noMarks) decoded([]byte) error           { return nil }
func (noMarks) memberEnd(int64) error          { return nil }

func gzipMember(t testing.TB, level int, data []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	zw, err := gzip.NewWriterLevel(&b, level)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := zw.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func gzipAround(deflated, data []byte) []byte {
	return bytes.Join([][]byte{gzipMemberHeader, deflated, gzipTrailer(crc32.ChecksumIEEE(data), int64(len(data)))}, nil)
}

func inflateCorpus(t testing.TB) map[string][]byte {
	t.Helper()
	rng := rand.New(rand.NewChaCha8([32]byte{1}))
	random := make([]byte, 300_000)
	for i := range random {
		random[i] = byte(rng.Uint32())
	}
	fewSymbols := make([]byte, 500_000)
	for i := range fewSymbols {
		fewSymbols[i] = "abcd"[rng.IntN(4)]
	}
	mixed := bytes.Join([][]byte{random[:70_000], bytes.Repeat([]byte("mixed run "), 9000), fewSymbols[:90_000], make([]byte, 200_000), random[70_000:]}, nil)
	source, err := os.ReadFile("sevenzip_header.go")
	if err != nil {
		t.Fatal(err)
	}
	return map[string][]byte{
		"empty":       nil,
		"one byte":    []byte("a"),
		"zeros":       make([]byte, 1<<20),
		"random":      random,
		"few symbols": fewSymbols,
		"mixed":       mixed,
		"source text": bytes.Repeat(source, 12),
	}
}

func TestGzipStreamDecodesWhatCompressGzipDecodes(t *testing.T) {
	for name, data := range inflateCorpus(t) {
		for _, level := range []int{gzip.HuffmanOnly, gzip.NoCompression, gzip.BestSpeed, gzip.DefaultCompression, gzip.BestCompression} {
			t.Run(fmt.Sprintf("%s/level %d", name, level), func(t *testing.T) {
				archive := gzipMember(t, level, data)
				for reader, src := range map[string]io.Reader{
					"whole":        bytes.NewReader(archive),
					"half":         iotest.HalfReader(bytes.NewReader(archive)),
					"data and EOF": iotest.DataErrReader(bytes.NewReader(archive)),
				} {
					got, err := io.ReadAll(newGzipStream(src, noMarks{}))
					if err != nil || !bytes.Equal(got, data) {
						t.Fatalf("%s: decoded %d bytes, err %v, want %d bytes", reader, len(got), err, len(data))
					}
				}
			})
		}
	}
}

// emptyBlocks ends bit bits into a byte. An empty block with fixed codes is 10
// bits long, which reaches the even offsets. The one with codes of its own is
// 93 bits long.
func emptyBlocks(bit int) (prefix []byte, partial byte) {
	var n int
	put := func(value, count int) {
		for i := range count {
			if n%8 == 0 {
				prefix = append(prefix, 0)
			}
			prefix[n/8] |= byte(value>>i&1) << (n % 8)
			n++
		}
	}
	if bit%2 == 1 {
		put(2<<1, 3)
		put(0, 5)
		put(0, 5)
		put(15, 4)
		for _, symbol := range codeLengthOrder {
			length := 0
			if symbol == 1 || symbol == 18 {
				length = 1
			}
			put(length, 3)
		}
		for _, zeros := range []int{138, 118} {
			put(1, 1)
			put(zeros-11, 7)
		}
		put(0, 3) // two code lengths of 1, then the end of the block
	}
	for n%8 != bit {
		put(1<<1, 10)
	}
	if bit == 0 {
		return prefix, 0
	}
	return prefix[:len(prefix)-1], prefix[len(prefix)-1]
}

// resumeAt returns a deflate stream that decodes the archive from m on, after
// the window.
func resumeAt(data []byte, bit int, window []byte) io.Reader {
	var stream []byte
	if len(window) > 0 {
		stream = append(stream, 0)
		stream = binary.LittleEndian.AppendUint16(stream, uint16(len(window)))
		stream = binary.LittleEndian.AppendUint16(stream, ^uint16(len(window)))
		stream = append(stream, window...)
	}
	blocks, partial := emptyBlocks(bit)
	stream = append(stream, blocks...)
	stream = append(stream, partial|data[0]&^(1<<bit-1))
	return io.MultiReader(bytes.NewReader(stream), bytes.NewReader(data[1:]))
}

func TestEveryBlockStartResumes(t *testing.T) {
	seen := map[int64]bool{}
	for name, data := range inflateCorpus(t) {
		for _, level := range []int{gzip.NoCompression, gzip.BestSpeed, gzip.DefaultCompression} {
			archive := append(gzipMember(t, level, data), gzipMember(t, level, []byte("next member"))...)
			marks := &recordedMarks{}
			if _, err := io.ReadAll(newGzipStream(bytes.NewReader(archive), marks)); err != nil {
				t.Fatal(err)
			}
			if marks.members != 2 {
				t.Fatalf("%s: %d members, want 2", name, marks.members)
			}
			whole := append(bytes.Clone(data), "next member"...)
			member := 0
			for _, m := range marks.marks {
				if m.bitOffset > marks.ends[member]*8 {
					member++
				}
				end := []int{len(data), len(whole)}[member]
				got, err := io.ReadAll(flate.NewReader(resumeAt(archive[m.bitOffset/8:], int(m.bitOffset%8), m.window)))
				if err != nil {
					t.Fatalf("%s level %d: resume at bit %d: %v", name, level, m.bitOffset, err)
				}
				if got, want := got[len(m.window):], whole[m.logical:end]; !bytes.Equal(got, want) {
					t.Fatalf("%s level %d: resume at bit %d gave %d bytes, want %d", name, level, m.bitOffset, len(got), len(want))
				}
				seen[m.bitOffset%8] = true
			}
		}
	}
	for bit := range int64(8) {
		if !seen[bit] {
			t.Errorf("no block started at bit offset %d", bit)
		}
	}
}

func TestGzipStreamChecksEachMember(t *testing.T) {
	first, second := gzipMember(t, 6, []byte("first member")), gzipMember(t, 6, []byte("second member"))
	change := func(archive []byte, at int) []byte {
		changed := bytes.Clone(archive)
		changed[at] ^= 1
		return changed
	}
	both := append(bytes.Clone(first), second...)
	got, err := io.ReadAll(newGzipStream(bytes.NewReader(both), noMarks{}))
	if err != nil || string(got) != "first membersecond member" {
		t.Fatalf("got %q, %v", got, err)
	}
	for name, tc := range map[string]struct {
		archive []byte
		want    error
	}{
		"first CRC":      {change(both, len(first)-8), errGzipChecksum},
		"first length":   {change(both, len(first)-4), errGzipChecksum},
		"second CRC":     {change(both, len(both)-8), errGzipChecksum},
		"second length":  {change(both, len(both)-1), errGzipChecksum},
		"second header":  {change(both, len(first)), errGzipHeader},
		"trailing bytes": {append(bytes.Clone(both), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), errGzipHeader},
		"no trailer":     {both[:len(both)-8], io.ErrUnexpectedEOF},
		"no input":       {nil, io.ErrUnexpectedEOF},
	} {
		if _, err := io.ReadAll(newGzipStream(bytes.NewReader(tc.archive), noMarks{})); !errors.Is(err, tc.want) {
			t.Errorf("%s: err = %v, want %v", name, err, tc.want)
		}
	}
}

func TestGzipStreamRefusesInvalidDeflate(t *testing.T) {
	farMatch := oneBlock(1 + maxMatch)
	farMatch[0], farMatch[1] = 0b00011011, 0b00000101 // the match comes first
	for name, deflated := range map[string][]byte{
		"reserved block type":       {7, 0},
		"stored length mismatch":    {1, 5, 0, 0, 0, 1, 2, 3, 4, 5},
		"match before the member":   farMatch,
		"too many literal codes":    {0b11110101, 0xff, 0xff, 0xff},
		"end of block of two bits":  {0x05, 0x80, 0x81, 0x08, 0, 0, 0, 0x80, 0xfc, 0xad, 0x0f}, // the only code, so half of it is unused
		"code lengths that overlap": {5, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff},
	} {
		archive := append(gzipMember(t, 6, []byte("an earlier member")), gzipAround(deflated, nil)...)
		if _, err := io.ReadAll(newGzipStream(bytes.NewReader(archive), noMarks{})); !errors.Is(err, errDeflate) {
			t.Errorf("%s: err = %v, want %v", name, err, errDeflate)
		}
		assertSameAsStandard(t, name, archive)
	}
}

func TestGzipStreamReadsHeaderFields(t *testing.T) {
	var b bytes.Buffer
	zw := gzip.NewWriter(&b)
	zw.Name, zw.Comment, zw.Extra = "name.tar", "a comment", bytes.Repeat([]byte{7}, 70)
	_, _ = zw.Write([]byte("data"))
	_ = zw.Close()
	withFields := b.Bytes()
	headerLen := 10 + 2 + 70 + len("name.tar") + 1 + len("a comment") + 1
	withCRC := bytes.Clone(withFields[:headerLen])
	withCRC[3] |= 1 << 1
	withCRC = binary.LittleEndian.AppendUint16(withCRC, uint16(crc32.ChecksumIEEE(withCRC)))
	withCRC = append(withCRC, withFields[headerLen:]...)
	badCRC := bytes.Clone(withCRC)
	badCRC[headerLen] ^= 1
	longName := append([]byte{0x1f, 0x8b, 8, 1 << 3, 0, 0, 0, 0, 0, 0}, strings.Repeat("n", 600)...)

	for name, archive := range map[string][]byte{"fields": withFields, "header CRC": withCRC, "bad header CRC": badCRC, "long name": append(longName, withFields[headerLen-1:]...)} {
		assertSameAsStandard(t, name, archive)
	}
	if got, err := io.ReadAll(newGzipStream(bytes.NewReader(withCRC), noMarks{})); err != nil || string(got) != "data" {
		t.Errorf("got %q, %v", got, err)
	}
}

func TestGzipStreamPassesOnReadErrors(t *testing.T) {
	archive := gzipMember(t, gzip.NoCompression, make([]byte, 200_000))
	dropped := errors.New("connection dropped")
	src := io.MultiReader(bytes.NewReader(archive[:150_000]), iotest.ErrReader(dropped))
	if _, err := io.ReadAll(newGzipStream(src, noMarks{})); !errors.Is(err, dropped) {
		t.Errorf("err = %v, want %v", err, dropped)
	}
}

func decodeStandard(archive []byte, limit int64) ([]byte, error) {
	zr, err := gzip.NewReader(bytes.NewReader(archive))
	if err != nil {
		return nil, err
	}
	return io.ReadAll(io.LimitReader(zr, limit))
}

func assertSameAsStandard(t *testing.T, name string, archive []byte) {
	t.Helper()
	const limit = 8 << 20
	want, wantErr := decodeStandard(archive, limit)
	got, gotErr := io.ReadAll(io.LimitReader(newGzipStream(bytes.NewReader(archive), noMarks{}), limit))
	if (gotErr == nil) != (wantErr == nil) {
		t.Fatalf("%s: err = %v, compress/gzip gives %v", name, gotErr, wantErr)
	}
	if wantErr == nil && !bytes.Equal(got, want) {
		t.Fatalf("%s: decoded %d bytes, compress/gzip %d", name, len(got), len(want))
	}
}

func FuzzGzipStream(f *testing.F) {
	for _, data := range [][]byte{nil, []byte("aaaaaaaaaaaaaaaaaaaaaaaaab"), bytes.Repeat([]byte("PLATEAU 13101 "), 300)} {
		for _, level := range []int{gzip.NoCompression, gzip.BestSpeed, gzip.BestCompression} {
			f.Add(gzipMember(f, level, data), false)
			f.Add(append(gzipMember(f, level, data), gzipMember(f, level, data)...), false)
		}
	}
	f.Add([]byte{3, 0}, true)
	f.Add([]byte{5, 0xe0, 0x81, 8, 0, 0, 0, 0, 0x20, 0x7f, 0xeb, 0x0b}, true)
	f.Fuzz(func(t *testing.T, input []byte, deflateOnly bool) {
		if !deflateOnly {
			assertSameAsStandard(t, "gzip", input)
			return
		}
		// A changed input never matches its checksum, so the data is decoded
		// first and gets a trailer that does.
		in := bytes.NewReader(input)
		data, err := io.ReadAll(io.LimitReader(flate.NewReader(in), 8<<20))
		if len(data) == 8<<20 {
			return
		}
		if err != nil {
			got, gotErr := io.ReadAll(newGzipStream(bytes.NewReader(gzipAround(input, data)), noMarks{}))
			if gotErr == nil {
				t.Fatalf("decoded %d bytes, compress/flate gives %v", len(got), err)
			}
			return
		}
		assertSameAsStandard(t, "deflate", gzipAround(input[:len(input)-in.Len()], data))
	})
}

func BenchmarkGzipStream(b *testing.B) {
	data := inflateCorpus(b)["source text"]
	archive := gzipMember(b, 6, data)
	b.SetBytes(int64(len(data)))
	for b.Loop() {
		if _, err := io.Copy(io.Discard, newGzipStream(bytes.NewReader(archive), noMarks{})); err != nil {
			b.Fatal(err)
		}
	}
}
