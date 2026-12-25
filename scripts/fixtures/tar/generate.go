// Command generate writes the tar fixtures for core/archive and the archive
// extractor, each beside a golden list of the entries Serve must report.
//
//	go run . -out data
//
// The .index and .pack files beside them are written by the extractor:
//
//	cd container/archive-extractor && go test -run TestIndexMatchesSharedFixtures -update .
package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"flag"
	"fmt"
	"hash/crc32"
	"log"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

type entry struct {
	header tar.Header
	want   string // the path Serve must report, empty for none
	data   []byte
	raw    []byte // written instead of the header and data
}

type fixture struct {
	filename string
	entries  []entry
	compress func(tar []byte) []byte
}

type goldenEntry struct {
	Path  string `json:"path"`
	Size  int    `json:"size"`
	CRC32 string `json:"crc32"`
}

type golden struct {
	Archive string        `json:"archive"`
	Entries []goldenEntry `json:"entries"`
}

func file(name, want string, data []byte) entry {
	return entry{header: tar.Header{Name: name}, want: want, data: data}
}

func special(typeflag byte, name, want, target string) entry {
	return entry{header: tar.Header{Name: name, Typeflag: typeflag, Linkname: target}, want: want}
}

func inFormat(format tar.Format, e entry) entry {
	e.header.Format = format
	return e
}

func text(n int) []byte {
	var b bytes.Buffer
	for i := 0; b.Len() < n; i++ {
		fmt.Fprintf(&b, "<gml:pos>%d.%04d 139.%05d</gml:pos>\n", 35+i%3, i%97, i/4096*7+i%991)
	}
	return b.Bytes()[:n]
}

func noise(n int) []byte {
	rng := rand.New(rand.NewPCG(1, 2))
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(rng.Uint32())
	}
	return b
}

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

func mustTar(entries []entry) []byte {
	var b bytes.Buffer
	tw := tar.NewWriter(&b)
	for _, e := range entries {
		if e.raw != nil {
			check(tw.Flush())
			b.Write(e.raw)
			continue
		}
		h := e.header
		h.Mode = 0o644
		if h.Typeflag == tar.TypeXGlobalHeader {
			h.Mode = 0
		}
		h.Size = int64(len(e.data))
		check(tw.WriteHeader(&h))
		_, err := tw.Write(e.data)
		check(err)
	}
	check(tw.Close())
	return b.Bytes()
}

// rawHeader is a GNU header with fields archive/tar does not write as wanted.
func rawHeader(name string, typeflag byte, fields map[int]string) []byte {
	h := make([]byte, 512)
	copy(h, name)
	copy(h[100:], "0000644\x000000000\x000000000\x00")
	copy(h[124:], "00000000000\x0000000000000\x00")
	h[156] = typeflag
	copy(h[257:], "ustar  \x00")
	for at, value := range fields {
		copy(h[at:], value)
	}
	copy(h[148:], "        ")
	sum := 0
	for _, c := range h {
		sum += int(c)
	}
	copy(h[148:], fmt.Sprintf("%06o\x00 ", sum))
	return h
}

func padded(b []byte) []byte {
	return append(b, make([]byte, (512-len(b)%512)%512)...)
}

// base256Size writes the size in binary, as GNU tar does from 8 GiB on.
func base256Size(name string, data []byte) entry {
	size := make([]byte, 12)
	size[0] = 0x80
	size[10], size[11] = byte(len(data)>>8), byte(len(data))
	h := rawHeader(name, '0', map[int]string{124: string(size)})
	return entry{want: name, data: data, raw: append(h, padded(bytes.Clone(data))...)}
}

// sparse is an old GNU sparse file: 1 KiB of data at the start and at 8 KiB,
// in a file of 10 KiB.
func sparse(name string) entry {
	data := make([]byte, 10<<10)
	copy(data, text(1024))
	copy(data[8<<10:], noise(1024))
	octal := func(n int) string { return fmt.Sprintf("%011o\x00", n) }
	h := rawHeader(name, 'S', map[int]string{
		124: octal(2048),
		386: octal(0) + octal(1024) + octal(8<<10) + octal(1024),
		483: octal(len(data)),
	})
	stored := append(bytes.Clone(data[:1024]), data[8<<10:][:1024]...)
	return entry{want: name, data: data, raw: append(h, stored...)}
}

func mustGzip(level int, parts ...[]byte) []byte {
	var b bytes.Buffer
	zw, err := gzip.NewWriterLevel(&b, level)
	check(err)
	for _, part := range parts {
		_, err := zw.Write(part)
		check(err)
	}
	check(zw.Close())
	return b.Bytes()
}

func inOneMember(b []byte) []byte { return mustGzip(gzip.BestCompression, b) }

// inMembers splits the tar at places that are no tar block boundaries, with a
// member that holds nothing in between and at the end.
func inMembers(b []byte) []byte {
	first, second := len(b)/3+1, len(b)/2+7
	return bytes.Join([][]byte{
		mustGzip(gzip.BestCompression, b[:first]),
		mustGzip(gzip.BestCompression),
		mustGzip(gzip.NoCompression, b[first:second]),
		mustGzip(gzip.BestSpeed, b[second:]),
		mustGzip(gzip.BestCompression),
	}, nil)
}

func fixtures() []fixture {
	longName := strings.Repeat("a-long-directory-name/", 9) + "file.txt"
	basics := []entry{
		file("a.txt", "a.txt", text(6000)),
		file("dir/b.geojson", "dir/b.geojson", []byte(`{"type":"FeatureCollection","features":[]}`)),
		file("dir/sub/c.bin", "dir/sub/c.bin", noise(700)),
		file("empty.txt", "empty.txt", nil),
	}
	var members []entry
	for i := range 300 {
		name := fmt.Sprintf("tiles/%03d.txt", i)
		members = append(members, file(name, name, []byte(strings.Repeat(name+"\n", i%5))))
	}
	return []fixture{
		{filename: "ustar.tar", entries: basics},
		{filename: "ustar.tar.gz", entries: basics, compress: inOneMember},
		{filename: "names.tar", entries: []entry{
			inFormat(tar.FormatPAX, file("地図/"+longName, "地図/"+longName, []byte("PAX path"))),
			inFormat(tar.FormatGNU, file("gnu/"+longName, "gnu/"+longName, []byte("GNU long name"))),
			inFormat(tar.FormatUSTAR, file("ustar/"+longName, "ustar/"+longName, []byte("ustar prefix"))),
			base256Size("base-256.bin", noise(1500)),
		}},
		{filename: "duplicates.tar", entries: []entry{
			file("dup.txt", "", []byte("first")),
			file("other.txt", "other.txt", []byte("other")),
			file("./dup.txt", "dup.txt", []byte("second, the one that wins")),
		}},
		{filename: "special.tar.gz", compress: inOneMember, entries: []entry{
			{header: tar.Header{Typeflag: tar.TypeXGlobalHeader, Name: "pax_global_header", PAXRecords: map[string]string{"comment": "0123456789abcdef"}}, want: "pax_global_header"},
			special(tar.TypeDir, "dir/", "", ""),
			file("dir/target.txt", "dir/target.txt", []byte("target")),
			special(tar.TypeSymlink, "symlink.txt", "symlink.txt", "dir/target.txt"),
			special(tar.TypeLink, "hardlink.txt", "hardlink.txt", "dir/target.txt"),
			special(tar.TypeFifo, "fifo", "fifo", ""),
		}},
		{filename: "site.tar.gz", compress: inOneMember, entries: []entry{
			special(tar.TypeDir, "site/", "", ""),
			file("site/index.html", "index.html", []byte("<!doctype html>")),
			special(tar.TypeDir, "site/assets/", "", ""),
			file("site/assets/app.js", "assets/app.js", []byte("console.log(1)")),
		}},
		{filename: "escape.tar", entries: []entry{
			file("../evil.txt", "", []byte("x")),
			file("a/../../evil2.txt", "", []byte("x")),
			file("a/../ok.txt", "ok.txt", []byte("ok")),
			file("/abs.txt", "abs.txt", []byte("abs")),
			file("win\\path.txt", "win/path.txt", []byte("win")),
			file("./dot.txt", "dot.txt", []byte("dot")),
		}},
		{filename: "members.tar.gz", compress: inMembers, entries: members},
		{filename: "segments.tar.gz", compress: inOneMember, entries: []entry{
			file("large.gml", "large.gml", text(9<<20)),
			file("small.txt", "small.txt", []byte("after the large one")),
			file("last-empty.txt", "last-empty.txt", nil),
		}},
		{filename: "sparse.tar", entries: []entry{
			file("before.txt", "before.txt", []byte("before")),
			sparse("sparse.bin"),
			file("after.txt", "after.txt", []byte("after")),
		}},
		{filename: "sparse.tar.gz", compress: inOneMember, entries: []entry{
			file("before.txt", "before.txt", []byte("before")),
			sparse("sparse.bin"),
			file("large.gml", "large.gml", text(2<<20+100)),
			file("after.txt", "after.txt", []byte("after")),
			file("last-empty.txt", "last-empty.txt", nil),
		}},
		{filename: "empty.tar"},
		{filename: "empty.tar.gz", compress: inOneMember},
	}
}

func writeFixture(out string, f fixture) {
	archive := mustTar(f.entries)
	if f.compress != nil {
		archive = f.compress(archive)
	}
	check(os.WriteFile(filepath.Join(out, f.filename), archive, 0o644))

	g := golden{Archive: f.filename, Entries: []goldenEntry{}}
	for _, e := range f.entries {
		if e.want != "" {
			g.Entries = append(g.Entries, goldenEntry{Path: e.want, Size: len(e.data), CRC32: fmt.Sprintf("%08x", crc32.ChecksumIEEE(e.data))})
		}
	}
	sort.Slice(g.Entries, func(i, j int) bool { return g.Entries[i].Path < g.Entries[j].Path })
	js, err := json.MarshalIndent(g, "", "  ")
	check(err)
	check(os.WriteFile(filepath.Join(out, f.filename+".golden.json"), append(js, '\n'), 0o644))
}

func main() {
	out := flag.String("out", "data", "output directory")
	flag.Parse()

	check(os.MkdirAll(*out, 0o755))
	for _, f := range fixtures() {
		writeFixture(*out, f)
	}
}
