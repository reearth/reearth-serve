package main

import (
	"context"
	"sync/atomic"
	"testing"
	"time"
)

func TestStoppedHeartbeatHasNoBeatOnItsWay(t *testing.T) {
	var ended atomic.Bool
	started := make(chan struct{}, 1)
	stop := startHeartbeat(context.Background(), time.Millisecond, func() {
		select {
		case started <- struct{}{}:
		default:
		}
		time.Sleep(20 * time.Millisecond)
		if ended.Load() {
			t.Error("a beat went on after the heartbeat had stopped")
		}
	})
	<-started
	stop()
	ended.Store(true)
	stop()
	time.Sleep(30 * time.Millisecond)
}
