package objectstore

import (
	"strings"
	"testing"
)

func TestCheckID(t *testing.T) {
	for _, ok := range []string{"0123456789abcdef", "a1", "7f3c1a52-1b2e-4c55", "A_b"} {
		if err := CheckID(ok); err != nil {
			t.Errorf("%q: %v", ok, err)
		}
	}
	for _, bad := range []string{"", ".", "..", "a/b", "../a", `a\b`, "a.b", "a\n", "a b", "é", strings.Repeat("a", 129)} {
		if CheckID(bad) == nil {
			t.Errorf("%q is accepted", bad)
		}
	}
}

func TestCheckSourceKey(t *testing.T) {
	for _, ok := range []string{
		"assets/a1/photo.png", "assets/a1/v/v1/写真 1 (2)..final.png", "assets/a1/..png", "assets/a1/a\u0085.png",
		"blobs/_demo_0123/" + strings.Repeat("ab", 32) + "/0123",
	} {
		if err := CheckSourceKey(ok); err != nil {
			t.Errorf("%q: %v", ok, err)
		}
	}
	for _, bad := range []string{
		"", "/", "assets", "assets/", "photo.png", "/assets/a1/a.png", "other/a1/a.png", "assetsx/a.png",
		"assets//a.png", "assets/./a.png", "assets/a1/../b2/a.png", "assets/a1/..", `assets/a1\..\a.png`,
		"assets/a1/a\x00.png", "assets/a1/a\r\n.png", "compat-staging/u1/0",
	} {
		if CheckSourceKey(bad) == nil {
			t.Errorf("%q is accepted", bad)
		}
	}
}
