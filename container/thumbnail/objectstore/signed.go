package objectstore

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"time"
)

// ErrNotFound means that the store holds no object under the source's key.
var ErrNotFound = errors.New("the object store has no such object")

// SignedURLs names one source and its thumbnails by presigned URL, so the
// container needs no object store key. A URL is a credential while it lives:
// no error from here contains one.
type SignedURLs struct {
	SourceURL     string            `json:"sourceUrl,omitempty"`
	ThumbnailURLs map[string]string `json:"thumbnailUrls,omitempty"`
}

// signedTransport is used without an http.Client. A client would put the URL
// in its errors and follow a redirect to somewhere the Worker did not sign.
var signedTransport = func() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.ResponseHeaderTimeout = time.Minute
	// Stored bytes are taken as they are, as the S3 client does.
	t.DisableCompression = true
	return t
}()

// Get returns the source.
func (s SignedURLs) Get(ctx context.Context) (io.ReadCloser, error) {
	return do(ctx, http.MethodGet, s.SourceURL, nil)
}

// Put writes the thumbnail of one size.
func (s SignedURLs) Put(ctx context.Context, size string, webp []byte) error {
	body, err := do(ctx, http.MethodPut, s.ThumbnailURLs[size], webp)
	if err != nil {
		return err
	}
	return body.Close()
}

func do(ctx context.Context, method, target string, body []byte) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, method, target, bytes.NewReader(body))
	if err != nil {
		return nil, errors.New("the signed URL is malformed")
	}
	if method == http.MethodPut {
		req.Header.Set("Content-Type", "image/webp")
	}
	res, err := signedTransport.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		_ = res.Body.Close()
		// The store's error document can repeat the signature.
		return nil, answered(res.StatusCode)
	}
	return res.Body, nil
}
