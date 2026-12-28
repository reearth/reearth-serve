package main

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"

	"cloud.google.com/go/storage"
	"google.golang.org/api/googleapi"
)

// metadata changes an object's custom metadata as an application does once it
// knows its own id for the object, and expects nothing else to change.
func metadata(ctx context.Context, client *storage.Client, cfg config) error {
	obj := client.Bucket(cfg.bucket).Object("assets/ab/meta/a.txt")
	body := []byte("tagged later")
	before, err := write(ctx, obj, "text/plain", "", map[string]string{"k": "v"}, body)
	if err != nil {
		return fmt.Errorf("write: %w", err)
	}

	for _, step := range []struct {
		name string
		obj  *storage.ObjectHandle
		set  map[string]string
		want map[string]string
	}{
		{"merged", obj, map[string]string{"app-id": "01abc"}, map[string]string{"k": "v", "app-id": "01abc"}},
		{"matched", obj.If(storage.Conditions{GenerationMatch: before.Generation}), map[string]string{"k": "w"}, map[string]string{"k": "w", "app-id": "01abc"}},
		{"cleared", obj, map[string]string{}, nil},
	} {
		if _, err := step.obj.Update(ctx, storage.ObjectAttrsToUpdate{Metadata: step.set}); err != nil {
			return fmt.Errorf("%s: %w", step.name, err)
		}
		attrs, err := obj.Attrs(ctx)
		if err != nil {
			return fmt.Errorf("%s: attrs: %w", step.name, err)
		}
		if !maps.Equal(attrs.Metadata, step.want) {
			return fmt.Errorf("%s: want metadata %v, got %v", step.name, step.want, attrs.Metadata)
		}
		if attrs.Generation != before.Generation || attrs.ContentType != before.ContentType {
			return fmt.Errorf("%s: the generation or type changed: %d %q", step.name, attrs.Generation, attrs.ContentType)
		}
		if err := checkHashes(attrs, body); err != nil {
			return fmt.Errorf("%s: %w", step.name, err)
		}
		fmt.Println("metadata", step.name)
	}

	stale := obj.If(storage.Conditions{GenerationMatch: before.Generation + 1})
	if err := refused(ctx, stale, storage.ObjectAttrsToUpdate{Metadata: map[string]string{"k": "x"}}, http.StatusPreconditionFailed); err != nil {
		return err
	}
	if err := refused(ctx, obj, storage.ObjectAttrsToUpdate{ContentType: "text/html"}, http.StatusNotImplemented); err != nil {
		return err
	}
	var apiErr *googleapi.Error
	if err := stale.Delete(ctx); err == nil {
		return errors.New("stale delete succeeded")
	} else if !errors.As(err, &apiErr) || apiErr.Code != http.StatusPreconditionFailed {
		return fmt.Errorf("stale delete: want 412, got %w", err)
	}
	if err := obj.If(storage.Conditions{GenerationMatch: before.Generation}).Delete(ctx); err != nil {
		return fmt.Errorf("matched delete: %w", err)
	}
	if _, err := obj.Attrs(ctx); err == nil {
		return errors.New("deleted object still exists")
	} else if !errors.Is(err, storage.ErrObjectNotExist) {
		return fmt.Errorf("after delete: want missing object, got %w", err)
	}
	return nil
}

func refused(ctx context.Context, obj *storage.ObjectHandle, update storage.ObjectAttrsToUpdate, status int) error {
	_, err := obj.Retryer(storage.WithPolicy(storage.RetryNever)).Update(ctx, update)
	var apiErr *googleapi.Error
	if !errors.As(err, &apiErr) || apiErr.Code != status {
		return fmt.Errorf("update: want %d, got %v", status, err)
	}
	fmt.Println("refused with", status)
	return nil
}
