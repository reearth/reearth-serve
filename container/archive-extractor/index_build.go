package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"log"
	"os"
	"runtime/debug"
)

var (
	// errNeedsPack means that an index over the original cannot describe the
	// archive, but one over a pack can.
	errNeedsPack      = errors.New("the original cannot be indexed")
	errSegmentTooLong = fmt.Errorf("%w: a deflate block is too long", errNeedsPack)
	errUploadStopped  = errors.New("upload stopped")
)

// containerReport is what the Worker API learns about an index.
type containerReport struct {
	Index      string `json:"index"`
	Pack       string `json:"pack,omitempty"`
	EntryCount int    `json:"entryCount"`
	RootPrefix string `json:"rootPrefix"`
	Format     string `json:"format"`
}

// maxIndexAttempts lets a run that was stopped during the build try once more,
// and keeps a build that stops every run from blocking the extraction.
const maxIndexAttempts = 2

// ensureContainerIndex writes the archive's container index unless an earlier
// run did, and reports it. Extraction does not depend on it, so a failure is
// only logged.
func (w *ExtractionWorker) ensureContainerIndex(ctx context.Context, cp *JobCheckpoint) {
	if !w.cfg.ArchiveIndex || w.cfg.ArchiveFormat == "zip" {
		return
	}
	if cp.Container == nil {
		if cp.Phase == "completing" || cp.Phase == "reporting" {
			return
		}
		if cp.IndexAttempts >= maxIndexAttempts {
			log.Printf("container index: not built after %d attempts", cp.IndexAttempts)
			w.deleteUnusedPack(ctx)
			return
		}
		cp.IndexAttempts++
		if err := w.checkpoint.Save(ctx, cp); err != nil {
			log.Printf("container index: not built: %v", w.errorText(err))
			return
		}
		report, err := w.buildContainerIndex(ctx, defaultIndexCaps)
		if err != nil {
			log.Printf("container index: not built: %v", w.errorText(err))
			return
		}
		cp.Container = report
		if err := w.checkpoint.Save(ctx, cp); err != nil {
			log.Printf("container index: not recorded in the checkpoint: %v", w.errorText(err))
		}
		log.Printf("container index: %d entries, format=%s", report.EntryCount, report.Format)
	}
	if err := w.updateJobStatusWithRetry(ctx, "running", 0, 0, withContainer(cp.Container)); err != nil {
		log.Printf("container index: not reported: %v", w.errorText(err))
	}
}

func withContainer(r *containerReport) jobStatusOption {
	return func(p *jobStatusPayload) { p.Container = r }
}

func (w *ExtractionWorker) buildContainerIndex(ctx context.Context, caps indexCaps) (report *containerReport, err error) {
	defer func() {
		if r := recover(); r != nil {
			report, err = nil, fmt.Errorf("panic: %v\n%s", r, debug.Stack())
		}
		if err != nil {
			w.deleteUnusedPack(ctx)
		}
	}()

	source := &pinnedArchive{ObjectStorage: w.storage, key: w.cfg.ArchiveKey}
	index, err := w.indexOriginal(ctx, source, caps)
	packed := false
	if errors.Is(err, errNeedsPack) {
		log.Printf("container index: writing a pack: %v", w.errorText(err))
		packed = true
		index, err = w.writePack(ctx, source, caps)
	}
	if err != nil {
		return nil, err
	}
	defer index.close()

	report = &containerReport{
		Index:      w.indexKey(),
		EntryCount: len(index.order),
		RootPrefix: index.rootPrefix,
		Format:     index.format.String(),
	}
	if packed {
		report.Pack = w.packKey()
	}
	if err := w.putStream(ctx, report.Index, "application/octet-stream", index.writeTo); err != nil {
		return nil, fmt.Errorf("failed to write the index: %w", err)
	}
	return report, nil
}

func (w *ExtractionWorker) indexKey() string { return w.cfg.keyRoot() + "/_archive/container.v2" }

func (w *ExtractionWorker) packKey() string { return w.cfg.keyRoot() + "/_archive/pack.v1" }

// deleteUnusedPack removes a pack that a failed or stopped build left. The
// index is written after its pack, so without an index nothing reads the pack.
// An index stays: an earlier run or job may have reported it.
func (w *ExtractionWorker) deleteUnusedPack(ctx context.Context) {
	if _, err := w.storage.HeadObject(ctx, w.indexKey()); !errors.Is(err, ErrObjectNotFound) {
		return
	}
	if err := w.storage.DeleteObject(ctx, w.packKey()); err != nil {
		log.Printf("container index: %s not deleted: %v", w.packKey(), w.errorText(err))
	}
}

// putStream uploads what write produces. A write that fails or panics leaves no
// object.
func (w *ExtractionWorker) putStream(ctx context.Context, key, contentType string, write func(io.Writer) error) error {
	pr, pw := io.Pipe()
	put := make(chan error, 1)
	go func() {
		err := w.storage.PutObject(ctx, key, pr, -1, contentType, nil)
		_ = pr.CloseWithError(errUploadStopped)
		put <- err
	}()
	writeErr := errUploadStopped
	var putErr error
	func() {
		defer func() {
			_ = pw.CloseWithError(writeErr)
			putErr = <-put
		}()
		buffered := bufio.NewWriterSize(pw, 64<<10)
		if writeErr = write(buffered); writeErr == nil {
			writeErr = buffered.Flush()
		}
	}()
	if writeErr != nil && !errors.Is(writeErr, errUploadStopped) {
		return writeErr
	}
	return errors.Join(putErr, writeErr)
}

// indexBuild gathers an index during one pass over the archive.
type indexBuild struct {
	containerIndex
	w        *ExtractionWorker
	ctx      context.Context
	budget   *extractionBudget
	detector RootPrefixDetector
	spool    *os.File
	spoolBuf *bufio.Writer
}

func (w *ExtractionWorker) newIndexBuild(ctx context.Context, format indexFormat, caps indexCaps, archiveSize int64) (*indexBuild, error) {
	b := &indexBuild{w: w, ctx: ctx, budget: newExtractionBudget(w.cfg.Limits, archiveSize)}
	b.format = format
	b.entries = &entryTable{maxNames: caps.nameBytes}
	b.segments = &segmentTable{caps: caps}
	if format != formatTarGz {
		return b, nil
	}
	var err error
	if b.spool, err = os.CreateTemp("", "index-windows-"); err != nil {
		return nil, fmt.Errorf("failed to create the window file: %w", err)
	}
	// Unlinked at once, so that a killed run leaves nothing behind.
	if err := os.Remove(b.spool.Name()); err != nil {
		b.close()
		return nil, fmt.Errorf("failed to unlink the window file: %w", err)
	}
	b.spoolBuf = bufio.NewWriterSize(b.spool, 1<<20)
	b.segments.windows = b.spoolBuf
	return b, nil
}

func (b *indexBuild) close() {
	if b.spool != nil {
		_ = b.spool.Close()
	}
}

// finish completes the index once the whole archive has been read.
func (b *indexBuild) finish(source *pinnedArchive) error {
	info, err := source.info()
	if err != nil {
		return err
	}
	b.etag, b.sourceSize = info.etag, info.size
	b.rootPrefix = b.detector.Result(b.w.cfg.ArchiveFilename)
	b.order = b.entries.sorted(b.rootPrefix)
	if b.spool != nil {
		if err := b.spoolBuf.Flush(); err != nil {
			return fmt.Errorf("failed to keep a window: %w", err)
		}
		if _, err := b.spool.Seek(0, io.SeekStart); err != nil {
			return err
		}
		b.windows = b.spool
	}
	return nil
}

// watched stops when the run is stopped, and keeps the job's status fresh
// during a long read.
func (b *indexBuild) watched(r io.Reader) io.Reader {
	return readerFunc(func(p []byte) (int, error) {
		if err := b.ctx.Err(); err != nil {
			return 0, err
		}
		b.w.reportIfSilent(b.ctx)
		return r.Read(p)
	})
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

type offsetReader struct {
	r io.Reader
	n int64
}

func (c *offsetReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

// addEntries records every entry of ext. locate reads an entry's data into sink
// and returns where it starts.
func (b *indexBuild) addEntries(ext SequentialExtractor, locate func(e ArchiveEntry, copyData func(io.Writer) (int64, error)) (int64, error)) error {
	return ext.ExtractAllSequential(b.ctx, func(e ArchiveEntry, r io.Reader) error {
		b.recordsSeen++
		if err := b.budget.admit(e); err != nil {
			return err
		}
		b.detector.Observe(e.Path)
		if e.IsDirectory || e.Superseded {
			_, err := io.Copy(io.Discard, b.watched(r))
			return err
		}
		crc := crc32.NewIEEE()
		var size int64
		offset, err := locate(e, func(sink io.Writer) (int64, error) {
			var err error
			size, err = io.Copy(io.MultiWriter(sink, crc), newEntryReader(b.watched(r), e))
			return size, err
		})
		if err != nil {
			return fmt.Errorf("entry %d: %w", e.Index, err)
		}
		return b.entries.add(e.Index, e.Path, indexedData{offset: offset, size: size, crc: crc.Sum32()})
	})
}

// indexOriginal indexes a tar or tar.gz as it is. It fails with errNeedsPack
// for every other format, and for an archive whose data does not lie in the tar
// stream as extraction stores it.
func (w *ExtractionWorker) indexOriginal(ctx context.Context, source *pinnedArchive, caps indexCaps) (*indexBuild, error) {
	var format indexFormat
	switch w.cfg.ArchiveFormat {
	case "tar":
		format = formatTar
	case "tar.gz", "tgz":
		format = formatTarGz
	default:
		return nil, fmt.Errorf("%w: format %s", errNeedsPack, w.cfg.ArchiveFormat)
	}

	body, err := source.GetObject(ctx, w.cfg.ArchiveKey)
	if err != nil {
		return nil, fmt.Errorf("failed to get the archive: %w", err)
	}
	defer func() { _ = body.Close() }()
	info, err := source.info()
	if err != nil {
		return nil, err
	}
	b, err := w.newIndexBuild(ctx, format, caps, info.size)
	if err != nil {
		return nil, err
	}
	if err := b.readTar(source, body, info.size); err != nil {
		b.close()
		return nil, err
	}
	return b, nil
}

func (b *indexBuild) readTar(source *pinnedArchive, body io.Reader, size int64) error {
	stream := &offsetReader{r: b.watched(body)}
	if b.format == formatTarGz {
		gz := newGzipStream(stream.r, &gzipSegments{table: b.segments})
		stream.r = b.w.cfg.Limits.capTarStream(gz, size)
	}
	ext := NewTarExtractor(openedArchive{source, stream}, source.key, uncompressed, b.w.cfg.Limits)
	err := b.addEntries(ext, func(e ArchiveEntry, copyData func(io.Writer) (int64, error)) (int64, error) {
		start := stream.n
		n, err := copyData(io.Discard)
		if err == nil && stream.n-start != n {
			err = fmt.Errorf("%w: a file with holes", errNeedsPack)
		}
		return start, err
	})
	if err != nil {
		return err
	}
	b.logicalSize, b.dataSize = size, size
	if b.format == formatTarGz {
		// The tar may end before the gzip file does, whose last checksum is
		// still to be compared.
		if _, err := io.Copy(io.Discard, stream); err != nil {
			return err
		}
		b.logicalSize = stream.n
	}
	return b.finish(source)
}

// writePack repacks the archive and indexes the pack.
func (w *ExtractionWorker) writePack(ctx context.Context, source *pinnedArchive, caps indexCaps) (*indexBuild, error) {
	size, err := source.HeadObject(ctx, w.cfg.ArchiveKey)
	if err != nil {
		return nil, fmt.Errorf("failed to get archive size: %w", err)
	}
	reader := *w
	reader.storage = source
	extractor, err := reader.createExtractor(ctx)
	if err != nil {
		return nil, err
	}
	ext, ok := extractor.(SequentialExtractor)
	if !ok {
		return nil, fmt.Errorf("format %s cannot be read in order", w.cfg.ArchiveFormat)
	}
	b, err := w.newIndexBuild(ctx, formatPack, caps, size)
	if err != nil {
		return nil, err
	}
	err = w.putStream(ctx, w.packKey(), "application/gzip", func(out io.Writer) error {
		pack, err := newPackWriter(out, b.segments)
		if err != nil {
			return err
		}
		err = b.addEntries(ext, func(e ArchiveEntry, copyData func(io.Writer) (int64, error)) (int64, error) {
			whole := e.Size >= packSegmentBytes
			if whole {
				if err := pack.endSegment(); err != nil {
					return 0, err
				}
			}
			start := pack.offset()
			if _, err := copyData(pack); err != nil {
				return 0, err
			}
			if whole {
				return start, pack.endSegment()
			}
			return start, nil
		})
		if err != nil {
			return err
		}
		if err := pack.finish(); err != nil {
			return err
		}
		b.logicalSize, b.dataSize = pack.logical, pack.written
		if err := b.finish(source); err != nil {
			return err
		}
		if b.sourceSize != size {
			return errSourceChanged
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("failed to write the pack: %w", err)
	}
	return b, nil
}
