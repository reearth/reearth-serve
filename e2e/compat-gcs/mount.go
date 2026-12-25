package main

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"os"
	"path"
	"slices"
	"strings"

	"cloud.google.com/go/storage"
	"gocloud.dev/blob"
	"gocloud.dev/blob/gcsblob"
	"gocloud.dev/gcp"
	"google.golang.org/api/googleapi"
	"google.golang.org/api/iterator"
	"google.golang.org/api/option"
	htransport "google.golang.org/api/transport/http"
)

type zipEntry struct {
	name   string
	method uint16
	data   []byte
}

func zipOf(entries []zipEntry) ([]byte, error) {
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, e := range entries {
		f, err := w.CreateHeader(&zip.FileHeader{Name: e.name, Method: e.method})
		if err != nil {
			return nil, err
		}
		if _, err := f.Write(e.data); err != nil {
			return nil, err
		}
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// mount uploads an archive the way Re:Earth CMS does, reads its entries with
// the storage client and with gocloud's blob package, and deletes the folder
// one key at a time in a random order.
func mount(ctx context.Context, client *storage.Client, cfg config) error {
	uuid, err := newUUID()
	if err != nil {
		return err
	}
	folder := path.Join("assets", uuid[:2], uuid[2:]) + "/"
	geo := []byte(`{"type":"FeatureCollection","features":[` + strings.Repeat(`{"type":"Feature"},`, 200) + `{}]}`)
	tile := pattern(100_000, 9)
	far := bytes.Repeat([]byte("0123456789abcdef"), 65<<16)
	archive, err := zipOf([]zipEntry{
		{"tiles/", zip.Store, nil},
		{"tiles/a/0.b3dm", zip.Store, tile},
		{"tiles/data.geojson", zip.Deflate, geo},
		{"tiles/far.json", zip.Deflate, far},
		{"__MACOSX/tiles/._data.geojson", zip.Store, []byte("x")},
		{"tiles/.DS_Store", zip.Store, []byte("x")},
	})
	if err != nil {
		return err
	}
	bucket := client.Bucket(cfg.bucket)
	original, err := write(ctx, bucket.Object(folder+"tiles.zip"), "application/zip", "", nil, archive)
	if err != nil {
		return fmt.Errorf("write: %w", err)
	}
	keys := []string{folder + "tiles.zip", folder + "tiles/a/0.b3dm", folder + "tiles/data.geojson", folder + "tiles/far.json"}

	if err := listsAs(ctx, bucket, &storage.Query{Prefix: folder}, keys); err != nil {
		return err
	}
	if err := listsAs(ctx, bucket, &storage.Query{Prefix: folder, Delimiter: "/"}, []string{folder + "tiles.zip", folder + "tiles/"}); err != nil {
		return err
	}
	if err := listsAs(ctx, bucket, &storage.Query{Prefix: folder, StartOffset: folder + "tiles/b"}, keys[2:]); err != nil {
		return err
	}
	fmt.Println("listed: the archive and its 3 entries, whole, delimited and from an offset")

	entry := bucket.Object(folder + "tiles/data.geojson")
	attrs, err := entry.Attrs(ctx)
	if err != nil {
		return fmt.Errorf("entry attrs: %w", err)
	}
	if attrs.Size != int64(len(geo)) || attrs.ContentType != "application/geo+json" || attrs.Generation != original.Generation || len(attrs.MD5) != 0 {
		return fmt.Errorf("entry attrs: got %+v", attrs)
	}
	for key, want := range map[string][]byte{keys[1]: tile, keys[2]: geo} {
		got, _, err := readAll(bucket.Object(key).NewReader(ctx))
		if err != nil || !bytes.Equal(got, want) {
			return fmt.Errorf("read %s: %d bytes of %d, %v", key, len(got), len(want), err)
		}
		for _, r := range [][2]int64{{10, 20}, {int64(len(want)) - 7, -1}, {-9, -1}} {
			start := r[0]
			if start < 0 {
				start += int64(len(want))
			}
			end := int64(len(want))
			if r[1] >= 0 {
				end = start + r[1]
			}
			got, _, err := readAll(bucket.Object(key).NewRangeReader(ctx, r[0], r[1]))
			if err != nil || !bytes.Equal(got, want[start:end]) {
				return fmt.Errorf("range %v of %s: got %d bytes, %v", r, key, len(got), err)
			}
		}
	}
	fmt.Println("entries: attributes, whole reads and ranges match")

	last := len(far) - 9
	for _, offset := range []int{last, -9} {
		got, _, err := readAll(bucket.Object(keys[3]).NewRangeReader(ctx, int64(offset), -1))
		if err != nil || !bytes.Equal(got, far[last:]) {
			return fmt.Errorf("range from %d of a %d byte entry: got %d bytes, %v", offset, len(far), len(got), err)
		}
	}
	fmt.Println("a range more than 64 MiB into a deflated entry: the part")

	if err := readsCompressed(ctx, entry, geo); err != nil {
		return err
	}
	if err := readsWithGocloud(ctx, cfg, folder, keys, geo); err != nil {
		return err
	}

	_, err = write(ctx, entry, "text/plain", "", nil, []byte("mine"))
	var apiErr *googleapi.Error
	if !errors.As(err, &apiErr) || apiErr.Code != http.StatusConflict {
		return fmt.Errorf("write over an entry: want 409, got %v", err)
	}
	fmt.Println("write over an entry: 409")

	rand.Shuffle(len(keys), func(i, j int) { keys[i], keys[j] = keys[j], keys[i] })
	for _, key := range keys {
		if err := bucket.Object(key).Delete(ctx); err != nil {
			return fmt.Errorf("delete %s: %w", key, err)
		}
	}
	if err := listsAs(ctx, bucket, &storage.Query{Prefix: folder}, nil); err != nil {
		return fmt.Errorf("after deletes: %w", err)
	}
	fmt.Println("deleted in a random order: nothing is left")
	return nil
}

func listsAs(ctx context.Context, bucket *storage.BucketHandle, query *storage.Query, want []string) error {
	for _, pageSize := range []int{0, 1} {
		it := bucket.Objects(ctx, query)
		it.PageInfo().MaxSize = pageSize
		var got []string
		for {
			item, err := it.Next()
			if errors.Is(err, iterator.Done) {
				break
			}
			if err != nil {
				return fmt.Errorf("list %+v: %w", *query, err)
			}
			got = append(got, item.Name+item.Prefix)
		}
		if !slices.Equal(got, want) {
			return fmt.Errorf("list %+v by %d: want %q, got %q", *query, pageSize, want, got)
		}
	}
	return nil
}

// readsCompressed reads as CMS proxies an asset, with ReadCompressed(true).
func readsCompressed(ctx context.Context, entry *storage.ObjectHandle, want []byte) error {
	got, attrs, err := readAll(entry.ReadCompressed(true).NewReader(ctx))
	if err != nil {
		return fmt.Errorf("ReadCompressed: %w", err)
	}
	if os.Getenv("E2E_GZIP_PASSTHROUGH") == "false" {
		fmt.Println("gzip passthrough: not checked behind a decoding proxy")
		return nil
	}
	if attrs.ContentEncoding != "gzip" {
		return fmt.Errorf("ReadCompressed: want Content-Encoding gzip, got %q", attrs.ContentEncoding)
	}
	zr, err := gzip.NewReader(bytes.NewReader(got))
	if err != nil {
		return fmt.Errorf("ReadCompressed: %w", err)
	}
	plain, err := io.ReadAll(zr)
	if err != nil || !bytes.Equal(plain, want) {
		return fmt.Errorf("ReadCompressed: %d bytes of %d after gunzip, %v", len(plain), len(want), err)
	}
	fmt.Println("gzip passthrough: the entry's own deflate stream")
	return nil
}

func readsWithGocloud(ctx context.Context, cfg config, folder string, keys []string, geo []byte) error {
	hc, _, err := htransport.NewClient(ctx, option.WithAuthCredentialsFile(option.ServiceAccount, cfg.keyFile), option.WithScopes(storage.ScopeFullControl))
	if err != nil {
		return fmt.Errorf("gocloud http client: %w", err)
	}
	bucket, err := gcsblob.OpenBucket(ctx, &gcp.HTTPClient{Client: *hc}, cfg.bucket, &gcsblob.Options{
		ClientOptions: []option.ClientOption{option.WithEndpoint("http://" + cfg.compatHost + "/storage/v1/")},
	})
	if err != nil {
		return fmt.Errorf("gocloud open: %w", err)
	}
	defer func() { _ = bucket.Close() }()

	var got []string
	it := bucket.List(&blob.ListOptions{Prefix: folder})
	for {
		item, err := it.Next(ctx)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("gocloud list: %w", err)
		}
		got = append(got, item.Key)
	}
	if !slices.Equal(got, keys) {
		return fmt.Errorf("gocloud list: want %q, got %q", keys, got)
	}
	key := folder + "tiles/data.geojson"
	attrs, err := bucket.Attributes(ctx, key)
	if err != nil || attrs.Size != int64(len(geo)) {
		return fmt.Errorf("gocloud attributes: %+v, %v", attrs, err)
	}
	whole, err := bucket.ReadAll(ctx, key)
	if err != nil || !bytes.Equal(whole, geo) {
		return fmt.Errorf("gocloud read: %d bytes of %d, %v", len(whole), len(geo), err)
	}
	r, err := bucket.NewRangeReader(ctx, key, 5, 11, nil)
	if err != nil {
		return fmt.Errorf("gocloud range: %w", err)
	}
	defer func() { _ = r.Close() }()
	part, err := io.ReadAll(r)
	if err != nil || !bytes.Equal(part, geo[5:16]) {
		return fmt.Errorf("gocloud range: got %q, %v", part, err)
	}
	if ok, err := bucket.Exists(ctx, folder+"tiles/none"); ok || err != nil {
		return fmt.Errorf("gocloud exists: %v, %v", ok, err)
	}
	fmt.Println("gocloud blob: list, attributes, read and range match")
	return nil
}
