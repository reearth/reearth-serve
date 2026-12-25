package objectstore

import (
	"strings"
	"testing"
)

func envFrom(vars map[string]string) Getenv {
	return func(name string) string { return vars[name] }
}

func r2PathStyle(endpoint string) bool {
	return strings.Contains(endpoint, "r2.cloudflarestorage.com")
}

func TestLoadNewNames(t *testing.T) {
	cfg, err := Load(envFrom(map[string]string{
		"OBJECT_STORE_ENDPOINT":          "https://acct.r2.cloudflarestorage.com",
		"OBJECT_STORE_ACCESS_KEY_ID":     "key",
		"OBJECT_STORE_SECRET_ACCESS_KEY": "secret",
		"OBJECT_STORE_BUCKET":            "bucket",
	}), r2PathStyle)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.AccessKeyID != "key" || cfg.SecretAccessKey != "secret" || cfg.Bucket != "bucket" {
		t.Errorf("unexpected config: %+v", cfg)
	}
	if cfg.Region != DefaultRegion {
		t.Errorf("region = %q, want %q", cfg.Region, DefaultRegion)
	}
	if !cfg.PathStyle {
		t.Error("an R2 endpoint should default to path-style addressing")
	}
}

// A worker that has not been redeployed yet still sends both sets of names.
func TestLoadIgnoresOldNames(t *testing.T) {
	vars := map[string]string{
		"OBJECT_STORE_ENDPOINT":          "https://new.example.com",
		"OBJECT_STORE_ACCESS_KEY_ID":     "new-key",
		"OBJECT_STORE_SECRET_ACCESS_KEY": "new-secret",
		"OBJECT_STORE_BUCKET":            "new-bucket",
		"R2_ENDPOINT":                    "https://old.example.com",
		"R2_ACCESS_KEY_ID":               "old-key",
		"R2_SECRET_ACCESS_KEY":           "old-secret",
		"R2_BUCKET":                      "old-bucket",
	}
	cfg, err := Load(envFrom(vars), r2PathStyle)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.Endpoint != "https://new.example.com" || cfg.AccessKeyID != "new-key" ||
		cfg.SecretAccessKey != "new-secret" || cfg.Bucket != "new-bucket" {
		t.Errorf("unexpected config: %+v", cfg)
	}
	if cfg.PathStyle {
		t.Error("a non-R2 endpoint should default to virtual-host addressing")
	}

	delete(vars, "OBJECT_STORE_BUCKET")
	if _, err := Load(envFrom(vars), r2PathStyle); err == nil || !strings.Contains(err.Error(), "OBJECT_STORE_BUCKET") {
		t.Errorf("an old name alone must not supply a setting, got %v", err)
	}
}

func TestLoadRegionAndPathStyleOverrides(t *testing.T) {
	cfg, err := Load(envFrom(map[string]string{
		"OBJECT_STORE_ENDPOINT":          "https://minio.example.com",
		"OBJECT_STORE_ACCESS_KEY_ID":     "key",
		"OBJECT_STORE_SECRET_ACCESS_KEY": "secret",
		"OBJECT_STORE_BUCKET":            "bucket",
		"OBJECT_STORE_REGION":            "us-east-1",
		"OBJECT_STORE_PATH_STYLE":        "true",
	}), r2PathStyle)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.Region != "us-east-1" {
		t.Errorf("region = %q", cfg.Region)
	}
	if !cfg.PathStyle {
		t.Error("OBJECT_STORE_PATH_STYLE=true should win over the default")
	}
}

func TestLoadInvalidPathStyle(t *testing.T) {
	_, err := Load(envFrom(map[string]string{
		"OBJECT_STORE_ENDPOINT":          "https://minio.example.com",
		"OBJECT_STORE_ACCESS_KEY_ID":     "key",
		"OBJECT_STORE_SECRET_ACCESS_KEY": "secret",
		"OBJECT_STORE_BUCKET":            "bucket",
		"OBJECT_STORE_PATH_STYLE":        "maybe",
	}), r2PathStyle)
	if err == nil || !strings.Contains(err.Error(), EnvPathStyle) {
		t.Fatalf("expected an OBJECT_STORE_PATH_STYLE error, got %v", err)
	}
}

func TestLoadMissingReportsNewName(t *testing.T) {
	_, err := Load(envFrom(map[string]string{
		"OBJECT_STORE_ENDPOINT": "https://minio.example.com",
	}), r2PathStyle)
	if err == nil || !strings.Contains(err.Error(), EnvAccessKeyID) {
		t.Fatalf("error should name the new variable, got %v", err)
	}
}
