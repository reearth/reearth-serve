// Package objectstore reads the S3-compatible object store configuration from
// the environment.
//
// The configuration is provider-neutral (ADR-012): the container only needs
// S3-compatible credentials, so the variables are named OBJECT_STORE_*.
//
// It lives in its own package so it can be tested without libvips, which the
// main package needs through cgo.
package objectstore

import (
	"fmt"
	"strconv"
)

const (
	EnvEndpoint    = "OBJECT_STORE_ENDPOINT"
	EnvAccessKeyID = "OBJECT_STORE_ACCESS_KEY_ID"
	EnvSecretKey   = "OBJECT_STORE_SECRET_ACCESS_KEY"
	EnvBucket      = "OBJECT_STORE_BUCKET"
	EnvRegion      = "OBJECT_STORE_REGION"
	EnvPathStyle   = "OBJECT_STORE_PATH_STYLE"
	DefaultRegion  = "auto"
)

// Config is the S3-compatible connection configuration.
type Config struct {
	Endpoint        string
	AccessKeyID     string
	SecretAccessKey string
	Bucket          string
	// Region is the signing region; defaults to "auto" (what R2 expects).
	Region string
	// PathStyle addresses buckets as <endpoint>/<bucket> instead of using a
	// virtual host. R2 and MinIO want this on.
	PathStyle bool
}

// Getenv is the environment lookup used by Load. Tests substitute a map.
type Getenv func(string) string

// Load reads the configuration. pathStyleDefault decides path-style addressing
// when OBJECT_STORE_PATH_STYLE is unset; it is a function of the endpoint, so
// it is passed in lazily.
func Load(env Getenv, pathStyleDefault func(endpoint string) bool) (Config, error) {
	cfg := Config{Region: DefaultRegion}

	for _, f := range []struct {
		dst  *string
		name string
	}{
		{&cfg.Endpoint, EnvEndpoint},
		{&cfg.AccessKeyID, EnvAccessKeyID},
		{&cfg.SecretAccessKey, EnvSecretKey},
		{&cfg.Bucket, EnvBucket},
	} {
		value := env(f.name)
		if value == "" {
			return Config{}, fmt.Errorf("required environment variable %s is not set", f.name)
		}
		*f.dst = value
	}

	if pathStyleDefault != nil {
		cfg.PathStyle = pathStyleDefault(cfg.Endpoint)
	}
	if v := env(EnvRegion); v != "" {
		cfg.Region = v
	}
	if v := env(EnvPathStyle); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return Config{}, fmt.Errorf("invalid %s: %q is not a boolean", EnvPathStyle, v)
		}
		cfg.PathStyle = b
	}

	return cfg, nil
}
