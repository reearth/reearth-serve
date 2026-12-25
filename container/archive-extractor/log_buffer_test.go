package main

import (
	"bytes"
	"errors"
	"fmt"
	"log"
	"os"
	"runtime"
	"strings"
	"testing"
	"testing/synctest"
)

// longestLogLine runs the archive on a fake clock, so retry delays take no time.
func longestLogLine(t *testing.T, storage ObjectStorage, filename string, archive []byte) int {
	t.Helper()
	var buf bytes.Buffer
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)
	synctest.Test(t, func(t *testing.T) {
		if err := runArchive(t, storage, "a", filename, archive, ExtractionConfig{}); !errors.Is(err, errNothingStored) {
			t.Errorf("Run error = %v, want that nothing was stored", err)
		}
	})
	longest := 0
	for line := range strings.Lines(buf.String()) {
		longest = max(longest, len(line))
	}
	return longest
}

func TestLogLinesCutLongPaths(t *testing.T) {
	long := strings.Repeat("a", 50_000)
	files := map[string]string{long + ".txt": "x", "../" + long: "x"}
	for name, archive := range map[string][]byte{
		"a.zip": buildZipArchive(files),
		"a.tar": buildTarArchive(files),
	} {
		t.Run(name, func(t *testing.T) {
			storage := rejectingStorage{&checkpointStorage{MemoryStorage: NewMemoryStorage()}}
			if got := longestLogLine(t, storage, name, archive); got > 3*errorTextCap {
				t.Errorf("longest log line is %d bytes, want at most %d", got, 3*errorTextCap)
			}
		})
	}
}

func TestLogBufferKeepsBothEnds(t *testing.T) {
	const part = 1 << 20
	var input []byte
	for i := 0; len(input) < 5*part; i++ {
		input = fmt.Appendf(input, "line %d\n", i)
	}
	for _, tc := range []struct {
		name         string
		total, write int
	}{
		{"nothing dropped", 2 * part, 1000},
		{"one byte dropped", 2*part + 1, 1000},
		{"small writes", 5 * part, 1000},
		{"writes larger than a part", 5 * part, part + 12345},
		{"one write", 5 * part, 5 * part},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in := input[:tc.total]
			b := &logBuffer{}
			for rest := in; len(rest) > 0; {
				n, err := b.Write(rest[:min(tc.write, len(rest))])
				if err != nil || n != min(tc.write, len(rest)) {
					t.Fatalf("Write = %d, %v", n, err)
				}
				rest = rest[n:]
			}

			want := string(in)
			if dropped := tc.total - 2*part; dropped > 0 {
				want = fmt.Sprintf("%s\n[... %d bytes dropped ...]\n%s", in[:part], dropped, in[tc.total-part:])
			}
			if got := b.String(); got != want {
				t.Errorf("log is %d bytes, want %d: the first and last MiB around a line with the dropped count", len(got), len(want))
			}
		})
	}
}

func TestLogBufferMemoryDoesNotGrowWithTheLog(t *testing.T) {
	const mib = 1 << 20
	heap := func() uint64 {
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return m.HeapAlloc
	}
	before := heap()
	b := &logBuffer{}
	line := bytes.Repeat([]byte("x"), 1000)
	for range 64 * mib / len(line) {
		_, _ = b.Write(line)
	}
	after := heap()
	runtime.KeepAlive(b)
	if after > before+8*mib {
		t.Errorf("a 64 MiB log holds %d MiB, want at most 8", (after-before)/mib)
	}
}
