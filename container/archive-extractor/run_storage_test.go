package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
)

type r2Scope struct {
	Bucket  string   `json:"bucket"`
	Actions []string `json:"actions"`
	Paths   struct {
		PrefixPaths []string `json:"prefixPaths"`
		ObjectPaths []string `json:"objectPaths"`
	} `json:"paths"`
}

func (s r2Scope) allows(action, bucket, key string) bool {
	return bucket == s.Bucket && slices.Contains(s.Actions, action) && (slices.Contains(s.Paths.ObjectPaths, key) ||
		slices.ContainsFunc(s.Paths.PrefixPaths, func(prefix string) bool { return strings.HasPrefix(key, prefix) }))
}

// scopedKey is one temporary credential. used holds the actions it was used for.
type scopedKey struct {
	secret string
	scope  r2Scope
	used   map[string]bool
}

// scopedStore is an object store that holds each credential to its scope, as R2
// documents it. It checks signatures, but not the claims in a session token.
type scopedStore struct {
	mem  *MemoryStorage
	keys map[string]scopedKey // by session token

	mu           sync.Mutex
	parts        map[string][]byte
	requests     int
	expiresAfter int // requests; 0 for never
	written      map[string]bool
	refused      []string
}

func s3Action(r *http.Request) string {
	q := r.URL.Query()
	switch {
	case r.Method == http.MethodPost && q.Has("uploads"):
		return "CreateMultipartUpload"
	case r.Method == http.MethodPost && q.Has("uploadId"):
		return "CompleteMultipartUpload"
	case r.Method == http.MethodPut && q.Has("uploadId"):
		return "UploadPart"
	case r.Method == http.MethodDelete && q.Has("uploadId"):
		return "AbortMultipartUpload"
	case len(q) > 1 || (len(q) == 1 && !q.Has("x-id")):
		return "unknown " + r.URL.RawQuery
	}
	return map[string]string{
		http.MethodGet: "GetObject", http.MethodHead: "HeadObject", http.MethodPut: "PutObject", http.MethodDelete: "DeleteObject",
	}[r.Method]
}

// signedWith is whether r, and its session token with it, is signed with secret.
func signedWith(r *http.Request, secret string) bool {
	authorization := r.Header.Get("Authorization")
	_, names, _ := strings.Cut(authorization, "SignedHeaders=")
	names, _, _ = strings.Cut(names, ",")
	again := &http.Request{Method: r.Method, Host: r.Host, Header: http.Header{}, URL: &url.URL{
		Scheme: "http", Host: r.Host, Path: r.URL.Path, RawPath: r.URL.RawPath, RawQuery: r.URL.RawQuery,
	}}
	signed := strings.Split(names, ";")
	for _, name := range signed {
		switch name {
		case "host", "x-amz-date", "x-amz-security-token": // the signer sets them
		case "content-length":
			again.ContentLength = r.ContentLength
		default:
			again.Header[http.CanonicalHeaderKey(name)] = r.Header.Values(name)
		}
	}
	at, _ := time.Parse("20060102T150405Z", r.Header.Get("X-Amz-Date"))
	key := aws.Credentials{AccessKeyID: "id", SecretAccessKey: secret, SessionToken: r.Header.Get("X-Amz-Security-Token")}
	err := v4.NewSigner().SignHTTP(context.Background(), key, again, r.Header.Get("X-Amz-Content-Sha256"), "s3", defaultRegion, at,
		func(o *v4.SignerOptions) { o.DisableURIPathEscaping = true })
	return err == nil && slices.Contains(signed, "x-amz-security-token") && again.Header.Get("Authorization") == authorization
}

// admit is the status a request is refused with, or 0.
func (s *scopedStore) admit(r *http.Request, action, bucket, key string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.requests++
	if s.expiresAfter > 0 && s.requests > s.expiresAfter {
		return http.StatusUnauthorized
	}
	credential, ok := s.keys[r.Header.Get("X-Amz-Security-Token")]
	if !ok || !signedWith(r, credential.secret) || !credential.scope.allows(action, bucket, key) {
		s.refused = append(s.refused, action+" "+key)
		return http.StatusForbidden
	}
	credential.used[action] = true
	return 0
}

func (s *scopedStore) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	bucket, key, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
	action := s3Action(r)
	if status := s.admit(r, action, bucket, key); status != 0 {
		w.WriteHeader(status)
		return
	}
	w.Header().Set("ETag", `"etag"`)
	if action == "GetObject" || action == "HeadObject" {
		data, ok := s.mem.GetData(key)
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		// Not under the lock: a run writes files while it reads the archive.
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(data))
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	put := func(data []byte) {
		s.written[key] = true
		_ = s.mem.PutObject(r.Context(), key, bytes.NewReader(data), int64(len(data)), "", nil)
	}
	switch action {
	case "PutObject":
		put(body)
	case "DeleteObject":
		_ = s.mem.DeleteObject(r.Context(), key)
		w.WriteHeader(http.StatusNoContent)
	case "CreateMultipartUpload":
		s.parts[key] = nil
		_, _ = fmt.Fprint(w, "<InitiateMultipartUploadResult><UploadId>id</UploadId></InitiateMultipartUploadResult>")
	case "UploadPart":
		s.parts[key] = append(s.parts[key], body...)
	case "CompleteMultipartUpload":
		put(s.parts[key])
		_, _ = fmt.Fprint(w, "<CompleteMultipartUploadResult/>")
	case "AbortMultipartUpload":
		delete(s.parts, key)
		w.WriteHeader(http.StatusNoContent)
	}
}

type scopedRun struct {
	Run struct {
		AssetID    string `json:"assetId"`
		VersionID  string `json:"versionId"`
		ArchiveKey string `json:"archiveKey"`
	} `json:"run"`
	Output r2Scope `json:"output"`
	Source r2Scope `json:"source"`
}

// scopedRuns are the scopes that Serve signs. adapters/cloudflare/scoped-credentials.test.ts
// holds the signer to the same file.
func scopedRuns(t *testing.T) []scopedRun {
	t.Helper()
	var runs []scopedRun
	if err := json.Unmarshal(readFile(t, "testdata/r2-scopes.json"), &runs); err != nil {
		t.Fatal(err)
	}
	return runs
}

func newScopedStore(t *testing.T, run scopedRun, archive []byte) (*scopedStore, map[string]string) {
	t.Helper()
	store := &scopedStore{
		mem: NewMemoryStorage(), parts: map[string][]byte{}, written: map[string]bool{},
		keys: map[string]scopedKey{
			"output-token": {"output-secret", run.Output, map[string]bool{}},
			"source-token": {"source-secret", run.Source, map[string]bool{}},
		},
	}
	if err := store.mem.PutObject(context.Background(), run.Run.ArchiveKey, bytes.NewReader(archive), int64(len(archive)), "", nil); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(store)
	t.Cleanup(server.Close)
	return store, map[string]string{
		"OBJECT_STORE_ENDPOINT": server.URL, "OBJECT_STORE_BUCKET": run.Output.Bucket, "OBJECT_STORE_ACCESS_KEY_ID": "id",
		"OBJECT_STORE_SECRET_ACCESS_KEY": "output-secret", "OBJECT_STORE_SESSION_TOKEN": "output-token",
		"OBJECT_STORE_SOURCE_SECRET_ACCESS_KEY": "source-secret", "OBJECT_STORE_SOURCE_SESSION_TOKEN": "source-token",
	}
}

// extractScoped runs the extraction the way main does.
func extractScoped(t *testing.T, run scopedRun, env map[string]string, filename string) (*statusServer, error) {
	t.Helper()
	env["ASSET_ID"], env["VERSION_ID"], env["ARCHIVE_KEY"] = run.Run.AssetID, run.Run.VersionID, run.Run.ArchiveKey
	env["ARCHIVE_FILENAME"], env["ARCHIVE_FORMAT"] = filename, DetectArchiveFormat(filename)
	cfg, err := loadConfig(envFrom(env))
	if err != nil {
		t.Fatal(err)
	}
	storage, err := newRunStorage(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	srv := &statusServer{}
	ts := httptest.NewServer(srv)
	defer ts.Close()
	return srv, (&fakeClock{}).use(NewExtractionWorker(storage, ExtractionConfig{
		JobID: "j1", AssetID: cfg.AssetID, VersionID: cfg.VersionID, ArchiveKey: cfg.ArchiveKey, ArchiveFilename: filename,
		ArchiveFormat: cfg.ArchiveFormat, WorkerAPIURL: ts.URL, MaxConcurrency: 1, CheckpointEvery: 1, Limits: cfg.Limits, ArchiveIndex: true,
	})).RunAndReport(context.Background(), &logBuffer{})
}

func zipOf(t *testing.T, files ...tarFile) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, f := range files {
		w, err := zw.Create(f.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(f.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestEveryRequestOfARunIsInsideItsScope(t *testing.T) {
	compressible, large := bytes.Repeat([]byte("a"), 5000), incompressible(multipartPartSize+1)
	files := []tarFile{{"a.json", compressible}, {"dir/b.png", []byte("png")}, {"地図.txt", compressible}, {"large.bin", large}, {"empty.txt", nil}}
	// Its large file ends early, after the first part was uploaded.
	damaged := rawZip(t, deflatedZeros(t, "good.txt", 16, 16),
		rawEntry{name: "large.bin", method: zip.Store, declared: uint64(len(large)) + 1, data: large})
	// The build of its index stops, which looks for an index from before.
	stopped := bytes.Clone(readFile(t, sevenZipFixtures+"libarchive-lzma2.7z"))
	stopped[len(stopped)/2] ^= 0xff
	archives := map[string][]byte{
		"a.zip":    zipOf(t, files...),
		"bad.zip":  damaged,
		"bad.7z":   stopped,
		"a.tar":    tarOf(t, files...),
		"a.tar.gz": gzipMember(t, 6, tarOf(t, files...)),
		"a.7z":     readFile(t, sevenZipFixtures+"libarchive-lzma2.7z"),
	}
	used, archiveData := map[string]map[string]bool{"output-token": {}, "source-token": {}}, map[string]bool{}
	for _, run := range scopedRuns(t) {
		for filename, archive := range archives {
			t.Run(run.Run.VersionID+"/"+filename, func(t *testing.T) {
				store, env := newScopedStore(t, run, archive)
				srv, err := extractScoped(t, run, env, filename)
				report := srv.last()
				complete := err == nil && report["status"] == "completed" && report["failedFiles"] == nil
				if complete == strings.HasPrefix(filename, "bad") {
					t.Fatalf("err = %v, last report = %v", err, report)
				}
				if len(store.refused) > 0 {
					t.Errorf("outside the scope: %q", store.refused)
				}
				for token, key := range store.keys {
					maps.Copy(used[token], key.used)
				}
				for key := range store.written {
					if _, name, ok := strings.Cut(key, "/_archive/"); ok {
						archiveData[name] = true
					}
				}
			})
		}
	}
	// Each kind of object that a run keeps beside the files was really written.
	want := []string{"_checkpoint.json", "_entry_list.jsonl", "_log.txt", "_manifest.jsonl", "_manifest_chunks/000000.jsonl", "container.v2", "pack.v1"}
	for _, name := range want {
		if !archiveData[name] {
			t.Errorf("no run wrote %s, only %q", name, slices.Sorted(maps.Keys(archiveData)))
		}
	}
	// And neither credential allows more than the runs use.
	for token, scope := range map[string]r2Scope{"output-token": scopedRuns(t)[0].Output, "source-token": scopedRuns(t)[0].Source} {
		if got, want := slices.Sorted(maps.Keys(used[token])), slices.Sorted(slices.Values(scope.Actions)); !slices.Equal(got, want) {
			t.Errorf("%s: the runs used %q, the scope allows %q", token, got, want)
		}
	}
}

func TestTheKeyThatWritesFilesCannotTouchTheArchive(t *testing.T) {
	run := scopedRuns(t)[0]
	store, env := newScopedStore(t, run, []byte("archive"))
	env["OBJECT_STORE_SOURCE_SECRET_ACCESS_KEY"], env["OBJECT_STORE_SOURCE_SESSION_TOKEN"] = "", ""
	if _, err := extractScoped(t, run, env, "a.zip"); err == nil {
		t.Error("the archive was read with the key for the files")
	}
	if !slices.Contains(store.refused, "HeadObject "+run.Run.ArchiveKey) {
		t.Errorf("refused %q, want the archive", store.refused)
	}
}

// The credentials end with the run's grant. The next run gets new ones.
func TestARunThatOutlivesItsCredentialsIsFinishedByTheNext(t *testing.T) {
	fastStatusRetries(t)
	run := scopedRuns(t)[0]
	names := entryNames(60)
	for _, format := range []string{"zip", "tar"} {
		store, env := newScopedStore(t, run, buildArchive(t, format, names))
		store.expiresAfter = 60
		srv, err := extractScoped(t, run, env, "a."+format)
		if err == nil || srv.last()["status"] != "failed" || srv.last()["permanent"] == true {
			t.Fatalf("%s: err = %v, last report = %v, want a failure that is tried again", format, err, srv.last())
		}
		store.mu.Lock()
		store.expiresAfter = 0
		store.mu.Unlock()
		srv, err = extractScoped(t, run, env, "a."+format)
		if got := len(extractedFiles(store.mem, run.Run.AssetID)); err != nil || got != len(names) || srv.last()["failedFiles"] != nil {
			t.Errorf("%s: err = %v, %d files stored, last report = %v, want all %d", format, err, got, srv.last(), len(names))
		}
	}
}

func TestVerificationReadsWithASessionToken(t *testing.T) {
	run := scopedRuns(t)[0]
	store, env := newScopedStore(t, run, []byte("the object"))
	env["OBJECT_STORE_SECRET_ACCESS_KEY"], env["OBJECT_STORE_SESSION_TOKEN"] = "source-secret", "source-token"
	env["JOB_ID"], env["OBJECT_KEY"] = "j1", run.Run.ArchiveKey
	cfg, objectStore, err := loadVerifyConfig(envFrom(env))
	if err != nil {
		t.Fatal(err)
	}
	client, err := NewR2Client(context.Background(), R2Config(objectStore))
	if err != nil {
		t.Fatal(err)
	}
	sum, _, err := NewIntegrityVerifier(client, cfg).hashObject(context.Background())
	if err != nil || sum != sha256Hex([]byte("the object")) || len(store.refused) > 0 {
		t.Errorf("sum = %q, err = %v, refused %q", sum, err, store.refused)
	}
}

func TestSourceStoreConfig(t *testing.T) {
	store := objectStoreConfig{Endpoint: "https://s", AccessKeyID: "id", SecretAccessKey: "out", SessionToken: "out-token", Bucket: "b"}
	own := store
	own.SecretAccessKey, own.SessionToken = "src", "src-token"
	for _, tc := range []struct {
		secret, token string
		want          objectStoreConfig
		fails         bool
	}{
		{"", "", store, false},
		{"src", "src-token", own, false},
		{"src", "", objectStoreConfig{}, true},
		{"", "src-token", objectStoreConfig{}, true},
	} {
		got, err := loadSourceStoreConfig(envFrom(map[string]string{envSourceSecretKey: tc.secret, envSourceSessionToken: tc.token}), store)
		if got != tc.want || (err != nil) != tc.fails {
			t.Errorf("%q, %q: %+v, %v", tc.secret, tc.token, got, err)
		}
		if err != nil && strings.Contains(err.Error(), "src") {
			t.Errorf("the error shows a secret: %v", err)
		}
	}
}
