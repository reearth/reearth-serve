package main

import (
	"path/filepath"
	"strings"
	"testing"
)

// The original of these formats cannot be read from the middle.
func TestOtherFormatsGetAPack(t *testing.T) {
	paths, err := filepath.Glob("testdata/*.tar.*")
	if err != nil {
		t.Fatal(err)
	}
	sevenZips, err := filepath.Glob(sevenZipFixtures + "*.7z")
	if err != nil {
		t.Fatal(err)
	}
	tested := map[string]bool{}
	for _, path := range append(paths, sevenZips...) {
		name := filepath.Base(path)
		if name == "zeros.tar.bz2" || name == "arm.tar.xz" || strings.Contains(name, "ppmd") {
			continue
		}
		t.Run(name, func(t *testing.T) {
			run := runIndexed(t, name, readFile(t, path), ExtractionConfig{})
			if run.pack == nil {
				t.Fatal("no pack was written")
			}
			if len(run.parsed.entries) == 0 {
				t.Fatal("the index lists nothing")
			}
			run.assertSameAsExtracted(t)
		})
		tested[DetectArchiveFormat(name)] = true
	}
	for _, format := range []string{"tar.bz2", "tar.xz", "tar.zst", "7z"} {
		if !tested[format] {
			t.Errorf("no %s archive was tested", format)
		}
	}
}
