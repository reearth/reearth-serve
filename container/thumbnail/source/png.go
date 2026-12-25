package source

import (
	"encoding/binary"
	"slices"
)

const pngMagic = "\x89PNG\r\n\x1a\n"

// withoutText removes the text chunks of a PNG, in place. The decoder unpacks
// each one and holds several copies, so a file of 5 MB can take all memory
// before its pixels are read. A thumbnail keeps none of it. The rest of a file
// that is cut off, or that has bytes after its end, stays as it is.
func withoutText(png []byte) []byte {
	const around = 4 + 4 + 4 // length, type and checksum
	kept := len(pngMagic)
	rest := png[kept:]
	for len(rest) >= around {
		size := uint64(binary.BigEndian.Uint32(rest)) + around
		if size > uint64(len(rest)) {
			break
		}
		chunk := rest[:size]
		kind := string(chunk[4:8])
		if kind == "IEND" {
			break
		}
		rest = rest[size:]
		if !slices.Contains([]string{"tEXt", "zTXt", "iTXt"}, kind) {
			kept += copy(png[kept:], chunk)
		}
	}
	kept += copy(png[kept:], rest)
	return png[:kept]
}
