package main

import "io"

const decoderBufferSize = 64 << 10

// deltaReader undoes the delta filter: each byte was stored as its difference
// from the byte distance positions earlier.
type deltaReader struct {
	r        io.Reader
	history  [256]byte
	distance int
	pos      int
}

func newDeltaReader(r io.Reader, distance byte) *deltaReader {
	return &deltaReader{r: r, distance: int(distance) + 1}
}

func (d *deltaReader) Read(p []byte) (int, error) {
	n, err := d.r.Read(p)
	for i := range p[:n] {
		p[i] += d.history[d.pos]
		d.history[d.pos] = p[i]
		d.pos = (d.pos + 1) % d.distance
	}
	return n, err
}

// x86Reader undoes the BCJ x86 filter, which stores the targets of CALL and
// JMP instructions as absolute addresses.
type x86Reader struct {
	r      io.Reader
	filter x86Filter
	buf    []byte
	start  int // first byte not yet returned
	ready  int // end of the bytes the filter has finished
	end    int // end of the bytes read
	err    error
}

func newX86Reader(r io.Reader, position uint32) *x86Reader {
	return &x86Reader{
		r:      r,
		filter: x86Filter{position: position, lastOpcode: position - x86InstructionSize},
		buf:    make([]byte, x86BufferSize),
	}
}

func (x *x86Reader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for x.start == x.ready {
		if x.err != nil {
			return 0, x.err
		}
		x.end = copy(x.buf, x.buf[x.ready:x.end])
		x.start, x.ready = 0, 0
		var n int
		n, x.err = x.r.Read(x.buf[x.end:])
		x.end += n
		x.ready = x.filter.decode(x.buf[:x.end])
		if x.err == io.EOF {
			x.ready = x.end
		}
	}
	n := copy(p, x.buf[x.start:x.ready])
	x.start += n
	return n, nil
}

const (
	x86InstructionSize = 5
	x86BufferSize      = 4 << 10
)

// x86Filter follows x86_code of liblzma. mask records which of the bytes just
// before the current one could have been the start of an instruction.
type x86Filter struct {
	position   uint32
	lastOpcode uint32
	mask       uint32
}

// decode converts buf in place and returns how many bytes are finished. The
// rest must be passed again, followed by more data.
func (f *x86Filter) decode(buf []byte) int {
	if f.position-f.lastOpcode > x86InstructionSize {
		f.lastOpcode = f.position - x86InstructionSize
	}
	i := 0
	for i+x86InstructionSize <= len(buf) {
		if buf[i]&0xfe != 0xe8 {
			i++
			continue
		}
		position := f.position + uint32(i)
		if distance := position - f.lastOpcode; distance > x86InstructionSize {
			f.mask = 0
		} else {
			for range distance {
				f.mask = (f.mask & 0x77) << 1
			}
		}
		f.lastOpcode = position

		top := buf[i+4]
		if !isX86AddressTop(top) || f.mask>>1 > 4 || f.mask>>1 == 3 {
			f.mask |= 1
			if isX86AddressTop(top) {
				f.mask |= 0x10
			}
			i++
			continue
		}
		address := uint32(top)<<24 | uint32(buf[i+3])<<16 | uint32(buf[i+2])<<8 | uint32(buf[i+1])
		address = f.relative(address, position+x86InstructionSize)
		buf[i+1], buf[i+2], buf[i+3] = byte(address), byte(address>>8), byte(address>>16)
		buf[i+4] = -byte((address >> 24) & 1)
		f.mask = 0
		i += x86InstructionSize
	}
	f.position += uint32(i)
	return i
}

func (f *x86Filter) relative(address, next uint32) uint32 {
	for {
		target := address - next
		if f.mask == 0 {
			return target
		}
		shift := 24 - 8*[...]uint32{0, 1, 2, 2, 3}[f.mask>>1]
		if !isX86AddressTop(byte(target >> shift)) {
			return target
		}
		address = target ^ (1<<(shift+8) - 1)
	}
}

func isX86AddressTop(b byte) bool { return b == 0 || b == 0xff }
