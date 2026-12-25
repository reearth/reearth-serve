package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
)

// statusRefused ends a run whose source would be refused the same way again.
// adapters/container/thumbnails.ts reads it.
const statusRefused = 65

// runOnce generates the thumbnails of one image and returns the exit status,
// for launchers that start a container per image and wait for it.
func runOnce(raw string) int {
	req, err := parseOneShot(raw)
	if err == nil {
		_, err = generateInTime(context.Background(), req)
	}
	if err == nil {
		return 0
	}
	log.Printf("generate failed: %s", firstLine(err))
	var permanent permanentError
	if errors.As(err, &permanent) {
		return statusRefused
	}
	return 1
}

func parseOneShot(raw string) (generateRequest, error) {
	var req generateRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		return req, fmt.Errorf("invalid THUMBNAIL_REQUEST: %w", err)
	}
	if err := req.check(); err != nil {
		return req, fmt.Errorf("invalid THUMBNAIL_REQUEST: %w", err)
	}
	return req, nil
}
