package lock

import (
	"context"
	"errors"
	"net"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestSingleInstanceAndHandoff(t *testing.T) {
	path := filepath.Join(t.TempDir(), "aetherd.lock")
	name := `Local\AetherTest-` + t.Name()
	ctx := context.Background()

	a, running, err := Acquire(ctx, Options{Name: name, Path: path})
	if err != nil || running || a == nil {
		t.Fatalf("first acquire: %v %v", err, running)
	}
	if _, err := TryAcquire(name, path); !errors.Is(err, ErrHeld) {
		t.Fatalf("second TryAcquire: %v", err)
	}

	// healthy holder: wake exits immediately with alreadyRunning
	start := time.Now()
	_, running, err = Acquire(ctx, Options{Name: name, Path: path, Healthy: func() bool { return true }})
	if err != nil || !running || time.Since(start) > time.Second {
		t.Fatalf("healthy holder: %v %v", err, running)
	}

	// draining holder (unhealthy): waits and takes over once released
	var probes atomic.Int32
	go func() { time.Sleep(300 * time.Millisecond); a.Release() }()
	b, running, err := Acquire(ctx, Options{Name: name, Path: path, Interval: 20 * time.Millisecond,
		Healthy: func() bool { probes.Add(1); return false }})
	if err != nil || running || b == nil {
		t.Fatalf("handoff: %v %v", err, running)
	}
	if probes.Load() < 2 {
		t.Fatalf("expected retries, got %d probes", probes.Load())
	}

	// holder never exits and never becomes healthy: bounded timeout
	_, _, err = Acquire(ctx, Options{Name: name, Path: path, Timeout: 150 * time.Millisecond, Interval: 20 * time.Millisecond, Healthy: func() bool { return false }})
	if !errors.Is(err, ErrHandoffTimeout) {
		t.Fatalf("timeout: %v", err)
	}
	b.Release()
	c, err := TryAcquire(name, path)
	if err != nil {
		t.Fatalf("re-wake after release: %v", err)
	}
	c.Release()
}

func TestTCPHealthy(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	if !TCPHealthy(addr, 200*time.Millisecond)() {
		t.Fatal("listener not healthy")
	}
	ln.Close()
	if TCPHealthy(addr, 200*time.Millisecond)() {
		t.Fatal("closed port healthy")
	}
}
