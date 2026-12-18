// Package jobs runs background work: the bounded per-site scheduler, the
// DownloadOutput job and startup crash recovery.
package jobs

import (
	"context"
	"errors"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fsx"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

var (
	errUserCanceled = errors.New("canceled by user")
	errShutdown     = errors.New("daemon shutting down")
)

// Options tune the scheduler (tests shrink the timings).
type Options struct {
	Backoff    []time.Duration // retry delays, default 5s/10s/20s
	MaxRetries int             // default 3
	Jitter     func(time.Duration) time.Duration
	Tick       time.Duration            // poll interval, default 250ms
	Spacing    map[string]time.Duration // per-site start spacing override
	Sidecars   int                      // concurrent sidecar writers, default 2
}

func (o *Options) defaults() {
	if len(o.Backoff) == 0 {
		o.Backoff = []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second}
	}
	if o.MaxRetries == 0 {
		o.MaxRetries = 3
	}
	if o.Jitter == nil {
		o.Jitter = func(d time.Duration) time.Duration {
			return time.Duration(float64(d) * (0.8 + 0.4*rand.Float64()))
		}
	}
	if o.Tick == 0 {
		o.Tick = 250 * time.Millisecond
	}
	if o.Sidecars == 0 {
		o.Sidecars = 2
	}
}

type siteState struct {
	active    int
	lastStart time.Time
	cooldown  time.Time // CDN 429 cooldown, tracked in memory only
}

// Scheduler dispatches outputs with per-site limits: Pixiv one at a time,
// Zerochan two at a time with >= 500 ms between starts, and a shared CDN
// cooldown after a 429.
type Scheduler struct {
	deps    *app.Deps
	opts    Options
	notify  chan struct{}
	mu      sync.Mutex
	running map[int64]context.CancelCauseFunc
	sites   map[string]*siteState
	sidecar int
	wg      sync.WaitGroup
}

// New creates a scheduler.
func New(deps *app.Deps, opts Options) *Scheduler {
	opts.defaults()
	return &Scheduler{
		deps: deps, opts: opts,
		notify:  make(chan struct{}, 1),
		running: map[int64]context.CancelCauseFunc{},
		sites:   map[string]*siteState{},
	}
}

// Notify wakes the dispatcher.
func (s *Scheduler) Notify() {
	select {
	case s.notify <- struct{}{}:
	default:
	}
}

// Cancel aborts running outputs (job cancel action).
func (s *Scheduler) Cancel(ids []int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, id := range ids {
		if c, ok := s.running[id]; ok {
			c(errUserCanceled)
		}
	}
}

// Active returns the number of outputs being processed.
func (s *Scheduler) Active() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.running)
}

// Run dispatches until ctx is done, then aborts running work (which is
// requeued) and waits for workers to exit.
func (s *Scheduler) Run(ctx context.Context) {
	t := time.NewTicker(s.opts.Tick)
	defer t.Stop()
	for {
		s.dispatch(ctx)
		select {
		case <-ctx.Done():
			s.mu.Lock()
			for _, c := range s.running {
				c(errShutdown)
			}
			s.mu.Unlock()
			s.wg.Wait()
			return
		case <-s.notify:
		case <-t.C:
		}
	}
}

func (s *Scheduler) dispatch(ctx context.Context) {
	if ctx.Err() != nil || s.deps.Root == nil {
		return
	}
	for _, name := range s.deps.Sites.Names() {
		p, _ := s.deps.Sites.Get(name)
		spacing := p.MinSpacing
		if v, ok := s.opts.Spacing[name]; ok {
			spacing = v
		}
		for {
			s.mu.Lock()
			st := s.site(name)
			now := time.Now()
			ok := st.active < p.MaxConcurrent && !now.Before(st.cooldown) && now.Sub(st.lastStart) >= spacing
			s.mu.Unlock()
			if !ok {
				break
			}
			o, err := s.deps.Store.Claim(ctx, name, true, fsx.TempPath)
			if err != nil || o == nil {
				if err != nil && ctx.Err() == nil {
					s.deps.Logger.Error("claim", "site", name, "err", err)
				}
				break
			}
			s.mu.Lock()
			st.active++
			st.lastStart = time.Now()
			s.mu.Unlock()
			s.start(ctx, o, func(cooldown time.Duration) {
				s.mu.Lock()
				st.active--
				if cooldown > 0 {
					if until := time.Now().Add(cooldown); until.After(st.cooldown) {
						st.cooldown = until
					}
				}
				s.mu.Unlock()
			})
		}
		for {
			s.mu.Lock()
			ok := s.sidecar < s.opts.Sidecars
			s.mu.Unlock()
			if !ok {
				break
			}
			o, err := s.deps.Store.Claim(ctx, name, false, fsx.TempPath)
			if err != nil || o == nil {
				if err != nil && ctx.Err() == nil {
					s.deps.Logger.Error("claim sidecar", "site", name, "err", err)
				}
				break
			}
			s.mu.Lock()
			s.sidecar++
			s.mu.Unlock()
			s.start(ctx, o, func(time.Duration) {
				s.mu.Lock()
				s.sidecar--
				s.mu.Unlock()
			})
		}
	}
}

func (s *Scheduler) site(name string) *siteState {
	st, ok := s.sites[name]
	if !ok {
		st = &siteState{}
		s.sites[name] = st
	}
	return st
}

func (s *Scheduler) start(parent context.Context, o *models.Output, done func(cooldown time.Duration)) {
	ctx, cancel := context.WithCancelCause(context.WithoutCancel(parent))
	s.mu.Lock()
	s.running[o.ID] = cancel
	s.mu.Unlock()
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		p, _ := s.deps.Sites.Get(o.Site)
		job := &DownloadOutput{Deps: s.deps, Output: o, Policy: p, Opts: s.opts}
		if err := job.Handle(ctx); err != nil {
			s.deps.Logger.Warn("output", "id", o.ID, "job", o.JobID, "work", o.WorkID, "err", err)
		}
		s.mu.Lock()
		delete(s.running, o.ID)
		s.mu.Unlock()
		cancel(nil)
		done(job.Cooldown)
		s.deps.Life.Touch()
		s.Notify()
	}()
}
