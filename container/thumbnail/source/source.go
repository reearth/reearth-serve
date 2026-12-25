// Package source decides whether an uploaded file may be handed to libvips.
package source

import (
	"bytes"
	"errors"
	"fmt"
	"io"
)

// Both limits fit the 4 GiB of a standard-1 instance; ADR-009 §4 has the
// reasons. 16383 x 16383 is the largest canvas WebP allows.
const (
	MaxBytes  = 256 * 1024 * 1024
	MaxPixels = 16383 * 16383
)

var (
	ErrFormat   = errors.New("the source is not a JPEG, PNG, WebP or GIF image")
	ErrTooLarge = errors.New("the source is over the thumbnail limit")
	ErrScans    = fmt.Errorf("%w: more than %d JPEG scans", ErrTooLarge, MaxJPEGScans)
)

// Read returns the whole source, a PNG without its text, or an error before it
// holds more than MaxBytes of it. The format comes from the bytes, never from
// the declared type.
func Read(r io.Reader) ([]byte, error) {
	return read(r, MaxBytes)
}

func read(r io.Reader, maxBytes int64) ([]byte, error) {
	buf, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read source: %w", err)
	}
	if int64(len(buf)) > maxBytes {
		return nil, fmt.Errorf("%w: more than %d bytes", ErrTooLarge, maxBytes)
	}
	if !supported(buf) {
		return nil, ErrFormat
	}
	if bytes.HasPrefix(buf, []byte("\xff\xd8")) && tooManyScans(buf) {
		return nil, ErrScans
	}
	if bytes.HasPrefix(buf, []byte(pngMagic)) {
		return withoutText(buf), nil
	}
	return buf, nil
}

func supported(buf []byte) bool {
	for _, magic := range []string{"\xff\xd8\xff", pngMagic, "GIF87a", "GIF89a"} {
		if bytes.HasPrefix(buf, []byte(magic)) {
			return true
		}
	}
	return len(buf) >= 12 && string(buf[:4]) == "RIFF" && string(buf[8:12]) == "WEBP"
}

// CheckDimensions takes the size libvips read from the header, before it
// decodes any pixels.
func CheckDimensions(width, height int) error {
	if int64(width)*int64(height) > MaxPixels {
		return fmt.Errorf("%w: %d x %d pixels", ErrTooLarge, width, height)
	}
	return nil
}
