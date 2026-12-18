package app

import (
	"log/slog"
	"sort"
	"strconv"
	"sync"
	"time"
)

// RefusalWindow is the minimum time between two aggregated refusal lines.
const RefusalWindow = time.Minute

// RefusalLog aggregates refusals of unauthenticated requests (any web page
// can cause them) into at most one WARN line per window. It records only
// the HTTP status and a fixed 401 reason word, never request data.
type RefusalLog struct {
	log    *slog.Logger
	window time.Duration
	now    func() time.Time

	mu      sync.Mutex
	last    time.Time
	counts  map[int]int
	reasons map[string]int
	timer   *time.Timer
	closed  bool
}

// NewRefusalLog returns an aggregator writing to log (nil: count only).
func NewRefusalLog(log *slog.Logger) *RefusalLog {
	return NewRefusalLogWindow(log, RefusalWindow, time.Now)
}

// NewRefusalLogWindow is NewRefusalLog with a custom window and clock.
func NewRefusalLogWindow(log *slog.Logger, window time.Duration, now func() time.Time) *RefusalLog {
	return &RefusalLog{log: log, window: window, now: now, counts: map[int]int{}, reasons: map[string]int{}}
}

// Note counts one refusal. The first refusal after a quiet window is logged
// at once; later ones are folded into one line at the end of the window.
func (r *RefusalLog) Note(status int, reason string) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return
	}
	r.counts[status]++
	if reason != "" {
		r.reasons[reason]++
	}
	if r.timer != nil {
		return
	}
	since := r.now().Sub(r.last)
	if r.last.IsZero() || since >= r.window {
		r.emitLocked()
		return
	}
	r.timer = time.AfterFunc(r.window-since, func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.timer = nil
		if !r.closed {
			r.emitLocked()
		}
	})
}

// Flush logs any pending counts now and stops further logging (shutdown).
func (r *RefusalLog) Flush() {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.timer != nil {
		r.timer.Stop()
		r.timer = nil
	}
	r.emitLocked()
	r.closed = true
}

func (r *RefusalLog) emitLocked() {
	if len(r.counts) == 0 {
		return
	}
	r.last = r.now()
	total := 0
	statuses := make([]int, 0, len(r.counts))
	for s, n := range r.counts {
		statuses = append(statuses, s)
		total += n
	}
	sort.Ints(statuses)
	byStatus := make([]slog.Attr, 0, len(statuses))
	for _, s := range statuses {
		byStatus = append(byStatus, slog.Int(strconv.Itoa(s), r.counts[s]))
	}
	attrs := []any{"total", total, slog.Attr{Key: "status", Value: slog.GroupValue(byStatus...)}}
	if len(r.reasons) > 0 {
		keys := make([]string, 0, len(r.reasons))
		for k := range r.reasons {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		rs := make([]slog.Attr, 0, len(keys))
		for _, k := range keys {
			rs = append(rs, slog.Int(k, r.reasons[k]))
		}
		attrs = append(attrs, slog.Attr{Key: "unauthorized", Value: slog.GroupValue(rs...)})
	}
	if r.log != nil {
		r.log.Warn("unauthenticated requests refused", attrs...)
	}
	r.counts = map[int]int{}
	r.reasons = map[string]int{}
}
