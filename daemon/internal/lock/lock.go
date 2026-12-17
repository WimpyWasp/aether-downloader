// Package lock enforces a single daemon instance per user session.
//
// Windows uses an existence-only named mutex: CreateMutexW(nil, FALSE, name)
// is held open for the whole process lifetime and only closed after HTTP
// shutdown and DB close. Nobody ever owns or waits on it (no ReleaseMutex,
// no WAIT_ABANDONED); the kernel closes the handle on exit or crash, so a
// stale lock is impossible. Other platforms use flock(LOCK_EX|LOCK_NB).
package lock

import (
	"context"
	"errors"
	"net"
	"time"
)

// DefaultName is the per-session Windows mutex name.
const DefaultName = `Local\AetherDownloaderDaemon`

// ErrHeld means another live process holds the lock.
var ErrHeld = errors.New("lock: another instance is running")

// ErrHandoffTimeout means the holder neither became healthy nor exited.
var ErrHandoffTimeout = errors.New("lock: previous instance did not finish shutting down")

// Lock is a held single-instance lock.
type Lock interface {
	Release() error
}

// Options control Acquire.
type Options struct {
	Name     string        // Windows mutex name (DefaultName)
	Path     string        // lock file for flock (non-Windows)
	Healthy  func() bool   // reports whether the current holder is serving
	Timeout  time.Duration // total handoff wait (default 5s)
	Interval time.Duration // retry interval (default 100ms)
}

// Acquire takes the lock, or reports alreadyRunning=true when the holder is
// healthy. When the holder exists but is not healthy (e.g. draining after an
// idle shutdown) it retries every Interval for up to Timeout so a wake that
// races a shutdown takes over instead of being dropped.
func Acquire(ctx context.Context, o Options) (l Lock, alreadyRunning bool, err error) {
	if o.Name == "" {
		o.Name = DefaultName
	}
	if o.Timeout == 0 {
		o.Timeout = 5 * time.Second
	}
	if o.Interval == 0 {
		o.Interval = 100 * time.Millisecond
	}
	deadline := time.Now().Add(o.Timeout)
	for {
		l, err := TryAcquire(o.Name, o.Path)
		if err == nil {
			return l, false, nil
		}
		if !errors.Is(err, ErrHeld) {
			return nil, false, err
		}
		if o.Healthy != nil && o.Healthy() {
			return nil, true, nil
		}
		if time.Now().After(deadline) {
			return nil, false, ErrHandoffTimeout
		}
		select {
		case <-ctx.Done():
			return nil, false, ctx.Err()
		case <-time.After(o.Interval):
		}
	}
}

// TCPHealthy returns a probe that succeeds when addr accepts a TCP connection
// within timeout.
func TCPHealthy(addr string, timeout time.Duration) func() bool {
	return func() bool {
		c, err := net.DialTimeout("tcp4", addr, timeout)
		if err != nil {
			return false
		}
		c.Close()
		return true
	}
}
