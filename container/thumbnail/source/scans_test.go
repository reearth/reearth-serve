package source

import (
	"bytes"
	"errors"
	"testing"
)

const scan = "\xff\xda\x00\x04ab"

func jpegOf(parts ...string) []byte {
	var b bytes.Buffer
	b.WriteString("\xff\xd8")
	for _, p := range parts {
		b.WriteString(p)
	}
	return b.Bytes()
}

func repeat(s string, n int) string { return string(bytes.Repeat([]byte(s), n)) }

func TestReadLimitsTheScansOfAJPEG(t *testing.T) {
	// A segment that holds 200 scan markers, as an embedded preview would.
	inSegment := "\xff\xe1\x01\x92" + repeat("\xff\xda", 200)
	for name, tc := range map[string]struct {
		jpeg    []byte
		refused bool
	}{
		"at the limit":                    {jpegOf(repeat(scan, MaxJPEGScans)), false},
		"over the limit":                  {jpegOf(repeat(scan, MaxJPEGScans+1)), true},
		"with data between":               {jpegOf(repeat(scan+"x\xff\x00y\xff\xd3z", MaxJPEGScans+1)), true},
		"with fill bytes":                 {jpegOf(repeat("\xff\xff"+scan, MaxJPEGScans+1)), true},
		"behind a reserved marker":        {jpegOf(repeat("\xff\x02"+scan, MaxJPEGScans+1)), true},
		"behind a marker without length":  {jpegOf(repeat("\xff\x01"+scan, MaxJPEGScans+1)), true},
		"markers inside a segment":        {jpegOf(inSegment, scan, "\xff\xd9"), false},
		"over the limit after a segment":  {jpegOf(inSegment, repeat(scan, MaxJPEGScans+1)), true},
		"a second image after the end":    {jpegOf(scan, "\xff\xd9", repeat(scan, 200)), false},
		"cut off inside a marker segment": {jpegOf("\xff\xe1"), false},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := Read(bytes.NewReader(tc.jpeg))
			if errors.Is(err, ErrScans) != tc.refused {
				t.Fatalf("Read: %v", err)
			}
		})
	}
}
