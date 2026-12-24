package main

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"syscall"
	"testing"
	"time"
)

func unicodePathField(crc uint32, path string) []byte {
	field := make([]byte, 9, 9+len(path))
	binary.LittleEndian.PutUint16(field, unicodePathExtra)
	binary.LittleEndian.PutUint16(field[2:], uint16(5+len(path)))
	field[4] = 1
	binary.LittleEndian.PutUint32(field[5:], crc)
	return append(field, path...)
}

func TestZipNames_LastMatchingUnicodePathNamesTheEntry(t *testing.T) {
	raw := "\xff\xfe1"
	crc := crc32.ChecksumIEEE([]byte(raw))
	extra := bytes.Join([][]byte{unicodePathField(crc, "first.txt"), unicodePathField(crc, "last.txt"), unicodePathField(crc^1, "other.txt")}, nil)
	names := zipNames([]*zip.File{{FileHeader: zip.FileHeader{Name: raw, Extra: extra}}})
	if names[0] != "last.txt" {
		t.Fatalf("name = %q, want last.txt", names[0])
	}
}

func TestZipNames_RepeatedUnicodePathFieldsCostOneChecksum(t *testing.T) {
	const longest = 0xffff
	field := unicodePathField(0, "")
	extra := bytes.Repeat(field, longest/len(field))
	files := make([]*zip.File, 60)
	for i := range files {
		files[i] = &zip.File{FileHeader: zip.FileHeader{Name: string(bytes.Repeat([]byte{0xff}, longest)), Extra: extra}}
	}
	before := userTime(t)
	zipNames(files)
	if spent := userTime(t) - before; spent > time.Second {
		t.Fatalf("naming %d entries took %v of CPU time", len(files), spent)
	}
}

func userTime(t *testing.T) time.Duration {
	t.Helper()
	var usage syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
		t.Fatal(err)
	}
	return time.Duration(usage.Utime.Nano())
}
