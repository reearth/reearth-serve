package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

// maxCheckpointErrors bounds the entry errors a checkpoint keeps. Every
// checkpoint rewrites the whole list.
const maxCheckpointErrors = 100

// JobCheckpoint tracks extraction progress for resume support.
type JobCheckpoint struct {
	Phase                 string       `json:"phase"`
	LastProcessedIndex    int          `json:"lastProcessedIndex"`
	ProcessedCount        int          `json:"processedCount"`
	ProcessedBytes        int64        `json:"processedBytes"`
	TotalEntries          int          `json:"totalEntries"`
	ManifestChunksWritten int          `json:"manifestChunksWritten"`
	RootPrefix            string       `json:"rootPrefix"`
	Errors                []EntryError `json:"errors,omitempty"` // the first maxCheckpointErrors
	ErrorCount            int          `json:"errorCount,omitempty"`
}

func (cp *JobCheckpoint) addError(e EntryError) {
	cp.ErrorCount++
	if len(cp.Errors) < maxCheckpointErrors {
		cp.Errors = append(cp.Errors, e.cut())
	}
}

// EntryError records an error for a specific archive entry.
type EntryError struct {
	Index int    `json:"index"`
	Path  string `json:"path"`
	Error string `json:"error"`
}

func (e EntryError) cut() EntryError {
	e.Path, e.Error = cutText(e.Path), cutText(e.Error)
	return e
}

// CheckpointManager reads and writes checkpoints to object storage.
type CheckpointManager struct {
	storage ObjectStorage
	key     string
}

// NewCheckpointManager creates a new CheckpointManager.
// NewCheckpointManager keeps the checkpoint under root, the run's key prefix.
func NewCheckpointManager(storage ObjectStorage, root string) *CheckpointManager {
	return &CheckpointManager{
		storage: storage,
		key:     root + "/_archive/_checkpoint.json",
	}
}

// Load reads the checkpoint from storage. Returns (nil, nil) only when the
// checkpoint object is explicitly absent (ErrObjectNotFound — i.e. first
// run). Any other error (transient R2 5xx, network blip, timeout) is
// surfaced to the caller so we don't silently discard an in-flight
// extraction's progress on a momentary backend hiccup.
func (cm *CheckpointManager) Load(ctx context.Context) (*JobCheckpoint, error) {
	body, err := cm.storage.GetObject(ctx, cm.key)
	if err != nil {
		if errors.Is(err, ErrObjectNotFound) {
			return nil, nil
		}
		return nil, fmt.Errorf("failed to load checkpoint: %w", err)
	}
	defer func() { _ = body.Close() }()

	data, err := io.ReadAll(body)
	if err != nil {
		return nil, fmt.Errorf("failed to read checkpoint: %w", err)
	}

	var cp JobCheckpoint
	if err := json.Unmarshal(data, &cp); err != nil {
		return nil, fmt.Errorf("failed to unmarshal checkpoint: %w", err)
	}
	// Older checkpoints keep every error, uncut and without a count.
	cp.ErrorCount = max(cp.ErrorCount, len(cp.Errors))
	cp.Errors = cp.Errors[:min(len(cp.Errors), maxCheckpointErrors)]
	for i, e := range cp.Errors {
		cp.Errors[i] = e.cut()
	}
	return &cp, nil
}

// Save writes the checkpoint to storage.
func (cm *CheckpointManager) Save(ctx context.Context, cp *JobCheckpoint) error {
	data, err := json.Marshal(cp)
	if err != nil {
		return fmt.Errorf("failed to marshal checkpoint: %w", err)
	}

	if err := cm.storage.PutObject(ctx, cm.key, bytes.NewReader(data), int64(len(data)), "application/json", nil); err != nil {
		return fmt.Errorf("failed to save checkpoint: %w", err)
	}
	return nil
}

// Delete removes the checkpoint from storage.
func (cm *CheckpointManager) Delete(ctx context.Context) error {
	return cm.storage.DeleteObject(ctx, cm.key)
}
