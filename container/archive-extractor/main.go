package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
)

func main() {
	// Start health check server for Cloudflare Containers readiness detection
	go func() {
		mux := http.NewServeMux()
		mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		})
		log.Fatal(http.ListenAndServe(":8080", mux))
	}()

	if os.Getenv("MODE") == modeVerify {
		runVerify(context.Background())
		return
	}

	cfg, err := loadConfigFromEnv()
	if err != nil {
		log.Fatalf("configuration error: %v", err)
	}

	ctx := context.Background()

	r2, err := NewR2Client(ctx, R2Config{
		Endpoint:        cfg.ObjectStore.Endpoint,
		AccessKeyID:     cfg.ObjectStore.AccessKeyID,
		SecretAccessKey: cfg.ObjectStore.SecretAccessKey,
		Bucket:          cfg.ObjectStore.Bucket,
		Region:          cfg.ObjectStore.Region,
		PathStyle:       cfg.ObjectStore.PathStyle,
	})
	if err != nil {
		log.Fatalf("failed to create R2 client: %v", err)
	}

	extraction := ExtractionConfig{
		JobID:             cfg.JobID,
		AssetID:           cfg.AssetID,
		VersionID:         cfg.VersionID,
		ArchiveKey:        cfg.ArchiveKey,
		ArchiveFilename:   cfg.ArchiveFilename,
		ArchiveFormat:     cfg.ArchiveFormat,
		WorkerAPIURL:      cfg.WorkerAPIURL,
		InternalAPISecret: cfg.InternalAPISecret,
		MaxConcurrency:    cfg.MaxConcurrency,
		CheckpointEvery:   cfg.CheckpointEvery,
		Limits:            cfg.Limits,
		ArchiveIndex:      cfg.ArchiveIndex,
	}

	// Set up log writer that captures output for R2
	logBuf := &logBuffer{}
	log.SetOutput(io.MultiWriter(os.Stderr, logBuf))
	flushLogs := func() {
		logKey := extraction.keyRoot() + "/_archive/_log.txt"
		logStr := logBuf.String()
		if err := r2.PutObject(ctx, logKey, strings.NewReader(logStr), int64(len(logStr)), "text/plain", nil); err != nil {
			log.Printf("WARNING: failed to write log to R2: %v", err)
		} else {
			log.Printf("Log written to R2: %s", logKey)
		}
	}

	if msg := deprecationMessage(cfg.Deprecations); msg != "" {
		log.Print(msg)
	}

	log.Printf("config: endpoint=%s bucket=%s region=%s pathStyle=%t jobId=%s assetId=%s versionId=%s archiveKey=%s format=%s workerAPI=%s accessKeyId=%s...",
		cfg.ObjectStore.Endpoint, cfg.ObjectStore.Bucket, cfg.ObjectStore.Region, cfg.ObjectStore.PathStyle,
		extraction.jobID(), cfg.AssetID, cfg.VersionID, cfg.ArchiveKey, cfg.ArchiveFormat, cfg.WorkerAPIURL,
		maskString(cfg.ObjectStore.AccessKeyID))

	worker := NewExtractionWorker(r2, extraction)

	if err := worker.Run(ctx); err != nil {
		log.Printf("extraction failed: %v", err)
		flushLogs()
		if errors.Is(err, errCompletionNotReported) {
			// Extraction finished; only the callback failed. Reporting
			// "failed" would be wrong, and the checkpoint lets the
			// re-enqueued job finish phase C alone.
			os.Exit(1)
		}
		if err := worker.reportFailure(ctx, err, logBuf.String()); err != nil {
			log.Printf("warning: failed to report job failure: %v", err)
		}
		os.Exit(1)
	}

	flushLogs()
}

// runVerify is the MODE=verify entry point: hash one object and report it
// (ADR-017 §2). See verify.go.
func runVerify(ctx context.Context) {
	cfg, objectStore, deprecations, err := loadVerifyConfig(os.Getenv)
	if err != nil {
		log.Fatalf("configuration error: %v", err)
	}
	if msg := deprecationMessage(deprecations); msg != "" {
		log.Print(msg)
	}
	r2, err := NewR2Client(ctx, R2Config(objectStore))
	if err != nil {
		log.Fatalf("failed to create R2 client: %v", err)
	}
	if err := NewIntegrityVerifier(r2, cfg).Run(ctx); err != nil {
		log.Printf("verification failed: %v", err)
		os.Exit(1)
	}
}

type envConfig struct {
	// Object store connection
	ObjectStore objectStoreConfig

	// Deprecated environment variable names that supplied the object store
	// configuration, if any.
	Deprecations []string

	// Extraction parameters
	JobID           string
	AssetID         string
	VersionID       string
	ArchiveKey      string
	ArchiveFilename string
	ArchiveFormat   string

	// Worker API
	WorkerAPIURL      string
	InternalAPISecret string

	// Tuning
	MaxConcurrency  int
	CheckpointEvery int
	Limits          ExtractionLimits
	ArchiveIndex    bool
}

func loadConfigFromEnv() (*envConfig, error) {
	return loadConfig(os.Getenv)
}

// loadConfig builds the configuration from env, which tests substitute.
// R2 is path-style, so path style defaults to true here.
func loadConfig(env getenv) (*envConfig, error) {
	objectStore, deprecations, err := loadObjectStoreConfig(env, true)
	if err != nil {
		return nil, err
	}

	cfg := &envConfig{
		ObjectStore:       objectStore,
		Deprecations:      deprecations,
		JobID:             env("JOB_ID"),
		AssetID:           env("ASSET_ID"),
		VersionID:         env("VERSION_ID"),
		ArchiveKey:        env("ARCHIVE_KEY"),
		ArchiveFilename:   env("ARCHIVE_FILENAME"),
		ArchiveFormat:     env("ARCHIVE_FORMAT"),
		WorkerAPIURL:      env("WORKER_API_URL"),
		InternalAPISecret: env("INTERNAL_API_SECRET"),
		// Default sized for the `standard-4` container tier (12 GiB memory)
		// configured in wrangler.toml. Each in-flight part holds up to
		// multipartPartSize (10 MiB) in a bytes.Buffer, so 48 concurrent
		// goroutines × ~10 MiB ≈ 480 MiB peak — comfortably under 12 GiB
		// with headroom for the gzip pipe, the S3 SDK, and the Go runtime.
		// If you shrink the container's `instance_type`, drop this
		// proportionally (e.g. `lite`/256 MiB wants ~12, `basic`/1 GiB ~48)
		// to avoid OOM kills. See docs/adr/008-extractor-capacity.md.
		MaxConcurrency:  48,
		CheckpointEvery: 100,
		Limits:          defaultExtractionLimits,
	}

	// Required fields
	for _, kv := range []struct{ name, val string }{
		{"ASSET_ID", cfg.AssetID},
		{"ARCHIVE_KEY", cfg.ArchiveKey},
		{"ARCHIVE_FILENAME", cfg.ArchiveFilename},
		{"ARCHIVE_FORMAT", cfg.ArchiveFormat},
	} {
		if kv.val == "" {
			return nil, fmt.Errorf("required environment variable %s is not set", kv.name)
		}
	}

	// Optional overrides
	if v := env("MAX_CONCURRENCY"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil {
			return nil, fmt.Errorf("invalid MAX_CONCURRENCY: %w", err)
		}
		cfg.MaxConcurrency = n
	}
	if v := env("CHECKPOINT_EVERY"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil {
			return nil, fmt.Errorf("invalid CHECKPOINT_EVERY: %w", err)
		}
		cfg.CheckpointEvery = n
	}
	if v := env("ARCHIVE_INDEX"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return nil, fmt.Errorf("invalid ARCHIVE_INDEX: %q is not a boolean", v)
		}
		cfg.ArchiveIndex = b
	}
	if err := errors.Join(
		setPositive(env, envMaxArchiveEntries, &cfg.Limits.MaxEntries),
		setPositive(env, envMaxExtractedBytes, &cfg.Limits.MaxTotalBytes),
		setPositive(env, envMaxCompressionRatio, &cfg.Limits.MaxRatio),
		setPositive(env, envMaxDecoderMemory, &cfg.Limits.MaxDecoderMemory),
	); err != nil {
		return nil, err
	}

	return cfg, nil
}

func setPositive[T int | int64](env getenv, name string, dst *T) error {
	v := env(name)
	if v == "" {
		return nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return fmt.Errorf("invalid %s: %w", name, err)
	}
	if n <= 0 {
		return fmt.Errorf("invalid %s: must be positive, got %d", name, n)
	}
	*dst = T(n)
	return nil
}

func maskString(s string) string {
	if len(s) <= 4 {
		return "***"
	}
	return s[:4] + "***"
}
