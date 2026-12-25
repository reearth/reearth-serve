package main

import (
	"fmt"
	"strconv"
)

// Object store configuration is provider-neutral (ADR-012): the container only
// needs S3-compatible credentials, so the variables are named OBJECT_STORE_*.
const (
	envEndpoint    = "OBJECT_STORE_ENDPOINT"
	envAccessKeyID = "OBJECT_STORE_ACCESS_KEY_ID"
	envSecretKey   = "OBJECT_STORE_SECRET_ACCESS_KEY"
	envBucket      = "OBJECT_STORE_BUCKET"
	envRegion      = "OBJECT_STORE_REGION"
	envPathStyle   = "OBJECT_STORE_PATH_STYLE"
	defaultRegion  = "auto"

	// Set when the keys are temporary ones. An extraction then has a second one,
	// with the same access key ID, that reads the archive and nothing else.
	envSessionToken       = "OBJECT_STORE_SESSION_TOKEN"
	envSourceSecretKey    = "OBJECT_STORE_SOURCE_SECRET_ACCESS_KEY"
	envSourceSessionToken = "OBJECT_STORE_SOURCE_SESSION_TOKEN"
)

// objectStoreConfig is the S3-compatible connection configuration read from the
// environment.
type objectStoreConfig struct {
	Endpoint        string
	AccessKeyID     string
	SecretAccessKey string
	SessionToken    string
	Bucket          string
	Region          string
	PathStyle       bool
}

// getenv is the environment lookup used by the loaders. Tests substitute a map.
type getenv func(string) string

// loadObjectStoreConfig reads the object store configuration. pathStyleDefault
// is used when OBJECT_STORE_PATH_STYLE is unset.
func loadObjectStoreConfig(env getenv, pathStyleDefault bool) (objectStoreConfig, error) {
	cfg := objectStoreConfig{
		Region:    defaultRegion,
		PathStyle: pathStyleDefault,

		SessionToken: env(envSessionToken),
	}

	for _, f := range []struct {
		dst  *string
		name string
	}{
		{&cfg.Endpoint, envEndpoint},
		{&cfg.AccessKeyID, envAccessKeyID},
		{&cfg.SecretAccessKey, envSecretKey},
		{&cfg.Bucket, envBucket},
	} {
		value := env(f.name)
		if value == "" {
			return objectStoreConfig{}, fmt.Errorf("required environment variable %s is not set", f.name)
		}
		*f.dst = value
	}

	if v := env(envRegion); v != "" {
		cfg.Region = v
	}
	if v := env(envPathStyle); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return objectStoreConfig{}, fmt.Errorf("invalid %s: %q is not a boolean", envPathStyle, v)
		}
		cfg.PathStyle = b
	}

	return cfg, nil
}

// loadSourceStoreConfig is the configuration that reads the archive: store with
// the second key, or store itself when there is none.
func loadSourceStoreConfig(env getenv, store objectStoreConfig) (objectStoreConfig, error) {
	secret, token := env(envSourceSecretKey), env(envSourceSessionToken)
	if (secret == "") != (token == "") {
		return objectStoreConfig{}, fmt.Errorf("%s and %s must be set together", envSourceSecretKey, envSourceSessionToken)
	}
	if secret != "" {
		store.SecretAccessKey, store.SessionToken = secret, token
	}
	return store, nil
}
