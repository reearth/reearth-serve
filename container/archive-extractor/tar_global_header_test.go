package main

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"testing"
)

// globalHeaderTar holds index.html and then a global extended header, which
// archive/tar returns as an entry.
func globalHeaderTar(t *testing.T, records ...string) []byte {
	t.Helper()
	var body bytes.Buffer
	for _, record := range records {
		n := len(record) + 3 // the space, the newline and one digit
		for len(fmt.Sprint(n))+len(record)+2 != n {
			n++
		}
		fmt.Fprintf(&body, "%d %s\n", n, record)
	}
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, f := range []struct {
		name string
		data []byte
	}{{"index.html", []byte("<h1>page</h1>")}, {"global", body.Bytes()}} {
		if err := tw.WriteHeader(&tar.Header{Name: f.name, Typeflag: tar.TypeReg, Mode: 0o644, Size: int64(len(f.data)), Format: tar.FormatUSTAR}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(f.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	b := buf.Bytes()
	h := b[2*512:][:512]
	h[156] = tar.TypeXGlobalHeader
	copy(h[148:156], "        ")
	sum := 0
	for _, c := range h {
		sum += int(c)
	}
	copy(h[148:156], fmt.Sprintf("%06o\x00 ", sum))
	return b
}

func TestAGlobalHeaderHasOneReading(t *testing.T) {
	for _, tc := range []struct {
		name    string
		records []string
		refused bool
	}{
		{"valid", []string{"comment=0123abcd"}, false},
		{"valid with a path", []string{"path=index.html", "mtime=1"}, false},
		{"malformed next to a path", []string{"path=index.html", "mtime=bad"}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			archive := globalHeaderTar(t, tc.records...)
			want := ""
			for range 50 { // archive/tar goes through the records in random order
				mem := NewMemoryStorage()
				if err := mem.PutObject(context.Background(), "a.tar", bytes.NewReader(archive), int64(len(archive)), "", nil); err != nil {
					t.Fatal(err)
				}
				var names []string
				err := NewTarExtractor(mem, "a.tar", uncompressed, defaultExtractionLimits).ExtractAllSequential(context.Background(), func(e ArchiveEntry, _ io.Reader) error {
					names = append(names, e.Path)
					return nil
				})
				if errors.Is(err, tar.ErrHeader) != tc.refused {
					t.Fatalf("err = %v, want refused = %v", err, tc.refused)
				}
				if got := fmt.Sprint(names); want == "" {
					want = got
				} else if got != want {
					t.Fatalf("read as %s and as %s", want, got)
				}
			}
		})
	}
}
