package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"path/filepath"
	"strings"
)

// FileEntry represents a single extracted file in the manifest.
type FileEntry struct {
	Path            string `json:"path"`
	Size            int64  `json:"size"`
	ContentType     string `json:"contentType"`
	ContentEncoding string `json:"contentEncoding,omitempty"`
	Hash            string `json:"hash,omitempty"`      // "md5:<hex>"
	SHA256          string `json:"sha256,omitempty"`    // of the stored bytes, after gzip
	Integrity       string `json:"integrity,omitempty"` // set together with SHA256
	Failed          bool   `json:"failed,omitempty"`    // chunks only, see AddFailed
}

// ManifestWriter manages writing manifest chunks and the final manifest to storage.
type ManifestWriter struct {
	storage ObjectStorage
	root    string // the run's key prefix
	chunk   []FileEntry
}

// NewManifestWriter creates a new ManifestWriter.
func NewManifestWriter(storage ObjectStorage, root string) *ManifestWriter {
	return &ManifestWriter{storage: storage, root: root}
}

const manifestChunkSize = 1000

// Add adds a file entry. When the buffer reaches manifestChunkSize,
// it automatically flushes to storage as a chunk.
func (mw *ManifestWriter) Add(ctx context.Context, entry FileEntry, chunkIndex *int) error {
	mw.chunk = append(mw.chunk, entry)
	if len(mw.chunk) >= manifestChunkSize {
		return mw.FlushChunk(ctx, chunkIndex)
	}
	return nil
}

// FlushChunk writes the current buffer as a manifest chunk to storage.
func (mw *ManifestWriter) FlushChunk(ctx context.Context, chunkIndex *int) error {
	if len(mw.chunk) == 0 {
		return nil
	}

	key := fmt.Sprintf("%s/_archive/_manifest_chunks/%06d.jsonl", mw.root, *chunkIndex)
	data := encodeJSONL(mw.chunk)

	if err := mw.storage.PutObject(ctx, key, bytes.NewReader(data), int64(len(data)), "application/x-ndjson", nil); err != nil {
		return fmt.Errorf("failed to write manifest chunk %d: %w", *chunkIndex, err)
	}

	*chunkIndex++
	mw.chunk = mw.chunk[:0]
	return nil
}

// writeFinal streams the chunk lines that merge keeps into _manifest.jsonl.
//
// Chunks are streamed sequentially through an io.Pipe into a single
// PutObject with an unknown content length (size=-1 → multipart). The
// previous implementation io.ReadAll'd every chunk into one bytes.Buffer
// before uploading, which defeated the chunked write entirely: a 500k-file
// archive produces a ~100 MB manifest, and holding it all in RAM on top of
// any other phase-C state OOM'd the default 256 MiB container — on the
// exact workload the chunking was designed to support.
//
// Lines are deduplicated by path while streaming: a resumed extraction
// re-processes entries between the checkpoint's low-water mark and the
// indexes that had already completed, so the same path can appear in two
// chunks. The set of seen paths costs about 100 bytes per file (100 MB at the
// default cap of a million entries), well within the container.
func (mw *ManifestWriter) writeFinal(ctx context.Context, totalChunks int, merge *manifestMerge) error {
	pr, pw := io.Pipe()
	go func() {
		for i := range totalChunks {
			if err := ctx.Err(); err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			key := fmt.Sprintf("%s/_archive/_manifest_chunks/%06d.jsonl", mw.root, i)
			body, err := mw.storage.GetObject(ctx, key)
			if err != nil {
				_ = pw.CloseWithError(fmt.Errorf("failed to read manifest chunk %d: %w", i, err))
				return
			}
			scanner := bufio.NewScanner(body)
			scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
			var copyErr error
			for scanner.Scan() {
				line := merge.keep(scanner.Bytes())
				if line == nil {
					continue
				}
				if _, err := pw.Write(append(line, '\n')); err != nil {
					copyErr = err
					break
				}
			}
			if copyErr == nil {
				copyErr = scanner.Err()
			}
			_ = body.Close()
			if copyErr != nil {
				_ = pw.CloseWithError(fmt.Errorf("failed to copy manifest chunk %d: %w", i, copyErr))
				return
			}
		}
		_ = pw.CloseWithError(merge.finish())
	}()

	if err := mw.storage.PutObject(ctx, mw.finalKey(), pr, -1, "application/x-ndjson", nil); err != nil {
		// Drain the pipe so the producer goroutine unblocks before we return.
		_ = pr.CloseWithError(err)
		return fmt.Errorf("failed to write final manifest: %w", err)
	}

	return nil
}

func (mw *ManifestWriter) finalKey() string {
	return mw.root + "/_archive/_manifest.jsonl"
}

// DeleteChunks removes the chunk objects Finalize merged. It is separate so
// the caller can delete them only after recording that Finalize is done; a
// crash in between would otherwise leave a checkpoint pointing at chunks that
// no longer exist, and every retry of Finalize would fail.
func (mw *ManifestWriter) DeleteChunks(ctx context.Context, totalChunks int) {
	for i := range totalChunks {
		key := fmt.Sprintf("%s/_archive/_manifest_chunks/%06d.jsonl", mw.root, i)
		_ = mw.storage.DeleteObject(ctx, key)
	}
}

func encodeJSONL(entries []FileEntry) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, e := range entries {
		_ = enc.Encode(e)
	}
	return buf.Bytes()
}

// DetectContentType returns a MIME type for a filename based on its extension.
func DetectContentType(filename string) string {
	ext := strings.ToLower(filepath.Ext(filename))

	known := map[string]string{
		".geojson":  "application/geo+json",
		".topojson": "application/json",
		".pbf":      "application/x-protobuf",
		".mvt":      "application/vnd.mapbox-vector-tile",
		".kml":      "application/vnd.google-earth.kml+xml",
		".kmz":      "application/vnd.google-earth.kmz",
		".gml":      "application/gml+xml",
		".czml":     "application/json",
		".glb":      "model/gltf-binary",
		".gltf":     "model/gltf+json",
		".b3dm":     "application/octet-stream",
		".pnts":     "application/octet-stream",
		".i3dm":     "application/octet-stream",
		".cmpt":     "application/octet-stream",
		".terrain":  "application/vnd.quantized-mesh",
		".tif":      "image/tiff",
		".tiff":     "image/tiff",
		".webp":     "image/webp",

		// Static-site payloads. The container image is FROM scratch, so there
		// is no /etc/mime.types and mime.TypeByExtension only knows Go's
		// built-in handful (html, css, js, mjs, json, svg, wasm, images). Fonts,
		// source maps, manifests and plain text would otherwise be served as
		// application/octet-stream.
		".txt":         "text/plain; charset=utf-8",
		".md":          "text/markdown; charset=utf-8",
		".csv":         "text/csv; charset=utf-8",
		".yaml":        "application/yaml",
		".yml":         "application/yaml",
		".xhtml":       "application/xhtml+xml",
		".map":         "application/json",
		".webmanifest": "application/manifest+json",
		".ico":         "image/x-icon",
		".bmp":         "image/bmp",
		".apng":        "image/apng",
		".woff":        "font/woff",
		".woff2":       "font/woff2",
		".ttf":         "font/ttf",
		".otf":         "font/otf",
		".eot":         "application/vnd.ms-fontobject",
		".mp4":         "video/mp4",
		".webm":        "video/webm",
		".mp3":         "audio/mpeg",
		".ogg":         "audio/ogg",
		".wav":         "audio/wav",
	}

	if ct, ok := known[ext]; ok {
		return ct
	}

	if ct := mime.TypeByExtension(ext); ct != "" {
		return ct
	}

	return "application/octet-stream"
}
