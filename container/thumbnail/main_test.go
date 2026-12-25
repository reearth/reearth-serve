package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"hash/crc32"
	"image"
	"image/color/palette"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/davidbyttow/govips/v2/vips"
)

func TestMain(m *testing.M) {
	vips.Startup(&vips.Config{})
	code := m.Run()
	vips.Shutdown()
	os.Exit(code)
}

const testSignature = "0123456789abcdefsignature"

type put struct {
	contentType   string
	authorization string
	body          []byte
}

// store stands in for an S3-compatible object store. Every GET answers source.
type store struct {
	*httptest.Server
	mu   sync.Mutex
	puts map[string]put
	// putAt holds the time of every PUT, in order.
	putAt []time.Time
}

func newStore(t *testing.T, source []byte) *store {
	t.Helper()
	s := &store{puts: map[string]put{}}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(source)
			return
		}
		body, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		defer s.mu.Unlock()
		s.putAt = append(s.putAt, time.Now())
		s.puts[r.URL.Path] = put{r.Header.Get("Content-Type"), r.Header.Get("Authorization"), body}
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *store) signedRequest() map[string]any {
	url := func(key string) string { return s.URL + "/bkt/" + key + "?X-Amz-Signature=" + testSignature }
	return map[string]any{
		"assetId": "a1", "versionId": "v1", "sourceKey": "src", "contentType": "image/png",
		"sourceUrl": url("src"),
		"thumbnailUrls": map[string]string{
			"xs": url("signed/xs"), "sm": url("signed/sm"), "md": url("signed/md"), "lg": url("signed/lg"),
		},
	}
}

func keyedRequest() map[string]any {
	return map[string]any{"assetId": "a1", "versionId": "v1", "sourceKey": "assets/a1/v/v1/src.png", "contentType": "image/png"}
}

func setKeys(t *testing.T, endpoint string) {
	t.Helper()
	t.Setenv("OBJECT_STORE_ENDPOINT", endpoint)
	t.Setenv("OBJECT_STORE_ACCESS_KEY_ID", "test-key")
	t.Setenv("OBJECT_STORE_SECRET_ACCESS_KEY", "test-secret")
	t.Setenv("OBJECT_STORE_BUCKET", "bkt")
	t.Setenv("OBJECT_STORE_PATH_STYLE", "true")
	t.Setenv("AWS_MAX_ATTEMPTS", "1")
}

// refused reports whether an answer is a refusal that a retry cannot change.
func refused(status int, answer string) bool {
	var a struct {
		Permanent bool   `json:"permanent"`
		Error     string `json:"error"`
	}
	return status == http.StatusUnprocessableEntity && json.Unmarshal([]byte(answer), &a) == nil && a.Permanent && a.Error != ""
}

// post runs one /generate request and returns the response with everything logged.
func post(t *testing.T, body map[string]any) (status int, answer, logged string) {
	t.Helper()
	encoded, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	var logs bytes.Buffer
	log.SetOutput(&logs)
	defer log.SetOutput(os.Stderr)
	rec := httptest.NewRecorder()
	handleGenerate(rec, httptest.NewRequest(http.MethodPost, "/generate", bytes.NewReader(encoded)))
	return rec.Code, rec.Body.String(), logs.String()
}

func encodeWith(t *testing.T, encode func(io.Writer, image.Image) error, w, h int) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := encode(&buf, image.NewPaletted(image.Rect(0, 0, w, h), palette.Plan9)); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func pngImage(t *testing.T, w, h int) []byte { return encodeWith(t, png.Encode, w, h) }

func jpegImage(t *testing.T, w, h int) []byte {
	return encodeWith(t, func(w io.Writer, m image.Image) error { return jpeg.Encode(w, m, nil) }, w, h)
}

func gifImage(t *testing.T, w, h int) []byte {
	return encodeWith(t, func(w io.Writer, m image.Image) error { return gif.Encode(w, m, nil) }, w, h)
}

// webpImage is one pixel; Go has no WebP encoder.
func webpImage(t *testing.T) []byte {
	t.Helper()
	b, err := base64.StdEncoding.DecodeString("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// claimSize rewrites a PNG's header to declare other dimensions.
func claimSize(b []byte, w, h uint32) []byte {
	out := bytes.Clone(b)
	binary.BigEndian.PutUint32(out[16:], w)
	binary.BigEndian.PutUint32(out[20:], h)
	binary.BigEndian.PutUint32(out[29:], crc32.ChecksumIEEE(out[12:29]))
	return out
}

func TestGenerateWithSignedURLsNeedsNoKeys(t *testing.T) {
	for name, source := range map[string][]byte{
		"png": pngImage(t, 2000, 1000), "jpeg": jpegImage(t, 2000, 1000), "gif": gifImage(t, 2000, 1000),
	} {
		t.Run(name, func(t *testing.T) {
			s := newStore(t, source)
			if status, answer, _ := post(t, s.signedRequest()); status != http.StatusOK {
				t.Fatalf("status %d: %s", status, answer)
			}
			for size, width := range map[string]int{"xs": 64, "sm": 128, "md": 512, "lg": 1280} {
				got, ok := s.puts["/bkt/signed/"+size]
				if !ok {
					t.Fatalf("no %s thumbnail was written", size)
				}
				if got.contentType != "image/webp" || got.authorization != "" {
					t.Errorf("%s: content type %q, authorization %q", size, got.contentType, got.authorization)
				}
				img, err := vips.NewImageFromBuffer(got.body)
				if err != nil {
					t.Fatalf("%s: %v", size, err)
				}
				if img.Format() != vips.ImageTypeWEBP || img.Width() != width {
					t.Errorf("%s: format %v, width %d", size, img.Format(), img.Width())
				}
				img.Close()
			}
		})
	}
}

func TestGenerateSmallWebPWritesOnlyXS(t *testing.T) {
	s := newStore(t, webpImage(t))
	if status, answer, _ := post(t, s.signedRequest()); status != http.StatusOK {
		t.Fatalf("status %d: %s", status, answer)
	}
	if _, ok := s.puts["/bkt/signed/xs"]; !ok || len(s.puts) != 1 {
		t.Errorf("wrote %d objects, want xs alone", len(s.puts))
	}
}

func TestGenerateWithKeys(t *testing.T) {
	s := newStore(t, pngImage(t, 2000, 1000))
	setKeys(t, s.URL)
	if status, answer, _ := post(t, keyedRequest()); status != http.StatusOK {
		t.Fatalf("status %d: %s", status, answer)
	}
	for _, size := range []string{"xs", "sm", "md", "lg"} {
		if _, ok := s.puts["/bkt/assets/a1/v/v1/_thumbs/"+size+".webp"]; !ok {
			t.Errorf("no %s thumbnail was written", size)
		}
	}
}

func TestGenerateRefusesOtherFormats(t *testing.T) {
	svg := `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>`
	sources := map[string][]byte{
		"svg":               []byte(svg),
		"svg after GIF":     []byte("GIF" + svg),
		"pdf":               []byte("%PDF-1.4\n1 0 obj<<>>endobj\n"),
		"tiff":              []byte("II*\x00\x08\x00\x00\x00\x00\x00\x00\x00\x00\x00"),
		"heif":              []byte("\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic"),
		"avif":              []byte("\x00\x00\x00\x18ftypavif\x00\x00\x00\x00mif1avif"),
		"jp2":               []byte("\x00\x00\x00\x0cjP  \r\n\x87\n\x00\x00\x00\x14ftypjp2 "),
		"jxl":               []byte("\xff\x0a\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"),
		"bmp":               []byte("BM\x3a\x00\x00\x00\x00\x00\x00\x00\x36\x00\x00\x00"),
		"wav":               []byte("RIFF\x24\x00\x00\x00WAVEfmt "),
		"WEBP without RIFF": []byte("%PDF\x24\x00\x00\x00WEBPVP8 "),
		"cut PNG":           []byte("\x89PNG"),
		"empty":             {},
	}
	for name, source := range sources {
		t.Run(name, func(t *testing.T) {
			s := newStore(t, source)
			setKeys(t, s.URL)
			for mode, req := range map[string]map[string]any{"signed": s.signedRequest(), "keys": keyedRequest()} {
				status, answer, _ := post(t, req)
				if !refused(status, answer) {
					t.Errorf("%s: answer %d %.200s, want a refusal", mode, status, answer)
				}
			}
			if len(s.puts) != 0 {
				t.Errorf("wrote %d objects", len(s.puts))
			}
		})
	}
}

func TestGenerateRefusesTooManyPixels(t *testing.T) {
	small := pngImage(t, 10, 10)
	// The screen and the frame both claim the size: libvips drops a screen that
	// is far larger than its frame.
	wide := gifImage(t, 10, 10)
	binary.LittleEndian.PutUint16(wide[6:], 60000)
	binary.LittleEndian.PutUint16(wide[8:], 60000)
	frame := bytes.Index(wide, []byte{0x2c, 0, 0, 0, 0, 10, 0, 10, 0})
	if frame < 0 {
		t.Fatal("no frame in the GIF")
	}
	binary.LittleEndian.PutUint16(wide[frame+5:], 60000)
	binary.LittleEndian.PutUint16(wide[frame+7:], 60000)
	for name, source := range map[string][]byte{"png": claimSize(small, 60000, 60000), "gif": wide} {
		t.Run(name, func(t *testing.T) {
			s := newStore(t, source)
			if status, answer, _ := post(t, s.signedRequest()); !refused(status, answer) {
				t.Errorf("answer %d %.200s, want a refusal", status, answer)
			}
		})
	}
}

// A photo of 12 megapixels: decoding it is nearly all of the work.
func TestGenerateDecodesTheSourceOnce(t *testing.T) {
	s := newStore(t, jpegImage(t, 4000, 3000))
	start := time.Now()
	if status, answer, _ := post(t, s.signedRequest()); status != http.StatusOK {
		t.Fatalf("got %d %s", status, answer)
	}
	if len(s.putAt) != 4 {
		t.Fatalf("wrote %d sizes", len(s.putAt))
	}
	first, rest := s.putAt[0].Sub(start), s.putAt[3].Sub(s.putAt[0])
	if rest > first {
		t.Errorf("the first size took %v and the three smaller ones %v", first, rest)
	}
}

// withMetadata gives a JPEG an EXIF block with an orientation and a
// description, and an XMP packet.
func withMetadata(jpeg []byte) []byte {
	const note = "a private note"
	exif := "Exif\x00\x00MM\x00\x2a\x00\x00\x00\x08\x00\x02" +
		"\x01\x0e\x00\x02\x00\x00\x00\x0f\x00\x00\x00\x26" +
		"\x01\x12\x00\x03\x00\x00\x00\x01\x00\x06\x00\x00" +
		"\x00\x00\x00\x00" + note + "\x00"
	xmp := "http://ns.adobe.com/xap/1.0/\x00<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">" + note + "</x:xmpmeta>"
	out := []byte("\xff\xd8")
	for _, segment := range []string{exif, xmp} {
		out = append(out, 0xff, 0xe1)
		out = binary.BigEndian.AppendUint16(out, uint16(len(segment)+2))
		out = append(out, segment...)
	}
	return append(out, jpeg[2:]...)
}

func TestThumbnailsKeepOnlyTheOrientationOfTheMetadata(t *testing.T) {
	for name, side := range map[string]int{"resized": 600, "not resized": 40} {
		t.Run(name, func(t *testing.T) {
			s := newStore(t, withMetadata(jpegImage(t, side, side)))
			if status, answer, _ := post(t, s.signedRequest()); status != http.StatusOK {
				t.Fatalf("got %d %s", status, answer)
			}
			for path, p := range s.puts {
				if bytes.Contains(p.body, []byte("private note")) {
					t.Errorf("%s holds the note", path)
				}
				img, err := vips.NewImageFromBuffer(p.body)
				if err != nil {
					t.Fatal(err)
				}
				if img.Orientation() != 6 {
					t.Errorf("%s has orientation %d", path, img.Orientation())
				}
				img.Close()
			}
		})
	}
}

func TestFixPixelsChangesNoPixel(t *testing.T) {
	noise := image.NewNRGBA64(image.Rect(0, 0, 300, 200))
	for i := range noise.Pix {
		noise.Pix[i] = byte(i * i >> 3)
	}
	var source bytes.Buffer
	if err := png.Encode(&source, noise); err != nil {
		t.Fatal(err)
	}
	img, err := decode(source.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	defer img.Close()
	if err := img.Resize(0.4, vips.KernelLanczos3); err != nil {
		t.Fatal(err)
	}
	fixed, err := fixPixels(img)
	if err != nil {
		t.Fatal(err)
	}
	defer fixed.Close()
	want, err := img.ToBytes()
	if err != nil {
		t.Fatal(err)
	}
	got, err := fixed.ToBytes()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Error("the pixels differ")
	}
}

func TestGenerateRefusesAJPEGWithTooManyScans(t *testing.T) {
	s := newStore(t, append([]byte("\xff\xd8"), bytes.Repeat([]byte("\xff\xda\x00\x02"), 101)...))
	status, answer, _ := post(t, s.signedRequest())
	if !refused(status, answer) || len(s.puts) > 0 {
		t.Errorf("got %d %s, %d sizes written", status, answer, len(s.puts))
	}
}

func TestGenerateReadsOneFrameOfAnAnimation(t *testing.T) {
	frame := image.NewPaletted(image.Rect(0, 0, 200, 100), palette.Plan9)
	var buf bytes.Buffer
	if err := gif.EncodeAll(&buf, &gif.GIF{Image: []*image.Paletted{frame, frame, frame}, Delay: []int{1, 1, 1}}); err != nil {
		t.Fatal(err)
	}
	s := newStore(t, buf.Bytes())
	if status, answer, _ := post(t, s.signedRequest()); status != http.StatusOK {
		t.Fatalf("status %d: %s", status, answer)
	}
	img, err := vips.NewImageFromBuffer(s.puts["/bkt/signed/xs"].body)
	if err != nil {
		t.Fatal(err)
	}
	defer img.Close()
	if img.Width() != 64 || img.Height() != 32 {
		t.Errorf("thumbnail is %dx%d, want 64x32", img.Width(), img.Height())
	}
}

func TestGenerateReportsTheSizesItWrote(t *testing.T) {
	for name, tc := range map[string]struct {
		source []byte
		want   []string
	}{
		"large": {pngImage(t, 2000, 1000), []string{"xs", "sm", "md", "lg"}},
		"gif":   {gifImage(t, 200, 100), []string{"xs", "sm"}},
		"tiny":  {jpegImage(t, 10, 10), []string{"xs"}},
	} {
		t.Run(name, func(t *testing.T) {
			_, answer, _ := post(t, newStore(t, tc.source).signedRequest())
			var got struct {
				Sizes []string `json:"sizes"`
			}
			if err := json.Unmarshal([]byte(answer), &got); err != nil || !slices.Equal(got.Sizes, tc.want) {
				t.Errorf("answer = %s, want sizes %v", answer, tc.want)
			}
		})
	}
}

func TestGenerateDoesNotRetryAnUndecodableSource(t *testing.T) {
	whole := gifImage(t, 200, 100)
	for name, source := range map[string][]byte{"gif": whole[:12], "png": pngImage(t, 200, 100)[:40]} {
		t.Run(name, func(t *testing.T) {
			status, answer, logged := post(t, newStore(t, source).signedRequest())
			if !refused(status, answer) {
				t.Errorf("answer %d %.200s, want a refusal", status, answer)
			}
			if strings.Contains(answer+logged, "goroutine") {
				t.Errorf("a stack trace in the answer or the log: %.300s", answer+logged)
			}
		})
	}
}

func TestGenerateDoesNotRetryASourceThatIsGone(t *testing.T) {
	gone := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, "<Error><Code>NoSuchKey</Code><Message>"+r.URL.String()+"</Message></Error>")
	}))
	defer gone.Close()
	setKeys(t, gone.URL)
	for mode, req := range map[string]map[string]any{"signed": (&store{Server: gone}).signedRequest(), "keys": keyedRequest()} {
		status, answer, logged := post(t, req)
		if !refused(status, answer) || !strings.Contains(answer, "gone") {
			t.Errorf("%s: answer %d %.200s, want a refusal", mode, status, answer)
		}
		for where, text := range map[string]string{"answer": answer, "log": logged} {
			for _, secret := range []string{testSignature, "X-Amz-", "/src", "<Error>"} {
				if strings.Contains(text, secret) {
					t.Errorf("%s: the %s carries %q: %s", mode, where, secret, text)
				}
			}
		}
	}

	// A thumbnail that the store will not take says nothing about the source.
	req := newStore(t, pngImage(t, 200, 100)).signedRequest()
	req["thumbnailUrls"] = (&store{Server: gone}).signedRequest()["thumbnailUrls"]
	if status, answer, _ := post(t, req); status != http.StatusInternalServerError {
		t.Errorf("put: answer %d %.200s, want 500 to be retried", status, answer)
	}
}

func TestGenerateNeedsEveryURL(t *testing.T) {
	s := newStore(t, pngImage(t, 2000, 1000))
	setKeys(t, s.URL)
	noSource, noLarge, noThumbs := s.signedRequest(), s.signedRequest(), s.signedRequest()
	delete(noSource, "sourceUrl")
	delete(noLarge["thumbnailUrls"].(map[string]string), "lg")
	delete(noThumbs, "thumbnailUrls")
	for name, req := range map[string]map[string]any{"source": noSource, "lg": noLarge, "thumbnails": noThumbs} {
		t.Run(name, func(t *testing.T) {
			if status, answer, _ := post(t, req); status != http.StatusBadRequest {
				t.Errorf("status %d, want 400: %s", status, answer)
			}
			if len(s.puts) != 0 {
				t.Errorf("wrote %d objects", len(s.puts))
			}
		})
	}
}

func TestGenerateRefusesUnsafeNames(t *testing.T) {
	s := newStore(t, pngImage(t, 200, 100))
	setKeys(t, s.URL)
	for _, tc := range []struct {
		name  string
		field string
		value string
		make  func() map[string]any
	}{
		{"asset", "assetId", "../b2", keyedRequest},
		{"version", "versionId", "../../b2", keyedRequest},
		{"source", "sourceKey", "assets/a1/../b2/a.png", keyedRequest},
		{"source elsewhere", "sourceKey", "compat-staging/u1/0", keyedRequest},
		{"asset beside signed URLs", "assetId", "a1/v", s.signedRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := tc.make()
			req[tc.field] = tc.value
			if status, answer, _ := post(t, req); status != http.StatusBadRequest {
				t.Errorf("status %d, want 400: %s", status, answer)
			}
			if len(s.puts) != 0 {
				t.Errorf("wrote %d objects", len(s.puts))
			}
		})
	}
}

func TestGenerateKeepsSignedURLsOutOfErrors(t *testing.T) {
	refusing := func(status int) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Location", r.URL.String())
			w.WriteHeader(status)
			_, _ = io.WriteString(w, "<Error>"+r.URL.String()+"</Error>")
		}))
	}
	denied, redirecting, closed := refusing(http.StatusForbidden), refusing(http.StatusFound), refusing(http.StatusOK)
	defer denied.Close()
	defer redirecting.Close()
	closed.Close()
	good := newStore(t, pngImage(t, 2000, 1000))

	signedBy := func(s *httptest.Server) map[string]any { return (&store{Server: s}).signedRequest() }
	malformed := good.signedRequest()
	malformed["sourceUrl"] = "http://host:port" + testSignature + "/%zz?X-Amz-Signature=" + testSignature
	failingPut := good.signedRequest()
	failingPut["thumbnailUrls"] = signedBy(denied)["thumbnailUrls"]
	unreachablePut := good.signedRequest()
	unreachablePut["thumbnailUrls"] = signedBy(closed)["thumbnailUrls"]

	for name, req := range map[string]map[string]any{
		"get denied": signedBy(denied), "get redirected": signedBy(redirecting), "get unreachable": signedBy(closed),
		"malformed": malformed, "put denied": failingPut, "put unreachable": unreachablePut,
	} {
		t.Run(name, func(t *testing.T) {
			status, answer, logged := post(t, req)
			if status != http.StatusInternalServerError {
				t.Errorf("status %d, want 500", status)
			}
			if !strings.Contains(logged, "generate failed") {
				t.Errorf("the failure was not logged: %q", logged)
			}
			for where, text := range map[string]string{"answer": answer, "log": logged} {
				if strings.Contains(text, testSignature) || strings.Contains(text, "X-Amz-") {
					t.Errorf("the %s carries a signed URL: %s", where, text)
				}
			}
		})
	}
}
