package main

import (
	"bytes"
	"errors"
	"io"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// allocatedBy returns the bytes run allocates, freed ones included.
func allocatedBy(run func()) uint64 {
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	run()
	runtime.ReadMemStats(&after)
	return after.TotalAlloc - before.TotalAlloc
}

// szHeader joins bytes and numbers into a header.
func szHeader(parts ...any) []byte {
	b := szBytes{sevenZipHeaderID}
	for _, part := range parts {
		switch v := part.(type) {
		case byte:
			b.raw(v)
		case []byte:
			b.raw(v...)
		case int:
			b.number(uint64(v))
		}
	}
	return b
}

// szOneFolder is a header up to the stream counts: one Copy folder of size
// bytes that has streams files.
func szOneFolder(size, streams int) []any {
	return []any{
		byte(sevenZipMainStreams), byte(sevenZipPackInfo), 0, 1, byte(sevenZipSize), size, byte(sevenZipEnd),
		byte(sevenZipUnpackInfo), byte(sevenZipFolderID), 1, byte(0), 1, []byte{1, 0},
		byte(sevenZipUnpackSizes), size, byte(sevenZipEnd),
		byte(sevenZipSubStreams), byte(sevenZipStreamCounts), streams,
	}
}

func TestSevenZipCountsAreCheckedBeforeAllocating(t *testing.T) {
	const maxEntries = 1_000_000
	for name, header := range map[string]func(n int) []byte{
		"packed streams": func(n int) []byte {
			return szHeader(byte(sevenZipMainStreams), byte(sevenZipPackInfo), 0, n, byte(sevenZipSize))
		},
		"folders": func(n int) []byte {
			return szHeader(byte(sevenZipMainStreams), byte(sevenZipUnpackInfo), byte(sevenZipFolderID), n, byte(0))
		},
		"streams": func(n int) []byte { return szHeader(szOneFolder(10, n)...) },
		"files":   func(n int) []byte { return szHeader(byte(sevenZipFilesInfo), n) },
	} {
		t.Run(name, func(t *testing.T) {
			parse := func(n int) (err error) {
				allocated := allocatedBy(func() {
					_, err = parseSevenZipHeader(header(n), 1000, ExtractionLimits{MaxEntries: maxEntries}.withDefaults())
				})
				if allocated > 1<<20 {
					t.Errorf("a count of %d in a short header allocated %d bytes", n, allocated)
				}
				return err
			}
			if err := parse(maxEntries + 1); !errors.Is(err, errArchiveLimit) || !strings.Contains(err.Error(), envMaxArchiveEntries) {
				t.Errorf("above the entry cap: %v, want errArchiveLimit naming %s", err, envMaxArchiveEntries)
			}
			if err := parse(maxEntries); err == nil || errors.Is(err, errArchiveLimit) {
				t.Errorf("at the entry cap: %v, want the header reported as short", err)
			}
		})
	}
}

func TestSevenZipStreamsOfAllFoldersCountTogether(t *testing.T) {
	empty := szFolder{coders: []szCoder{szCopy()}, files: []szFile{{name: "a"}, {name: "b"}, {name: "c"}}}
	_, header := szArchive{folders: []szFolder{empty, empty}}.parts(t)
	for entries, refused := range map[int]bool{5: true, 6: false} {
		_, err := parseSevenZipHeader(header, 1000, ExtractionLimits{MaxEntries: entries}.withDefaults())
		if errors.Is(err, errArchiveLimit) != refused {
			t.Errorf("6 files with a cap of %d: %v", entries, err)
		}
	}
	files := header[slices.Index(header, sevenZipFilesInfo):]
	header = append(bytes.Clone(header[:len(header)-len(files)]), sevenZipEnd)
	if _, err := parseSevenZipHeader(header, 1000, ExtractionLimits{MaxEntries: 5}.withDefaults()); !errors.Is(err, errArchiveLimit) {
		t.Errorf("6 streams with a cap of 5: %v, want errArchiveLimit", err)
	}
}

func TestSevenZipStreamSizesAreCheckedBeforeAllocating(t *testing.T) {
	const folders, streams = 200, 1500
	parts := []any{byte(sevenZipMainStreams), byte(sevenZipPackInfo), 0, folders, byte(sevenZipSize)}
	ones := slices.Repeat([]any{1}, folders)
	parts = append(append(parts, ones...), byte(sevenZipEnd), byte(sevenZipUnpackInfo), byte(sevenZipFolderID), folders, byte(0))
	for range folders {
		parts = append(parts, 1, []byte{1, 0})
	}
	parts = append(append(append(parts, byte(sevenZipUnpackSizes)), ones...), byte(sevenZipEnd), byte(sevenZipSubStreams), byte(sevenZipStreamCounts))
	parts = append(parts, slices.Repeat([]any{streams}, folders)...)
	header := szHeader(append(parts, byte(sevenZipSize), make([]byte, streams))...)

	var err error
	if allocated := allocatedBy(func() { _, err = parseSevenZipHeader(header, 1000, defaultExtractionLimits) }); allocated > 1<<20 {
		t.Errorf("%d streams in a header of %d bytes allocated %d bytes", folders*streams, len(header), allocated)
	}
	if !errors.Is(err, errSevenZipShort) {
		t.Errorf("parse = %v, want errSevenZipShort", err)
	}
}

func TestSevenZipHeaderSizeCap(t *testing.T) {
	start := szWrap(nil, nil)
	resize := func(size uint64) []byte {
		b := bytes.Clone(start)
		putStartHeaderSize(b, size)
		return b
	}
	_, err := extractSevenZip(t, resize(maxSevenZipHeader+1), ExtractionConfig{})
	if !errors.Is(err, errArchiveLimit) {
		t.Errorf("header above the cap: %v, want errArchiveLimit", err)
	}
	if allocated := allocatedBy(func() { _, err = extractSevenZip(t, resize(maxSevenZipHeader), ExtractionConfig{}) }); allocated > 1<<20 {
		t.Errorf("a header size past the end of the archive allocated %d bytes", allocated)
	}
	if !errors.Is(err, errSevenZipCutShort) {
		t.Errorf("header at the cap: %v, want errSevenZipCutShort", err)
	}
}

func szEncodedHeader(size int) []byte {
	info := szHeader(
		byte(sevenZipPackInfo), 0, 1, byte(sevenZipSize), 4, byte(sevenZipEnd),
		byte(sevenZipUnpackInfo), byte(sevenZipFolderID), 1, byte(0), 1, []byte{1, 0},
		byte(sevenZipUnpackSizes), size, byte(sevenZipEnd), byte(sevenZipEnd))
	info[0] = sevenZipEncodedHeaderID
	return szWrap([]byte("data"), info)
}

func TestSevenZipDecodedHeaderSizeCap(t *testing.T) {
	_, err := extractSevenZip(t, szEncodedHeader(maxSevenZipHeader+1), ExtractionConfig{})
	if !errors.Is(err, errArchiveLimit) {
		t.Errorf("decoded header above the cap: %v, want errArchiveLimit", err)
	}
	if allocated := allocatedBy(func() { _, err = extractSevenZip(t, szEncodedHeader(maxSevenZipHeader), ExtractionConfig{}) }); allocated > 1<<20 {
		t.Errorf("a false header size allocated %d bytes", allocated)
	}
	if !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Errorf("decoded header at the cap: %v, want io.ErrUnexpectedEOF", err)
	}
}

func TestSevenZipCoderCap(t *testing.T) {
	for coders, refused := range map[int]bool{maxSevenZipCoders: false, maxSevenZipCoders + 1: true} {
		archive := szArchive{folders: []szFolder{{
			coders: slices.Repeat([]szCoder{szCopy()}, coders),
			files:  []szFile{{name: "a", data: "data"}},
		}}}.bytes(t)
		_, err := extractSevenZip(t, archive, ExtractionConfig{})
		if errors.Is(err, errArchiveLimit) != refused || (!refused && err != nil) {
			t.Errorf("%d coders: %v", coders, err)
		}
	}
}

func TestSevenZipNameCap(t *testing.T) {
	for length, refused := range map[int]bool{maxSevenZipName: false, maxSevenZipName + 1: true} {
		_, header := szArchive{withoutData: []szFile{{name: strings.Repeat("a", length)}}}.parts(t)
		_, err := parseSevenZipHeader(header, 0, defaultExtractionLimits)
		if errors.Is(err, errArchiveLimit) != refused || (!refused && err != nil) {
			t.Errorf("name of %d characters: %v", length, err)
		}
	}
}

func TestSevenZipBytesBetweenCodersAreCapped(t *testing.T) {
	zeros := strings.Repeat("\x00", 1<<20)
	// The outer coder stops after two bytes, so the file size does not show
	// what the inner one may write.
	short := szDelta(1)
	short.encode = func(testing.TB, []byte) []byte { return []byte(zeros) }
	archive := szArchive{folders: []szFolder{
		{coders: []szCoder{szDeflate(), short}, files: []szFile{{name: "a", data: "ab"}}},
		{coders: []szCoder{szDeflate(), short}, files: []szFile{{name: "b", data: "ab"}}},
	}}.bytes(t)
	_, err := extractSevenZip(t, archive, ExtractionConfig{Limits: ExtractionLimits{MaxTotalBytes: 2 << 20}})
	if !errors.Is(err, errNothingStored) || !strings.Contains(err.Error(), "crc32 mismatch") {
		t.Errorf("at the cap: %v, want the files to be read and refused for their data", err)
	}
	_, err = extractSevenZip(t, archive, ExtractionConfig{Limits: ExtractionLimits{MaxTotalBytes: 2<<20 - 1}})
	if !errors.Is(err, errArchiveLimit) || !strings.Contains(err.Error(), envMaxExtractedBytes) {
		t.Errorf("above the cap: %v, want errArchiveLimit naming %s", err, envMaxExtractedBytes)
	}
}

func TestSevenZipExtractionCaps(t *testing.T) {
	archive := szArchive{
		withoutData: []szFile{{name: "d", directory: true}},
		folders:     []szFolder{{coders: []szCoder{szCopy()}, files: []szFile{{name: "a", data: "12345"}, {name: "b", data: "12345"}}}},
	}.bytes(t)
	for _, tc := range []struct {
		name    string
		limits  ExtractionLimits
		refused string
	}{
		{"at the caps", ExtractionLimits{MaxEntries: 3, MaxTotalBytes: 10}, ""},
		{"entries", ExtractionLimits{MaxEntries: 2}, envMaxArchiveEntries},
		{"bytes", ExtractionLimits{MaxTotalBytes: 9}, envMaxExtractedBytes},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mem := NewMemoryStorage()
			err := runArchive(t, mem, "a", "a.7z", archive, ExtractionConfig{Limits: tc.limits})
			if tc.refused == "" {
				assertExtracted(t, err, mem, "a", 2)
			} else {
				assertRefused(t, err, mem, "a", tc.refused)
			}
		})
	}
}

func TestSevenZipDecoderMemoryCap(t *testing.T) {
	const mib = 1 << 20
	folder := func(size int, coders ...szCoder) szArchive {
		return szArchive{folders: []szFolder{{coders: coders, files: []szFile{{name: "a.png", data: strings.Repeat("\x00", size)}}}}}
	}
	// Code 40 is a dictionary of 4 GiB.
	for _, tc := range []struct {
		name    string
		archive szArchive
		limit   int64
		refused bool
	}{
		{"LZMA cut to the data", folder(mib, szLZMA(1<<32-1)), mib, false},
		{"LZMA above the cap", folder(mib+1, szLZMA(1<<32-1)), mib, true},
		{"LZMA2 cut to the data", folder(mib, szLZMA2(40)), mib, false},
		{"LZMA2 above the cap", folder(mib+1, szLZMA2(40)), mib, true},
		{"small dictionary for large data", folder(3*mib, szLZMA2(16)), mib, false},
		{"two dictionaries together", folder(mib, szLZMA2(40), szLZMA2(40)), mib, true},
		{"compressed header", szArchive{encoded: []szCoder{szLZMA2(40)}, withoutData: []szFile{{name: strings.Repeat("a", 5000)}}}, 8 << 10, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mem := NewMemoryStorage()
			err := runArchive(t, mem, "a", "a.7z", tc.archive.bytes(t), ExtractionConfig{Limits: ExtractionLimits{MaxDecoderMemory: tc.limit}})
			if tc.refused {
				assertRefused(t, err, mem, "a", envMaxDecoderMemory)
			} else {
				assertExtracted(t, err, mem, "a", 1)
			}
		})
	}
}

func TestSevenZipFalseSizesAllocateLittle(t *testing.T) {
	const declared = 1 << 30
	lzma2 := szLZMA2(40)
	header := szHeader(
		byte(sevenZipMainStreams), byte(sevenZipPackInfo), 0, 1, byte(sevenZipSize), 5, byte(sevenZipEnd),
		byte(sevenZipUnpackInfo), byte(sevenZipFolderID), 1, byte(0), 1, []byte{0x21, 0x21}, 1, lzma2.props,
		byte(sevenZipUnpackSizes), declared, byte(sevenZipEnd), byte(sevenZipEnd),
		byte(sevenZipFilesInfo), 1, byte(sevenZipNames), 5, []byte{0, 'a', 0, 0, 0}, byte(sevenZipEnd), byte(sevenZipEnd))
	archive := szWrap([]byte{1, 0, 0, 'x', 0}, header)
	var err error
	mem := NewMemoryStorage()
	if allocated := allocatedBy(func() { err = runArchive(t, mem, "a", "a.7z", archive, ExtractionConfig{}) }); allocated > 2<<20 {
		t.Errorf("one byte of data declared as %d allocated %d bytes", declared, allocated)
	}
	if err == nil {
		t.Error("a folder shorter than declared was accepted")
	}
}

func TestSevenZipInvalidHeaders(t *testing.T) {
	const files, names = byte(sevenZipFilesInfo), byte(sevenZipNames)
	name := func(units ...byte) []byte { return append([]byte{0}, units...) }
	named := func(n int, name []byte) []byte {
		return szHeader(files, n, byte(sevenZipEmptyStream), 1, []byte{0xff}, names, len(name), name, byte(sevenZipEnd), byte(sevenZipEnd))
	}
	twoCoders := func(connection ...any) []byte {
		parts := []any{
			byte(sevenZipMainStreams), byte(sevenZipPackInfo), 0, 1, byte(sevenZipSize), 1, byte(sevenZipEnd),
			byte(sevenZipUnpackInfo), byte(sevenZipFolderID), 1, byte(0), 2, []byte{1, 0, 1, 0},
		}
		return szHeader(append(parts, connection...)...)
	}
	threeCoders := szHeader(
		byte(sevenZipMainStreams), byte(sevenZipUnpackInfo), byte(sevenZipFolderID), 1, byte(0), 3, []byte{1, 0, 1, 0, 1, 0}, 1, 2, 2, 1)

	valid := named(1, name('a', 0, 0, 0))
	if _, err := parseSevenZipHeader(valid, 0, defaultExtractionLimits); err != nil {
		t.Fatalf("a valid header is refused: %v", err)
	}
	for _, tc := range []struct {
		name    string
		header  []byte
		message string
	}{
		{"no name", szHeader(files, 1, byte(sevenZipEnd), byte(sevenZipEnd)), "unexpected end"},
		{"odd name", named(1, name('a', 0, 0)), "cut short"},
		{"zero in a name", named(1, name('a', 0, 0, 0, 'b', 0, 0, 0)), "2 names for 1 files"},
		{"name without its end", named(1, name('a', 0)), "0 names for 1 files"},
		{"low surrogate alone", named(1, name(0, 0xdc, 0, 0)), "not valid UTF-16"},
		{"high surrogate alone", named(1, name(0, 0xd8, 'a', 0, 0, 0)), "not valid UTF-16"},
		{"high surrogate at the end", named(1, name(0, 0xd8, 0, 0)), "not valid UTF-16"},
		{"two high surrogates", named(1, name(0, 0xd8, 0, 0xd8, 0, 0xdc, 0, 0)), "not valid UTF-16"},
		{"names in another stream", named(1, []byte{1, 'a', 0, 0, 0}), "separate stream"},
		{"names twice", szHeader(files, 1, names, 5, name('a', 0, 0, 0), names, 5, name('a', 0, 0, 0)), "listed twice"},
		{"vector of the wrong size", szHeader(files, 1, byte(sevenZipEmptyStream), 2, []byte{0x80, 0}, names, 5, name('a', 0, 0, 0), byte(sevenZipEnd)), "2 bytes for 1 files"},
		{"empty files before empty streams", szHeader(files, 1, byte(sevenZipEmptyFile), 0, byte(sevenZipEmptyStream), 1, []byte{0x80}, names, 5, name('a', 0, 0, 0), byte(sevenZipEnd)), "0 bytes for 1 files"},
		{"file without a stream", szHeader(files, 1, names, 5, name('a', 0, 0, 0), byte(sevenZipEnd), byte(sevenZipEnd)), "1 files have data"},
		{"data after the end", append(named(1, name('a', 0, 0, 0)), 0), "after the end"},
		{"files larger than the folder", szHeader(append(szOneFolder(10, 2), byte(sevenZipSize), 11, byte(sevenZipEnd))...), "larger than their folder"},
		{"packed data past the end", szHeader(byte(sevenZipMainStreams), byte(sevenZipPackInfo), 900, 1, byte(sevenZipSize), 69), "cut short"},
		{"packed offset past the end", szHeader(byte(sevenZipMainStreams), byte(sevenZipPackInfo), 969, 1, byte(sevenZipSize), 0), "cut short"},
		{"size above MaxInt64", szHeader(byte(sevenZipMainStreams), byte(sevenZipPackInfo), -1), "out of range"},
		{"no coders", szHeader(byte(sevenZipMainStreams), byte(sevenZipUnpackInfo), byte(sevenZipFolderID), 1, byte(0), 0), "without coders"},
		{"coder connected to itself", threeCoders, "in a circle"},
		{"connection out of range", twoCoders(2, 0), "invalid coder connection"},
		{"output out of range", twoCoders(0, 2), "invalid coder connection"},
		{"fewer packed streams than folders", szHeader(
			byte(sevenZipMainStreams), byte(sevenZipUnpackInfo), byte(sevenZipFolderID), 1, byte(0), 1, []byte{1, 0},
			byte(sevenZipUnpackSizes), 1, byte(sevenZipEnd), byte(sevenZipEnd)), "0 packed streams for 1 folders"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := parseSevenZipHeader(tc.header, 1000, defaultExtractionLimits)
			if err == nil || !strings.Contains(err.Error(), tc.message) {
				t.Errorf("parse = %v, want %q", err, tc.message)
			}
		})
	}
}

func TestSevenZipNamesDecodeSurrogatePairs(t *testing.T) {
	want := "地図/𠮷野家😀.txt"
	got, err := extractSevenZip(t, szArchive{withoutData: []szFile{{name: want}}}.bytes(t), ExtractionConfig{})
	assertFiles(t, got, err, map[string]string{want: ""})
}

func TestSevenZipNumbers(t *testing.T) {
	for _, tc := range []struct {
		encoded []byte
		want    uint64
	}{
		{[]byte{0x7f}, 0x7f},
		{[]byte{0x81, 0x02}, 0x0102},
		{[]byte{0xc1, 0x02, 0x03}, 0x010302},
		{[]byte{0xfe, 1, 2, 3, 4, 5, 6, 7}, 0x07060504030201},
		{[]byte{0xff, 1, 2, 3, 4, 5, 6, 7, 8}, 0x0807060504030201},
	} {
		p := sevenZipParser{b: tc.encoded}
		if got, err := p.number(); err != nil || got != tc.want || len(p.b) != 0 {
			t.Errorf("number(%x) = %#x, %v, want %#x", tc.encoded, got, err, tc.want)
		}
		p = sevenZipParser{b: tc.encoded[:len(tc.encoded)-1]}
		if _, err := p.number(); err == nil {
			t.Errorf("number(%x) without its last byte was accepted", tc.encoded)
		}
	}
}

func TestSevenZipCodersOfAllFoldersAreBounded(t *testing.T) {
	const maxEntries = 100
	header := func(folders, coders int) []byte {
		parts := []any{byte(sevenZipMainStreams), byte(sevenZipUnpackInfo), byte(sevenZipFolderID), folders, byte(0)}
		for range folders {
			parts = append(parts, coders)
			for range coders {
				parts = append(parts, []byte{1, 0})
			}
			for i := range coders - 1 {
				parts = append(parts, i+1, i)
			}
		}
		return szHeader(parts...)
	}
	for _, tc := range []struct {
		folders, coders int
		refused         bool
	}{{1, maxSevenZipCoders, false}, {maxEntries, codersPerSevenZipFile, false}, {maxEntries, codersPerSevenZipFile + 1, true}} {
		_, err := parseSevenZipHeader(header(tc.folders, tc.coders), 1<<20, ExtractionLimits{MaxEntries: maxEntries}.withDefaults())
		if err == nil || errors.Is(err, errArchiveLimit) != tc.refused {
			t.Errorf("%d folders of %d coders: %v, want refused for its coders = %v", tc.folders, tc.coders, err, tc.refused)
		}
	}
}
