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

// The cost is compared with that of the same entries whose fields, all but the
// last, are of a version that is ignored. The two differ only in how often a
// name could be checksummed, so the speed of the machine cancels out.
func TestZipNames_RepeatedUnicodePathFieldsCostOneChecksum(t *testing.T) {
	const (
		longest   = 0xffff
		entries   = 20
		fields    = 1000
		rounds    = 5
		tolerance = 10
	)
	raw := bytes.Repeat([]byte{0xff}, longest)
	last := unicodePathField(crc32.ChecksumIEEE(raw), "last.txt")
	field := unicodePathField(0, "")
	ignored := bytes.Clone(field)
	ignored[4] = 2

	cost := func(field []byte) time.Duration {
		files := make([]*zip.File, entries)
		for i := range files {
			files[i] = &zip.File{FileHeader: zip.FileHeader{Name: string(raw), Extra: append(bytes.Repeat(field, fields), last...)}}
		}
		before := cpuTime(t)
		names := zipNames(files)
		spent := cpuTime(t) - before
		for _, name := range names {
			if name != "last.txt" {
				t.Fatalf("name = %.20q, want last.txt", name)
			}
		}
		return spent
	}

	var once, repeated time.Duration
	for range rounds {
		once, repeated = cost(ignored), cost(field)
		if repeated <= tolerance*once {
			return
		}
	}
	t.Fatalf("%d fields an entry took %v of CPU time, and %v when all but one are ignored", fields+1, repeated, once)
}

func cpuTime(t *testing.T) time.Duration {
	t.Helper()
	var usage syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
		t.Fatal(err)
	}
	return time.Duration(usage.Utime.Nano() + usage.Stime.Nano())
}
