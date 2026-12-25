package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"slices"
	"strings"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/davidbyttow/govips/v2/vips"

	"reearth-serve/thumbnail/objectstore"
	"reearth-serve/thumbnail/source"
)

// Thumbnail sizes mirror core/thumbnail/sizes.ts. Keep these in sync.
type thumbSpec struct {
	Name     string
	LongEdge int
	Quality  int
}

// Ordered largest → smallest so we can build a pyramid (each step downsamples
// from the previous result rather than from the original).
var thumbSpecsLargestFirst = []thumbSpec{
	{Name: "lg", LongEdge: 1280, Quality: 85},
	{Name: "md", LongEdge: 512, Quality: 85},
	{Name: "sm", LongEdge: 128, Quality: 80},
	{Name: "xs", LongEdge: 64, Quality: 80},
}

type generateRequest struct {
	AssetID   string `json:"assetId"`
	VersionID string `json:"versionId,omitempty"`
	SourceKey string `json:"sourceKey"`
	// ContentType is informational; the bytes decide the format.
	ContentType string `json:"contentType,omitempty"`
	// With signed URLs, the request needs no OBJECT_STORE_* configuration.
	objectstore.SignedURLs
}

// objects reads the source of one request and writes its thumbnails.
type objects interface {
	Get(ctx context.Context) (io.ReadCloser, error)
	Put(ctx context.Context, size string, webp []byte) error
}

func (req generateRequest) signed() bool {
	return req.SourceURL != "" || len(req.ThumbnailURLs) > 0
}

// checkNames refuses names that Serve does not make. A signed
// URL already names its object, so the source key is not used beside one.
func (req generateRequest) checkNames() error {
	if err := objectstore.CheckID(req.AssetID); err != nil {
		return fmt.Errorf("assetId: %w", err)
	}
	if req.VersionID != "" {
		if err := objectstore.CheckID(req.VersionID); err != nil {
			return fmt.Errorf("versionId: %w", err)
		}
	}
	if req.signed() {
		return nil
	}
	if err := objectstore.CheckSourceKey(req.SourceKey); err != nil {
		return fmt.Errorf("sourceKey: %w", err)
	}
	return nil
}

func (req generateRequest) check() error {
	if req.AssetID == "" || req.SourceKey == "" {
		return errors.New("missing assetId or sourceKey")
	}
	if err := req.checkNames(); err != nil {
		return err
	}
	if req.signed() && !req.hasEveryURL() {
		return errors.New("missing a signed URL")
	}
	return nil
}

func (req generateRequest) hasEveryURL() bool {
	for _, spec := range thumbSpecsLargestFirst {
		if req.ThumbnailURLs[spec.Name] == "" {
			return false
		}
	}
	return req.SourceURL != ""
}

func (req generateRequest) objects(ctx context.Context) (objects, error) {
	if req.signed() {
		return req.SignedURLs, nil
	}
	client, bucket, err := newS3Client(ctx)
	if err != nil {
		return nil, fmt.Errorf("init s3 client: %w", err)
	}
	return keyedObjects{client, bucket, req}, nil
}

func main() {
	vips.Startup(&vips.Config{
		// ConcurrencyLevel=0 lets libvips pick from CPU count. On a 1/2 vCPU
		// instance that resolves to 1 worker thread, which is what we want —
		// extra threads would just contend on the half-share.
		ConcurrencyLevel: 0,
	})
	defer vips.Shutdown()

	if raw := os.Getenv("THUMBNAIL_REQUEST"); raw != "" {
		os.Exit(runOnce(raw))
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/generate", handleGenerate)

	addr := ":8080"
	log.Printf("thumbnail container listening on %s", addr)
	if err := http.ListenAndServe(addr, mux); err != nil {
		log.Fatalf("server error: %v", err)
	}
}

func handleGenerate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req generateRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, fmt.Sprintf("invalid request: %v", err), http.StatusBadRequest)
		return
	}
	if err := req.check(); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	sizes, err := generateInTime(r.Context(), req)
	if err != nil {
		reason := firstLine(err)
		log.Printf("generate failed for asset=%s version=%s: %s", req.AssetID, req.VersionID, reason)
		var permanent permanentError
		if errors.As(err, &permanent) {
			writeJSON(w, http.StatusUnprocessableEntity, map[string]any{"ok": false, "permanent": true, "error": reason})
			return
		}
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": reason})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "sizes": sizes})
}

func generateInTime(ctx context.Context, req generateRequest) (sizes []string, err error) {
	err = inTime(ctx, func(ctx context.Context) (err error) {
		sizes, err = generate(ctx, req)
		return err
	})
	return sizes, err
}

// firstLine leaves out the stack trace that govips appends.
func firstLine(err error) string {
	line, _, _ := strings.Cut(err.Error(), "\n")
	return line
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// permanentError marks a source that would be refused the same way again.
type permanentError struct{ err error }

func (e permanentError) Error() string { return e.err.Error() }
func (e permanentError) Unwrap() error { return e.err }

// generate returns the sizes it wrote, smallest first.
func generate(ctx context.Context, req generateRequest) ([]string, error) {
	store, err := req.objects(ctx)
	if err != nil {
		return nil, err
	}

	buf, err := readSource(ctx, store)
	if err != nil {
		return nil, err
	}
	img, err := decode(buf)
	if err != nil {
		return nil, err
	}
	defer func() { img.Close() }()

	srcLongEdge := img.Width()
	if img.Height() > srcLongEdge {
		srcLongEdge = img.Height()
	}

	// Sequential pyramid: lg → md → sm → xs. Each step resizes the previous
	// (smaller) result. Sizes larger than the source are skipped, but xs is
	// always emitted (at source dimensions if necessary) so consumers always
	// get at least one thumbnail. libvips decodes on demand, so an undecodable
	// source can also fail here.
	var sizes []string
	for _, spec := range thumbSpecsLargestFirst {
		if spec.LongEdge >= srcLongEdge && spec.Name != "xs" {
			continue
		}

		currentLongEdge := img.Width()
		if img.Height() > currentLongEdge {
			currentLongEdge = img.Height()
		}
		scale := float64(spec.LongEdge) / float64(currentLongEdge)
		if scale > 1 {
			scale = 1
		}
		if scale < 1 {
			if err := img.Resize(scale, vips.KernelLanczos3); err != nil {
				return nil, permanentError{fmt.Errorf("resize %s: %w", spec.Name, err)}
			}
			fixed, err := fixPixels(img)
			if err != nil {
				return nil, permanentError{fmt.Errorf("resize %s: %w", spec.Name, err)}
			}
			img.Close()
			img = fixed
		}

		out, _, err := img.ExportWebp(&vips.WebpExportParams{
			Quality:         spec.Quality,
			ReductionEffort: 4,
		})
		if err != nil {
			return nil, permanentError{fmt.Errorf("encode %s: %w", spec.Name, err)}
		}

		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, permanentError{errStuck}
		}
		if err := store.Put(ctx, spec.Name, out); err != nil {
			return nil, fmt.Errorf("put %s: %w", spec.Name, err)
		}
		sizes = append(sizes, spec.Name)
	}
	log.Printf("generated %d thumbnail(s) for asset=%s version=%s", len(sizes), req.AssetID, req.VersionID)
	slices.Reverse(sizes)
	return sizes, nil
}

func readSource(ctx context.Context, store objects) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, maxRead)
	defer cancel()
	body, err := store.Get(ctx)
	if errors.Is(err, objectstore.ErrNotFound) {
		return nil, permanentError{errors.New("the source file is gone")}
	}
	if err != nil {
		return nil, fmt.Errorf("get source: %w", err)
	}
	defer func() { _ = body.Close() }()

	buf, err := source.Read(body)
	if errors.Is(err, source.ErrFormat) || errors.Is(err, source.ErrTooLarge) {
		return nil, permanentError{err}
	}
	return buf, err
}

// fixPixels computes a resized image once. libvips only records what to do, so
// every size made from it would repeat all the steps before it. govips has no
// call that copies an image into memory, and an uncompressed TIFF in memory
// keeps the pixels, the bands and the profile as they are.
func fixPixels(img *vips.ImageRef) (*vips.ImageRef, error) {
	params := vips.NewTiffExportParams()
	params.Compression = vips.TiffCompressionNone
	params.Predictor = vips.TiffPredictorNone
	buf, _, err := img.ExportTiff(params)
	if err != nil {
		return nil, err
	}
	return vips.NewImageFromBuffer(buf)
}

// decode opens the first frame of an accepted source. govips names the libvips
// loader from DetermineImageType, so libvips does not choose one itself.
func decode(buf []byte) (*vips.ImageRef, error) {
	switch vips.DetermineImageType(buf) {
	case vips.ImageTypeJPEG, vips.ImageTypePNG, vips.ImageTypeWEBP, vips.ImageTypeGIF:
	default:
		return nil, permanentError{source.ErrFormat}
	}
	params := vips.NewImportParams()
	params.NumPages.Set(1)
	img, err := vips.LoadImageFromBuffer(buf, params)
	if err != nil {
		return nil, permanentError{fmt.Errorf("decode source: %w", err)}
	}
	if err := source.CheckDimensions(img.Width(), img.Height()); err != nil {
		img.Close()
		return nil, permanentError{err}
	}
	// Drops what the source says about itself, but not the orientation, which a
	// viewer needs, or the colour profile, which the conversion of CMYK needs.
	// Done here because newer versions of libvips drop the orientation as well
	// when they are told to strip on export.
	if err := img.RemoveMetadata(); err != nil {
		img.Close()
		return nil, fmt.Errorf("decode source: %w", err)
	}
	return img, nil
}

// keyedObjects reaches the object store with the container's own keys.
type keyedObjects struct {
	client *s3.Client
	bucket string
	req    generateRequest
}

func (o keyedObjects) Get(ctx context.Context) (io.ReadCloser, error) {
	src, err := o.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(o.bucket),
		Key:    aws.String(o.req.SourceKey),
	})
	if err != nil {
		return nil, objectstore.CleanError(err)
	}
	return src.Body, nil
}

func (o keyedObjects) Put(ctx context.Context, size string, webp []byte) error {
	_, err := o.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:        aws.String(o.bucket),
		Key:           aws.String(thumbKey(o.req.AssetID, o.req.VersionID, size)),
		Body:          bytes.NewReader(webp),
		ContentType:   aws.String("image/webp"),
		ContentLength: aws.Int64(int64(len(webp))),
	})
	return objectstore.CleanError(err)
}

func thumbKey(assetID, versionID, sizeName string) string {
	if versionID != "" {
		return fmt.Sprintf("assets/%s/v/%s/_thumbs/%s.webp", assetID, versionID, sizeName)
	}
	return fmt.Sprintf("assets/%s/_thumbs/%s.webp", assetID, sizeName)
}

func newS3Client(ctx context.Context) (*s3.Client, string, error) {
	store, err := objectstore.Load(os.Getenv, func(endpoint string) bool {
		return strings.Contains(endpoint, "r2.cloudflarestorage.com")
	})
	if err != nil {
		return nil, "", fmt.Errorf("object store not configured: %w", err)
	}

	cfg, err := config.LoadDefaultConfig(ctx,
		config.WithRegion(store.Region),
		config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(
			store.AccessKeyID, store.SecretAccessKey, "",
		)),
	)
	if err != nil {
		return nil, "", err
	}
	client := s3.NewFromConfig(cfg, func(o *s3.Options) {
		o.UsePathStyle = store.PathStyle
		o.BaseEndpoint = aws.String(store.Endpoint)
	})
	return client, store.Bucket, nil
}
