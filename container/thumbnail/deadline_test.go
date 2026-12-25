package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func shortLimits(t *testing.T) (stopped chan struct{}) {
	t.Helper()
	run, read, grace, stop := maxRun, maxRead, libvipsGrace, stopProcess
	t.Cleanup(func() { maxRun, maxRead, libvipsGrace, stopProcess = run, read, grace, stop })
	stopped = make(chan struct{}, 1)
	maxRun, libvipsGrace, stopProcess = 100*time.Millisecond, 100*time.Millisecond, func() { stopped <- struct{}{} }
	return stopped
}

func TestARunThatDoesNotEndStopsTheProcess(t *testing.T) {
	stopped := shortLimits(t)
	release := make(chan struct{})
	defer close(release)
	err := inTime(context.Background(), func(context.Context) error { <-release; return nil })
	var permanent permanentError
	if !errors.As(err, &permanent) {
		t.Errorf("got %v, want an error that is not retried", err)
	}
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Error("the process goes on")
	}
}

func TestARunWhoseCallerLeftStopsTheProcess(t *testing.T) {
	stopped := shortLimits(t)
	maxRun = time.Hour
	release := make(chan struct{})
	defer close(release)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_ = inTime(ctx, func(context.Context) error { <-release; return nil })
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Error("the process goes on")
	}
}

func TestASlowStoreIsTriedAgain(t *testing.T) {
	stopped := shortLimits(t)
	maxRun, maxRead, libvipsGrace = time.Hour, 100*time.Millisecond, 10*time.Second
	release := make(chan struct{})
	slow := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-release }))
	defer slow.Close()
	defer close(release)
	if status, answer, _ := post(t, (&store{Server: slow}).signedRequest()); status != http.StatusInternalServerError {
		t.Errorf("got %d %s", status, answer)
	}
	if len(stopped) > 0 {
		t.Error("the process was stopped")
	}
}

func TestAPanicIsAnError(t *testing.T) {
	shortLimits(t)
	if err := inTime(context.Background(), func(context.Context) error { panic("broken") }); err == nil {
		t.Error("got no error")
	}
}

func TestGenerateEndsWhenItsCallerLeaves(t *testing.T) {
	stopped := shortLimits(t)
	maxRun, libvipsGrace = time.Hour, 10*time.Second
	release := make(chan struct{})
	slow := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-release }))
	defer slow.Close()
	defer close(release)
	body, err := json.Marshal((&store{Server: slow}).signedRequest())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	ended := make(chan struct{})
	go func() {
		handleGenerate(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/generate", bytes.NewReader(body)).WithContext(ctx))
		close(ended)
	}()
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Error("the run goes on")
	}
	if len(stopped) > 0 {
		t.Error("the process was stopped")
	}
}

// expiring reaches its deadline as soon as the source was sent.
type expiring struct {
	context.Context
	sent *atomic.Bool
}

func (c expiring) Err() error {
	if c.sent.Load() {
		return context.DeadlineExceeded
	}
	return nil
}

func TestAnImageThatTakesTooLongIsNotTriedAgain(t *testing.T) {
	var sent atomic.Bool
	source, puts := pngImage(t, 200, 100), atomic.Int32{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			puts.Add(1)
			return
		}
		sent.Store(true)
		_, _ = w.Write(source)
	}))
	defer server.Close()
	body, err := json.Marshal((&store{Server: server}).signedRequest())
	if err != nil {
		t.Fatal(err)
	}
	var req generateRequest
	if err := json.Unmarshal(body, &req); err != nil {
		t.Fatal(err)
	}
	_, err = generate(expiring{context.Background(), &sent}, req)
	var permanent permanentError
	if !errors.As(err, &permanent) || puts.Load() > 0 {
		t.Errorf("got %v after %d writes", err, puts.Load())
	}
}
