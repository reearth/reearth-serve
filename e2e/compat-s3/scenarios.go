package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/s3/manager"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"gocloud.dev/blob"
	"gocloud.dev/blob/s3blob"
)

func objects(ctx context.Context, cfg config) error {
	client := cfg.client(cfg.key)
	body := []byte("hello, S3 reader")
	name := "dir/été & co+1.txt"

	if _, err := client.HeadBucket(ctx, &s3.HeadBucketInput{Bucket: &cfg.bucket}); err != nil {
		return fmt.Errorf("head bucket: %w", err)
	}
	put, err := client.PutObject(ctx, &s3.PutObjectInput{
		Bucket: &cfg.bucket, Key: &name, Body: bytes.NewReader(body),
		ContentType: aws.String("text/plain"), Metadata: map[string]string{"owner": "e2e"}, IfNoneMatch: aws.String("*"),
	})
	if err != nil {
		return fmt.Errorf("put: %w", err)
	}
	if err := cfg.expectBody(ctx, client, name, body); err != nil {
		return err
	}
	fmt.Println("put and get: bytes match, ETag is their MD5")

	head, err := client.HeadObject(ctx, &s3.HeadObjectInput{Bucket: &cfg.bucket, Key: &name})
	if err != nil {
		return fmt.Errorf("head: %w", err)
	}
	if aws.ToInt64(head.ContentLength) != int64(len(body)) || head.Metadata["owner"] != "e2e" || aws.ToString(head.ContentType) != "text/plain" ||
		aws.ToString(head.ETag) != aws.ToString(put.ETag) {
		return fmt.Errorf("head: unexpected attributes %+v", head)
	}
	fmt.Println("head: size, type, metadata and ETag match")

	ranged, err := client.GetObject(ctx, &s3.GetObjectInput{Bucket: &cfg.bucket, Key: &name, Range: aws.String("bytes=7-8")})
	if err != nil {
		return fmt.Errorf("range: %w", err)
	}
	part, _ := io.ReadAll(ranged.Body)
	fmt.Printf("range: %s of %s\n", part, aws.ToString(ranged.ContentRange))

	_, err = client.PutObject(ctx, &s3.PutObjectInput{Bucket: &cfg.bucket, Key: &name, Body: bytes.NewReader(body), IfNoneMatch: aws.String("*")})
	if err := expectCode("create over an existing key", err, "PreconditionFailed"); err != nil {
		return err
	}
	_, err = client.GetObject(ctx, &s3.GetObjectInput{Bucket: &cfg.bucket, Key: aws.String("missing")})
	if err := expectCode("missing key", err, "NoSuchKey"); err != nil {
		return err
	}

	copied := "copies/a.txt"
	source := cfg.bucket + "/dir/%C3%A9t%C3%A9%20%26%20co%2B1.txt"
	if _, err := client.CopyObject(ctx, &s3.CopyObjectInput{Bucket: &cfg.bucket, Key: &copied, CopySource: &source}); err != nil {
		return fmt.Errorf("copy: %w", err)
	}
	if err := cfg.expectBody(ctx, client, copied, body); err != nil {
		return err
	}
	fmt.Println("copy: bytes match")

	for i := range 5 {
		k := fmt.Sprintf("page/%d.txt", i)
		if _, err := client.PutObject(ctx, &s3.PutObjectInput{Bucket: &cfg.bucket, Key: &k, Body: strings.NewReader(k)}); err != nil {
			return fmt.Errorf("put %s: %w", k, err)
		}
	}
	var keys []string
	pages := 0
	pager := s3.NewListObjectsV2Paginator(client, &s3.ListObjectsV2Input{Bucket: &cfg.bucket, Prefix: aws.String("page/"), MaxKeys: aws.Int32(2)})
	for pager.HasMorePages() {
		page, err := pager.NextPage(ctx)
		if err != nil {
			return fmt.Errorf("list: %w", err)
		}
		pages++
		for _, object := range page.Contents {
			keys = append(keys, aws.ToString(object.Key))
		}
	}
	fmt.Printf("list: %d keys in %d pages\n", len(keys), pages)
	top, err := client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{Bucket: &cfg.bucket, Delimiter: aws.String("/")})
	if err != nil {
		return fmt.Errorf("list folders: %w", err)
	}
	var folders []string
	for _, p := range top.CommonPrefixes {
		folders = append(folders, aws.ToString(p.Prefix))
	}
	fmt.Printf("folders: %s\n", strings.Join(folders, " "))

	var doomed []types.ObjectIdentifier
	for _, k := range append(keys, name, copied) {
		doomed = append(doomed, types.ObjectIdentifier{Key: aws.String(k)})
	}
	gone, err := client.DeleteObjects(ctx, &s3.DeleteObjectsInput{Bucket: &cfg.bucket, Delete: &types.Delete{Objects: doomed}})
	if err != nil {
		return fmt.Errorf("delete objects: %w", err)
	}
	left, err := client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{Bucket: &cfg.bucket})
	if err != nil {
		return err
	}
	fmt.Printf("delete objects: %d deleted, %d errors, %d left\n", len(gone.Deleted), len(gone.Errors), len(left.Contents))
	return nil
}

func multipart(ctx context.Context, cfg config) error {
	client := cfg.client(cfg.key)
	body := randomBytes(12<<20 + 17)
	name := "large.bin"
	uploader := manager.NewUploader(client, func(u *manager.Uploader) { u.PartSize = 5 << 20; u.Concurrency = 3 })
	if _, err := uploader.Upload(ctx, &s3.PutObjectInput{Bucket: &cfg.bucket, Key: &name, Body: bytes.NewReader(body)}); err != nil {
		return fmt.Errorf("manager upload: %w", err)
	}
	if err := cfg.expectBody(ctx, client, name, body); err != nil {
		return err
	}
	buffer := manager.NewWriteAtBuffer(nil)
	downloader := manager.NewDownloader(client, func(d *manager.Downloader) { d.PartSize = 5 << 20; d.Concurrency = 3 })
	if _, err := downloader.Download(ctx, buffer, &s3.GetObjectInput{Bucket: &cfg.bucket, Key: &name}); err != nil {
		return fmt.Errorf("manager download: %w", err)
	}
	if !bytes.Equal(buffer.Bytes(), body) {
		return errors.New("manager download: bytes differ")
	}
	fmt.Println("manager: 3 parts up and down, bytes match")

	joined := "joined.bin"
	created, err := client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{Bucket: &cfg.bucket, Key: &joined})
	if err != nil {
		return fmt.Errorf("create: %w", err)
	}
	tail := []byte("tail")
	second, err := client.UploadPart(ctx, &s3.UploadPartInput{
		Bucket: &cfg.bucket, Key: &joined, UploadId: created.UploadId, PartNumber: aws.Int32(7), Body: bytes.NewReader(tail),
	})
	if err != nil {
		return fmt.Errorf("upload part: %w", err)
	}
	first, err := client.UploadPartCopy(ctx, &s3.UploadPartCopyInput{
		Bucket: &cfg.bucket, Key: &joined, UploadId: created.UploadId, PartNumber: aws.Int32(2),
		CopySource: aws.String(cfg.bucket + "/" + name), CopySourceRange: aws.String("bytes=0-5242879"),
	})
	if err != nil {
		return fmt.Errorf("upload part copy: %w", err)
	}
	listed, err := client.ListParts(ctx, &s3.ListPartsInput{Bucket: &cfg.bucket, Key: &joined, UploadId: created.UploadId})
	if err != nil {
		return fmt.Errorf("list parts: %w", err)
	}
	for _, p := range listed.Parts {
		fmt.Printf("part %d: %d bytes\n", aws.ToInt32(p.PartNumber), aws.ToInt64(p.Size))
	}
	complete := &s3.CompleteMultipartUploadInput{
		Bucket: &cfg.bucket, Key: &joined, UploadId: created.UploadId,
		MultipartUpload: &types.CompletedMultipartUpload{Parts: []types.CompletedPart{
			{PartNumber: aws.Int32(2), ETag: first.CopyPartResult.ETag},
			{PartNumber: aws.Int32(7), ETag: second.ETag},
		}},
	}
	done, err := client.CompleteMultipartUpload(ctx, complete)
	if err != nil {
		return fmt.Errorf("complete: %w", err)
	}
	again, err := client.CompleteMultipartUpload(ctx, complete)
	if err != nil {
		return fmt.Errorf("complete again: %w", err)
	}
	if aws.ToString(done.ETag) != aws.ToString(again.ETag) {
		return errors.New("a repeated complete answered another ETag")
	}
	if err := cfg.expectBody(ctx, client, joined, slices.Concat(body[:5<<20], tail)); err != nil {
		return err
	}
	fmt.Println("parts out of order, one copied: bytes match, and a repeated complete answers the same")

	aborted, err := client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{Bucket: &cfg.bucket, Key: aws.String("aborted")})
	if err != nil {
		return err
	}
	if _, err := client.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{Bucket: &cfg.bucket, Key: aws.String("aborted"), UploadId: aborted.UploadId}); err != nil {
		return fmt.Errorf("abort: %w", err)
	}
	_, err = client.UploadPart(ctx, &s3.UploadPartInput{
		Bucket: &cfg.bucket, Key: aws.String("aborted"), UploadId: aborted.UploadId, PartNumber: aws.Int32(1), Body: strings.NewReader("x"),
	})
	return expectCode("part of an aborted upload", err, "NoSuchUpload")
}

func (c config) send(ctx context.Context, method, target string, header http.Header, body string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, method, target, strings.NewReader(body))
	if err != nil {
		return "", err
	}
	for name, values := range header {
		if !strings.EqualFold(name, "Host") && !strings.EqualFold(name, "Content-Length") {
			req.Header[name] = values
		}
	}
	res, err := c.http().Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = res.Body.Close() }()
	text, err := io.ReadAll(res.Body)
	if err != nil {
		return "", err
	}
	if res.StatusCode >= 300 {
		_, rest, _ := strings.Cut(string(text), "<Code>")
		code, _, _ := strings.Cut(rest, "</Code>")
		return fmt.Sprintf("%d %s", res.StatusCode, code), nil
	}
	return fmt.Sprintf("%d %s", res.StatusCode, text), nil
}

func presigned(ctx context.Context, cfg config) error {
	signer := s3.NewPresignClient(cfg.client(cfg.key))
	name := "presigned.txt"
	put, err := signer.PresignPutObject(ctx, &s3.PutObjectInput{Bucket: &cfg.bucket, Key: &name}, s3.WithPresignExpires(time.Minute))
	if err != nil {
		return err
	}
	get, err := signer.PresignGetObject(ctx, &s3.GetObjectInput{Bucket: &cfg.bucket, Key: &name}, s3.WithPresignExpires(time.Minute))
	if err != nil {
		return err
	}
	brief, err := signer.PresignGetObject(ctx, &s3.GetObjectInput{Bucket: &cfg.bucket, Key: &name}, s3.WithPresignExpires(time.Second))
	if err != nil {
		return err
	}
	time.Sleep(2 * time.Second)
	unsignedACL := put.SignedHeader.Clone()
	unsignedACL.Set("x-amz-acl", "public-read")
	for _, step := range []struct {
		what, method, url string
		header            http.Header
		body              string
	}{
		{"put with an acl it did not sign", put.Method, put.URL, unsignedACL, "by url"},
		{"get before the put", get.Method, get.URL, nil, ""},
		{"put", put.Method, put.URL, put.SignedHeader, "by url"},
		{"get", get.Method, get.URL, nil, ""},
		{"get of another key", get.Method, strings.Replace(get.URL, name, "other.txt", 1), nil, ""},
		{"put with a get URL", http.MethodPut, get.URL, nil, "x"},
		{"get after it expired", brief.Method, brief.URL, nil, ""},
	} {
		answer, err := cfg.send(ctx, step.method, step.url, step.header, step.body)
		if err != nil {
			return fmt.Errorf("%s: %w", step.what, err)
		}
		fmt.Printf("%s: %s\n", step.what, strings.TrimSpace(answer))
	}
	return nil
}

type recorded struct {
	next  http.RoundTripper
	modes *[]string
}

func (r recorded) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Method == http.MethodPut {
		*r.modes = append(*r.modes, req.Header.Get("X-Amz-Content-Sha256")+" "+req.Header.Get("X-Amz-Trailer"))
	}
	return r.next.RoundTrip(req)
}

func trailer(ctx context.Context, cfg config) error {
	cfg.endpoint.Scheme = "https"
	body := randomBytes(300_000)
	for _, algorithm := range []types.ChecksumAlgorithm{
		"", types.ChecksumAlgorithmCrc32c, types.ChecksumAlgorithmCrc64nvme, types.ChecksumAlgorithmSha1, types.ChecksumAlgorithmSha256,
	} {
		var modes []string
		client := cfg.client(cfg.key, func(o *s3.Options) {
			h := cfg.http()
			h.Transport = recorded{h.Transport, &modes}
			o.HTTPClient = h
		})
		name := "trailer-" + string(algorithm)
		// Hiding Seek makes the SDK stream the body, so it cannot hash it ahead.
		_, err := client.PutObject(ctx, &s3.PutObjectInput{
			Bucket: &cfg.bucket, Key: &name, Body: io.MultiReader(bytes.NewReader(body)), ContentLength: aws.Int64(int64(len(body))), ChecksumAlgorithm: algorithm,
		})
		if err != nil {
			return fmt.Errorf("put %q: %w", algorithm, err)
		}
		if err := cfg.expectBody(ctx, client, name, body); err != nil {
			return err
		}
		fmt.Println(strings.Join(modes, ", "))
	}
	return nil
}

func refusals(ctx context.Context, cfg config) error {
	editor, viewer := cfg.client(cfg.key), cfg.client(cfg.viewer)
	name, body := "kept.txt", []byte("kept")
	put := func(client *s3.Client, bucket string) error {
		_, err := client.PutObject(ctx, &s3.PutObjectInput{Bucket: &bucket, Key: &name, Body: bytes.NewReader(body)})
		return err
	}
	if err := put(editor, cfg.bucket); err != nil {
		return err
	}
	if err := cfg.expectBody(ctx, viewer, name, body); err != nil {
		return err
	}
	fmt.Println("viewer read: bytes match")
	_, deleteErr := viewer.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: &cfg.bucket, Key: &name})
	_, copyErr := viewer.CopyObject(ctx, &s3.CopyObjectInput{Bucket: &cfg.bucket, Key: aws.String("copy"), CopySource: aws.String(cfg.bucket + "/" + name)})
	_, createErr := viewer.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{Bucket: &cfg.bucket, Key: &name})
	_, getOther := editor.GetObject(ctx, &s3.GetObjectInput{Bucket: &cfg.otherBucket, Key: &name})
	_, fromOther := editor.CopyObject(ctx, &s3.CopyObjectInput{Bucket: &cfg.bucket, Key: aws.String("copy"), CopySource: aws.String(cfg.otherBucket + "/" + name)})
	_, listBuckets := editor.ListBuckets(ctx, &s3.ListBucketsInput{})
	for _, refused := range []struct {
		what string
		err  error
		code string
	}{
		{"viewer put", put(viewer, cfg.bucket), "AccessDenied"},
		{"viewer delete", deleteErr, "AccessDenied"},
		{"viewer copy", copyErr, "AccessDenied"},
		{"viewer multipart", createErr, "AccessDenied"},
		{"put to another project's bucket", put(editor, cfg.otherBucket), "NoSuchBucket"},
		{"get from another project's bucket", getOther, "NoSuchBucket"},
		{"copy from another project's bucket", fromOther, "NoSuchBucket"},
		{"put to no bucket", put(editor, "no-such-bucket-here"), "NoSuchBucket"},
		{"wrong secret", put(cfg.client(key{cfg.key.id, cfg.viewer.secret}), cfg.bucket), "SignatureDoesNotMatch"},
		{"unknown key", put(cfg.client(key{"SERVEAAAAAAAAAAAAAAA", cfg.key.secret}), cfg.bucket), "SignatureDoesNotMatch"},
		{"another region", put(cfg.client(cfg.key, func(o *s3.Options) { o.Region = "moon-1" }), cfg.bucket), "AuthorizationHeaderMalformed"},
		{"list buckets", listBuckets, "NotImplemented"},
	} {
		if err := expectCode(refused.what, refused.err, refused.code); err != nil {
			return err
		}
	}
	return nil
}

func gocloud(ctx context.Context, cfg config) error {
	bucket, err := s3blob.OpenBucket(ctx, cfg.client(cfg.key), cfg.bucket, nil)
	if err != nil {
		return err
	}
	defer func() { _ = bucket.Close() }()
	body := randomBytes(6 << 20)
	if err := bucket.WriteAll(ctx, "a/large.bin", body, &blob.WriterOptions{ContentType: "application/octet-stream", Metadata: map[string]string{"k": "v"}}); err != nil {
		return fmt.Errorf("write: %w", err)
	}
	got, err := bucket.ReadAll(ctx, "a/large.bin")
	if err != nil || !bytes.Equal(got, body) {
		return fmt.Errorf("read: %d bytes, %w", len(got), err)
	}
	attrs, err := bucket.Attributes(ctx, "a/large.bin")
	if err != nil {
		return fmt.Errorf("attributes: %w", err)
	}
	fmt.Printf("write and read: bytes match, size %d, metadata %v\n", attrs.Size, attrs.Metadata)
	if err := bucket.Copy(ctx, "b.bin", "a/large.bin", nil); err != nil {
		return fmt.Errorf("copy: %w", err)
	}
	list := bucket.List(&blob.ListOptions{Delimiter: "/"})
	for {
		object, err := list.Next(ctx)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("list: %w", err)
		}
		fmt.Printf("listed: %s dir=%t\n", object.Key, object.IsDir)
	}
	for _, k := range []string{"a/large.bin", "b.bin"} {
		if err := bucket.Delete(ctx, k); err != nil {
			return fmt.Errorf("delete %s: %w", k, err)
		}
	}
	exists, err := bucket.Exists(ctx, "b.bin")
	if err != nil {
		return fmt.Errorf("exists: %w", err)
	}
	fmt.Printf("deleted: exists=%t\n", exists)
	return nil
}
