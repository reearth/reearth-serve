package source

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"strings"
	"testing"
)

func chunk(kind, data string) string {
	b := binary.BigEndian.AppendUint32(nil, uint32(len(data)))
	b = append(b, kind+data...)
	return string(binary.BigEndian.AppendUint32(b, crc32.ChecksumIEEE([]byte(kind+data))))
}

func TestReadLeavesOutTheTextOfAPNG(t *testing.T) {
	header, exif, pixels, end := chunk("IHDR", "size"), chunk("iCCP", "profile")+chunk("eXIf", "orientation"), chunk("IDAT", "pixels zTXt"), chunk("IEND", "")
	text := chunk("zTXt", "k\x00\x00deflated") + chunk("tEXt", "k\x00v") + chunk("iTXt", "k\x00\x01\x00\x00\x00deflated")
	image := pngMagic + header + exif + pixels + end

	for name, c := range map[string]struct{ src, want string }{
		"none":                    {image, image},
		"before and after pixels": {pngMagic + header + text + exif + text + pixels + text + end, image},
		"bytes after the end":     {image + text, image + text},
		"a chunk that is cut off": {pngMagic + header + text + pixels[:9], pngMagic + header + pixels[:9]},
		"a length over the file":  {pngMagic + header + "\xff\xff\xff\xffzTXt", pngMagic + header + "\xff\xff\xff\xffzTXt"},
		"a cut off length":        {pngMagic + "\x00\x00", pngMagic + "\x00\x00"},
		"another format is kept":  {"GIF89a" + text, "GIF89a" + text},
	} {
		if got, err := Read(strings.NewReader(c.src)); err != nil || !bytes.Equal(got, []byte(c.want)) {
			t.Errorf("%s: Read = %q, %v, want %q", name, got, err, c.want)
		}
	}
}
