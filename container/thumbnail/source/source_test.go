package source

import (
	"errors"
	"io"
	"strings"
	"testing"
)

func TestReadAcceptsTheFourFormats(t *testing.T) {
	for _, src := range []string{
		"\xff\xd8\xff\xe0rest", "\x89PNG\r\n\x1a\nrest", "GIF87arest", "GIF89arest", "RIFF\x00\x00\x00\x00WEBPVP8 ",
	} {
		if got, err := Read(strings.NewReader(src)); err != nil || string(got) != src {
			t.Errorf("Read(%q) = %q, %v", src, got, err)
		}
	}
}

func TestReadRefusesOtherFormats(t *testing.T) {
	for _, src := range []string{
		"", "GIF", "GIF8<svg", "%PDF-1.7", `<svg xmlns="http://www.w3.org/2000/svg"/>`, "II*\x00\x00\x00\x00\x00WEBP", "BM", "push graphic-context",
	} {
		if _, err := Read(strings.NewReader(src)); !errors.Is(err, ErrFormat) {
			t.Errorf("Read(%q) error = %v, want ErrFormat", src, err)
		}
	}
}

type endless struct{ read int }

func (e *endless) Read(p []byte) (int, error) {
	e.read += len(p)
	return len(p), nil
}

func TestReadStopsAtTheLimit(t *testing.T) {
	if _, err := read(strings.NewReader("GIF89a"), 6); err != nil {
		t.Errorf("a source of exactly the limit: %v", err)
	}
	src := &endless{}
	if _, err := read(src, 1000); !errors.Is(err, ErrTooLarge) {
		t.Errorf("error = %v, want ErrTooLarge", err)
	}
	if src.read > 1001 {
		t.Errorf("read %d bytes past a limit of 1000", src.read)
	}
}

func TestReadReportsABrokenBody(t *testing.T) {
	_, err := Read(io.MultiReader(strings.NewReader("GIF89a"), brokenReader{}))
	if err == nil || errors.Is(err, ErrFormat) || errors.Is(err, ErrTooLarge) {
		t.Errorf("error = %v, want the read error", err)
	}
}

type brokenReader struct{}

func (brokenReader) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

func TestCheckDimensions(t *testing.T) {
	if err := CheckDimensions(16383, 16383); err != nil {
		t.Errorf("at the limit: %v", err)
	}
	for _, d := range [][2]int{{16384, 16383}, {65535, 65535}, {1 << 31, 1 << 31}} {
		if err := CheckDimensions(d[0], d[1]); !errors.Is(err, ErrTooLarge) {
			t.Errorf("CheckDimensions(%d, %d) = %v, want ErrTooLarge", d[0], d[1], err)
		}
	}
}
