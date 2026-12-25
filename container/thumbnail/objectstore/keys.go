package objectstore

import (
	"errors"
	"regexp"
	"strings"
)

// ErrUnsafeKey says that a request names an object outside the layout of Serve.
var ErrUnsafeKey = errors.New("unsafe object name")

var id = regexp.MustCompile(`^[0-9A-Za-z_-]{1,128}$`)

// CheckID accepts one path segment as Serve makes them for assets and versions.
func CheckID(s string) error {
	if !id.MatchString(s) {
		return ErrUnsafeKey
	}
	return nil
}

// CheckSourceKey accepts the key of a stored original: under assets/ or blobs/,
// with a user's file name as its last segment, and no segment that a store or a
// proxy could resolve to another key.
func CheckSourceKey(key string) error {
	if !strings.HasPrefix(key, "assets/") && !strings.HasPrefix(key, "blobs/") {
		return ErrUnsafeKey
	}
	// The characters that isSafeFilename in shared/api.ts refuses.
	if strings.ContainsFunc(key, func(r rune) bool { return r < 0x20 || r == 0x7f || r == '\\' }) {
		return ErrUnsafeKey
	}
	for _, segment := range strings.Split(key, "/") {
		if segment == "" || segment == "." || segment == ".." {
			return ErrUnsafeKey
		}
	}
	return nil
}
