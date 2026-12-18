package app

import (
	"sync"
	"sync/atomic"
	"time"
)

// Lifecycle tracks readiness, activity and draining. The RWMutex makes the
// idle decision atomic with respect to new requests: requests enter under
// RLock and are refused once draining is set; the idle check runs under Lock
// so no request can slip in between "nothing to do" and "draining".
type Lifecycle struct {
	mu       sync.RWMutex
	draining bool
	reason   string
	inflight atomic.Int64
	last     atomic.Int64 // unix nanos of last authenticated activity
	ready    atomic.Bool
	idle     time.Duration
	stop     chan struct{}
	once     sync.Once
	Now      func() time.Time
	// Busy reports in-process work (running outputs) that keeps the daemon
	// awake; Remaining then reports the full idle timeout. Optional.
	busy atomic.Pointer[func() bool]
}

// NewLifecycle creates a lifecycle with the given idle timeout (0 = never).
func NewLifecycle(idle time.Duration) *Lifecycle {
	l := &Lifecycle{idle: idle, stop: make(chan struct{}), Now: time.Now}
	l.last.Store(time.Now().UnixNano())
	return l
}

// SetReady publishes cold-start completion.
func (l *Lifecycle) SetReady() { l.ready.Store(true) }

// Ready reports cold-start completion.
func (l *Lifecycle) Ready() bool { return l.ready.Load() }

// Enter admits a request unless draining. touch records activity (passive
// polls pass false so they never keep the daemon awake).
func (l *Lifecycle) Enter(touch bool) (leave func(), ok bool) {
	l.mu.RLock()
	defer l.mu.RUnlock()
	if l.draining {
		return nil, false
	}
	l.inflight.Add(1)
	if touch {
		l.last.Store(l.Now().UnixNano())
	}
	return func() { l.inflight.Add(-1) }, true
}

// SetBusy installs the in-process busy probe used by Remaining.
func (l *Lifecycle) SetBusy(f func() bool) { l.busy.Store(&f) }

// IdleTimeout returns the configured idle timeout (0 = never).
func (l *Lifecycle) IdleTimeout() time.Duration { return l.idle }

// Remaining returns how long until the daemon may begin an idle shutdown if
// no further activity arrives (never negative), or -1 when idle shutdown is
// disabled. Shutdown happens at the next idle tick after that point, and
// never while work is runnable.
func (l *Lifecycle) Remaining() time.Duration {
	if l.idle <= 0 {
		return -1
	}
	if f := l.busy.Load(); f != nil && (*f)() {
		return l.idle
	}
	rem := l.idle - l.Now().Sub(time.Unix(0, l.last.Load()))
	if rem < 0 {
		return 0
	}
	return rem
}

// Touch records activity without a request (e.g. worker progress).
func (l *Lifecycle) Touch() { l.last.Store(l.Now().UnixNano()) }

// Draining reports whether shutdown has begun, and why.
func (l *Lifecycle) Draining() (bool, string) {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.draining, l.reason
}

// Done is closed when a stop is requested.
func (l *Lifecycle) Done() <-chan struct{} { return l.stop }

// RequestStop starts draining (admin stop, signal).
func (l *Lifecycle) RequestStop(reason string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.beginDrain(reason)
}

func (l *Lifecycle) beginDrain(reason string) {
	if !l.draining {
		l.draining = true
		l.reason = reason
	}
	l.once.Do(func() { close(l.stop) })
}

// IdleCheck drains and returns true when the idle timeout elapsed, no request
// is in flight and busy() reports no runnable work.
func (l *Lifecycle) IdleCheck(busy func() bool) bool {
	if l.idle <= 0 {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.draining {
		return true
	}
	if l.inflight.Load() > 0 {
		return false
	}
	if l.Now().Sub(time.Unix(0, l.last.Load())) < l.idle {
		return false
	}
	if busy() {
		l.last.Store(l.Now().UnixNano()) // work counts as activity
		return false
	}
	l.beginDrain("idle")
	return true
}
