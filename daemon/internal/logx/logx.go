// Package logx owns the daemon's log files:
//
//   - errors-*.log: always on. WARN and ERROR only (failures and refusals),
//     kept 30 days (with a 20 MB safety cap).
//   - verbose-*.log: opt-in (config.toml verboseLog = true). INFO and up:
//     errors plus successes, lifecycle lines and one summary per finished
//     job. Kept 30 days or 10 MB in total (active file included), whichever
//     comes first, enforced while the daemon runs.
//
// Every string attribute is passed through Sanitize before it is written.
// Only bootstrap opens the logs, after it holds the single-instance lock,
// and closes them before it releases the lock.
package logx

import (
	"context"
	"io"
	"log/slog"
	"sync"
	"time"
)

// Retention defaults.
const (
	ErrorMaxAge         = 30 * 24 * time.Hour
	ErrorMaxBytes       = 20 << 20
	ErrorSegmentBytes   = 5 << 20
	VerboseMaxAge       = 30 * 24 * time.Hour
	VerboseMaxBytes     = 10 << 20
	VerboseSegmentBytes = 2 << 20
)

// Options configure Open.
type Options struct {
	Dir     string
	Verbose bool
	// Also receives INFO and up (aetherd run: stderr). nil = none.
	Also io.Writer
	// Extra is another handler that receives every record (tests).
	Extra slog.Handler
	Now   func() time.Time
	// Overrides for tests (zero = defaults above).
	VerboseMaxBytes, VerboseSegmentBytes int64
	JanitorEvery                         time.Duration // default 1h
}

// Logs is an open set of log files plus the logger writing to them.
type Logs struct {
	Logger         *slog.Logger
	Errors         *Sink
	Verbose        *Sink // nil when verbose logging is off
	verboseCleanup *Sink // also prunes old files when verbose output is disabled
	stop           chan struct{}
	wg             sync.WaitGroup
	once           sync.Once
}

// Open opens the error log (and the verbose log when enabled).
func Open(o Options) (*Logs, error) {
	if o.Now == nil {
		o.Now = time.Now
	}
	errs, err := OpenSink(SinkOptions{
		Dir: o.Dir, Prefix: "errors", MaxAge: ErrorMaxAge, MaxBytes: ErrorMaxBytes, SegmentBytes: ErrorSegmentBytes,
		Legacy: []string{"aetherd.log", "aetherd.log.1", "aetherd.log.2", "aetherd.log.3"}, Now: o.Now,
	})
	if err != nil {
		return nil, err
	}
	l := &Logs{Errors: errs, stop: make(chan struct{})}
	hs := []slog.Handler{slog.NewJSONHandler(errs, &slog.HandlerOptions{Level: slog.LevelWarn})}
	if o.Verbose {
		maxB, segB := o.VerboseMaxBytes, o.VerboseSegmentBytes
		if maxB == 0 {
			maxB = VerboseMaxBytes
		}
		if segB == 0 {
			segB = VerboseSegmentBytes
		}
		if segB > maxB {
			segB = maxB
		}
		v, err := OpenSink(SinkOptions{Dir: o.Dir, Prefix: "verbose", MaxAge: VerboseMaxAge, MaxBytes: maxB, SegmentBytes: segB, Now: o.Now})
		if err != nil {
			errs.Close()
			return nil, err
		}
		l.Verbose = v
		l.verboseCleanup = v
		hs = append(hs, slog.NewJSONHandler(v, &slog.HandlerOptions{Level: slog.LevelInfo}))
	}
	if !o.Verbose {
		// Troubleshooting is temporary. Keep expiring previous sessions
		// without creating a new verbose file or attaching a writer.
		v := &Sink{o: SinkOptions{Dir: o.Dir, Prefix: "verbose", MaxAge: VerboseMaxAge, MaxBytes: VerboseMaxBytes, Now: o.Now}}
		if err := v.scan(); err != nil {
			errs.Close()
			return nil, err
		}
		v.Prune()
		l.verboseCleanup = v
	}
	if o.Also != nil {
		hs = append(hs, slog.NewJSONHandler(o.Also, &slog.HandlerOptions{Level: slog.LevelInfo}))
	}
	if o.Extra != nil {
		hs = append(hs, o.Extra)
	}
	l.Logger = slog.New(NewHandler(hs...))
	every := o.JanitorEvery
	if every <= 0 {
		every = time.Hour
	}
	l.wg.Add(1)
	go l.janitor(every)
	return l, nil
}

func (l *Logs) janitor(every time.Duration) {
	defer l.wg.Done()
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-l.stop:
			return
		case <-t.C:
			l.Errors.Prune()
			l.verboseCleanup.Prune()
		}
	}
}

// Close stops the janitor and closes every file. Later records are dropped.
func (l *Logs) Close() error {
	var err error
	l.once.Do(func() {
		close(l.stop)
		l.wg.Wait()
		err = l.Errors.Close()
		if l.Verbose != nil {
			if e := l.Verbose.Close(); err == nil {
				err = e
			}
		}
	})
	return err
}

// Handler fans a record out to several handlers after sanitizing every
// string attribute (and error values) once.
type Handler struct{ hs []slog.Handler }

// NewHandler returns a sanitizing fan-out handler.
func NewHandler(hs ...slog.Handler) *Handler { return &Handler{hs: hs} }

// Enabled reports whether any target wants the level.
func (h *Handler) Enabled(ctx context.Context, lv slog.Level) bool {
	for _, x := range h.hs {
		if x.Enabled(ctx, lv) {
			return true
		}
	}
	return false
}

// Handle sanitizes and forwards the record.
func (h *Handler) Handle(ctx context.Context, r slog.Record) error {
	clean := slog.NewRecord(r.Time, r.Level, Sanitize(r.Message, 0), r.PC)
	r.Attrs(func(a slog.Attr) bool {
		clean.AddAttrs(sanitizeAttr(a))
		return true
	})
	var first error
	for _, x := range h.hs {
		if !x.Enabled(ctx, r.Level) {
			continue
		}
		if err := x.Handle(ctx, clean.Clone()); err != nil && first == nil {
			first = err
		}
	}
	return first
}

// WithAttrs implements slog.Handler.
func (h *Handler) WithAttrs(as []slog.Attr) slog.Handler {
	clean := make([]slog.Attr, len(as))
	for i, a := range as {
		clean[i] = sanitizeAttr(a)
	}
	n := &Handler{hs: make([]slog.Handler, len(h.hs))}
	for i, x := range h.hs {
		n.hs[i] = x.WithAttrs(clean)
	}
	return n
}

// WithGroup implements slog.Handler.
func (h *Handler) WithGroup(name string) slog.Handler {
	n := &Handler{hs: make([]slog.Handler, len(h.hs))}
	for i, x := range h.hs {
		n.hs[i] = x.WithGroup(name)
	}
	return n
}

func sanitizeAttr(a slog.Attr) slog.Attr {
	v := a.Value.Resolve()
	switch v.Kind() {
	case slog.KindString:
		return slog.String(a.Key, Sanitize(v.String(), 0))
	case slog.KindGroup:
		g := v.Group()
		out := make([]slog.Attr, len(g))
		for i, x := range g {
			out[i] = sanitizeAttr(x)
		}
		return slog.Attr{Key: a.Key, Value: slog.GroupValue(out...)}
	case slog.KindAny:
		if err, ok := v.Any().(error); ok && err != nil {
			return slog.String(a.Key, Sanitize(err.Error(), 0))
		}
	}
	return slog.Attr{Key: a.Key, Value: v}
}
