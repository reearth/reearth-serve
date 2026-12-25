package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"time"
)

var (
	// maxRun is under the 15 minutes a queue consumer may wait, and a signed URL is valid.
	maxRun = 10 * time.Minute
	// maxRead is what the source may take of maxRun, so that a slow object
	// store is not mistaken for an image that takes too long.
	maxRead = 3 * time.Minute
	// libvipsGrace is what a run gets to return after it was cancelled.
	libvipsGrace = 10 * time.Second
	// stopProcess leaves a second for the answer to be sent.
	stopProcess = func() {
		time.Sleep(time.Second)
		os.Exit(1)
	}
)

var errStuck = errors.New("making the thumbnails took too long")

// inTime ends a run at the deadline, or when the caller is gone. Requests to
// the object store stop with ctx. A libvips call cannot be
// stopped, so one that goes on takes the process with it: the container serves
// one asset, and the next request starts it again.
func inTime(ctx context.Context, run func(context.Context) error) error {
	ctx, cancel := context.WithTimeout(ctx, maxRun)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		defer func() {
			if p := recover(); p != nil {
				done <- fmt.Errorf("panic: %v", p)
			}
		}()
		done <- run(ctx)
	}()

	select {
	case err := <-done:
		return err
	case <-ctx.Done():
	}
	select {
	case err := <-done:
		return err
	case <-time.After(libvipsGrace):
		log.Print("stopping: a run was cancelled and does not end")
		go stopProcess()
		return permanentError{errStuck}
	}
}
