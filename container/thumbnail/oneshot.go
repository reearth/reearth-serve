package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
)

// runOnce generates the thumbnails of one image and returns the exit status,
// for launchers that start a container per image and wait for it.
func runOnce(raw string) int {
	req, err := parseOneShot(raw)
	if err == nil {
		err = generate(context.Background(), req)
	}
	if err != nil {
		log.Printf("generate failed: %v", err)
		return 1
	}
	return 0
}

func parseOneShot(raw string) (generateRequest, error) {
	var req generateRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		return req, fmt.Errorf("invalid THUMBNAIL_REQUEST: %w", err)
	}
	if req.AssetID == "" || req.SourceKey == "" {
		return req, errors.New("invalid THUMBNAIL_REQUEST: missing assetId or sourceKey")
	}
	return req, nil
}
