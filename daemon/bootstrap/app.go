// Package bootstrap wires the daemon explicitly, in cold-start order:
//
//  1. load config + admin token
//  2. acquire the single-instance lock (existence-only mutex / flock)
//  3. bind 127.0.0.1:<port> (short bounded retry for a draining predecessor)
//  4. serve immediately: /v1/ping answers ready:false with the incarnation
//  5. open SQLite (WAL, one connection), migrate, load site tokens
//  6. open archiveRoot via os.Root, run crash recovery
//  7. start the worker pool and idle ticker, then flip ready:true
//
// Shutdown (signal, admin stop, idle drain) runs in reverse: stop accepting,
// drain HTTP, stop workers (running outputs are requeued), close SQLite and
// the root, close the log files, and only then release the lock.
//
// Log files (logs/errors-*.log, logs/verbose-*.log) are opened only after
// the lock is held, so a wake that finds a running daemon never touches
// them.
package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/database/migrations"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/config"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fetch"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fsx"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/lock"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/logx"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/sites"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/store"
	"github.com/WimpyWasp/aether-downloader/daemon/jobs"
	"github.com/WimpyWasp/aether-downloader/daemon/routes"
)

// ReadyHook starts an optional companion after readiness. It must return
// promptly. Its cleanup runs before the scheduler, archive and lock close.
type ReadyHook func(*app.Deps) func()

// Options configure Start. Zero values mean production defaults.
type Options struct {
	OnReady ReadyHook
	Version string
	DataDir string
	Config  *config.Config // nil: load from DataDir
	Addr    string         // listen override, e.g. "127.0.0.1:0" in tests
	// Logger receives every record. With FileLogs it is added to the file
	// logs; without, it is the only logger (default: JSON to stderr).
	Logger *slog.Logger
	// FileLogs opens the error log (and the verbose log when config.toml
	// sets verboseLog) under <DataDir>/logs once the lock is held.
	FileLogs bool
	// Stderr receives INFO and up from the moment Start runs (aetherd run).
	Stderr io.Writer
	// IgnoredArgs is logged as a warning once the logs are open (wake).
	IgnoredArgs int
	// LogOptions overrides file log limits (tests).
	LogOptions  logx.Options
	Fetch       fetch.Options
	Scheduler   jobs.Options
	LockName    string
	LockTimeout time.Duration
	IdleTick    time.Duration // default 30s
}

// ErrAlreadyRunning is returned when a healthy instance already serves.
var ErrAlreadyRunning = errors.New("aetherd is already running")

// App is a running daemon.
type App struct {
	Deps *app.Deps

	opts          Options
	lock          lock.Lock
	ln            net.Listener
	srv           *http.Server
	serveErr      chan error
	initDone      chan struct{}
	stopCompanion func()
	initErr       error
	cancel        context.CancelFunc
	sched         *jobs.Scheduler
	schedWG       sync.WaitGroup
	logs          *logx.Logs
}

// Start brings the daemon up to "serving ping" and continues the cold start
// in the background. It returns ErrAlreadyRunning when a healthy instance
// holds the lock.
func Start(ctx context.Context, o Options) (*App, error) {
	if o.DataDir == "" {
		d, err := config.DataDir()
		if err != nil {
			return nil, err
		}
		o.DataDir = d
	}
	if err := os.MkdirAll(o.DataDir, 0o700); err != nil {
		return nil, err
	}
	// Until the lock is held, only stderr (or the caller's logger) is used.
	pre := o.Logger
	if pre == nil && !o.FileLogs {
		pre = slog.New(slog.NewJSONHandler(os.Stderr, nil))
	}
	if pre == nil {
		var w io.Writer = io.Discard
		if o.Stderr != nil {
			w = o.Stderr
		}
		pre = slog.New(slog.NewJSONHandler(w, nil))
	}
	cfg := o.Config
	if cfg == nil {
		c, err := config.Load(o.DataDir)
		if err != nil {
			return nil, preLockFailure(o, nil, "load config", err)
		}
		cfg = c
	}
	addr := o.Addr
	if addr == "" {
		addr = "127.0.0.1:" + strconv.Itoa(cfg.Port)
	}
	adminTok, err := EnsureAdminToken(o.DataDir)
	if err != nil {
		return nil, preLockFailure(o, cfg, "admin token", err)
	}

	l, running, err := lock.Acquire(ctx, lock.Options{
		Name:    o.LockName,
		Path:    config.LockPath(o.DataDir),
		Timeout: o.LockTimeout,
		Healthy: HealthyProbe(addr, adminTok),
	})
	if err != nil {
		return nil, err // not ours to log: another instance may own the logs
	}
	if running {
		return nil, ErrAlreadyRunning
	}
	logs, log, err := openLogs(o, cfg, pre)
	if err != nil {
		l.Release()
		return nil, err
	}
	release := func() {
		if logs != nil {
			logs.Close()
		}
		l.Release()
	}
	if o.IgnoredArgs > 0 {
		log.Warn("wake: ignoring unexpected arguments", "count", o.IgnoredArgs)
	}
	ln, err := listen(ctx, addr)
	if err != nil {
		log.Error("listen failed", "err", err)
		release()
		return nil, err
	}

	deps := &app.Deps{
		Version:     o.Version,
		DataDir:     o.DataDir,
		Config:      cfg,
		HostPort:    ln.Addr().String(),
		Incarnation: app.NewUUID(),
		Sites:       sites.Default(),
		Tokens:      &app.Tokens{},
		Life:        app.NewLifecycle(cfg.Idle()),
		Rev:         &app.Rev{},
		Logger:      log,
		Fetch:       fetch.New(o.Fetch),
	}
	deps.Refusals = app.NewRefusalLog(log)
	deps.Tokens.SetAdmin(adminTok)

	a := &App{Deps: deps, opts: o, lock: l, ln: ln, serveErr: make(chan error, 1), initDone: make(chan struct{}), logs: logs}
	a.srv = &http.Server{
		Handler:           routes.Handler(deps),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
		ErrorLog:          slog.NewLogLogger(log.Handler(), slog.LevelWarn),
	}
	go func() { a.serveErr <- a.srv.Serve(ln) }()
	log.Info("serving", "addr", deps.HostPort, "incarnation", deps.Incarnation, "pid", os.Getpid(), "version", o.Version,
		"verboseLog", cfg.VerboseLog)

	bg, cancel := context.WithCancel(context.WithoutCancel(ctx))
	a.cancel = cancel
	go a.coldStart(bg)
	return a, nil
}

// openLogs opens the file logs (FileLogs) once the lock is held and returns
// the logger every component uses from then on.
func openLogs(o Options, cfg *config.Config, pre *slog.Logger) (*logx.Logs, *slog.Logger, error) {
	if !o.FileLogs {
		return nil, pre, nil
	}
	lo := o.LogOptions
	lo.Dir = config.LogDir(o.DataDir)
	lo.Verbose = cfg.VerboseLog
	lo.Also = o.Stderr
	if o.Logger != nil {
		lo.Extra = o.Logger.Handler()
	}
	logs, err := logx.Open(lo)
	if err != nil {
		pre.Error("open logs", "err", err)
		return nil, nil, fmt.Errorf("open logs: %w", err)
	}
	return logs, logs.Logger, nil
}

// preLockFailure records a startup failure that happened before the lock
// was taken (bad config.toml, unreadable admin token). A windowless wake has
// no other way to report it, so when no instance holds the lock it is taken
// briefly to write one line to the error log; when one does, nothing is
// written (that instance owns the logs).
func preLockFailure(o Options, cfg *config.Config, what string, cause error) error {
	err := fmt.Errorf("%s: %w", what, cause)
	if !o.FileLogs {
		return err
	}
	name := o.LockName
	if name == "" {
		name = lock.DefaultName
	}
	l, lerr := lock.TryAcquire(name, config.LockPath(o.DataDir))
	if lerr != nil {
		return err
	}
	defer l.Release()
	lo := o.LogOptions
	lo.Dir = config.LogDir(o.DataDir)
	lo.Verbose = cfg != nil && cfg.VerboseLog
	if logs, e := logx.Open(lo); e == nil {
		logs.Logger.Error("startup failed", "stage", what, "err", cause)
		logs.Close()
	}
	return err
}

// listen binds IPv4 loopback. Go's default listener sets SO_REUSEADDR only
// on Unix (never SO_EXCLUSIVEADDRUSE on Windows), so a predecessor's
// TIME_WAIT sockets never block re-binding after an idle shutdown. A short
// bounded retry covers a predecessor that is still closing its listener.
func listen(ctx context.Context, addr string) (net.Listener, error) {
	deadline := time.Now().Add(2 * time.Second)
	for {
		ln, err := net.Listen("tcp4", addr)
		if err == nil {
			return ln, nil
		}
		if (!errors.Is(err, syscall.EADDRINUSE) && !isAddrInUse(err)) || time.Now().After(deadline) {
			return nil, fmt.Errorf("bind %s: %w (is another program using this port? set `port` in config.toml)", addr, err)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func isAddrInUse(err error) bool {
	return strings.Contains(err.Error(), "address already in use") || strings.Contains(err.Error(), "Only one usage of each socket address")
}

func (a *App) coldStart(ctx context.Context) {
	defer close(a.initDone)
	if err := a.initState(ctx); err != nil {
		a.initErr = err
		a.Deps.Logger.Error("cold start failed", "err", err)
		a.Deps.Life.RequestStop("init_failed")
		return
	}
	a.Deps.Life.SetReady()
	if draining, _ := a.Deps.Life.Draining(); !draining && a.opts.OnReady != nil {
		a.stopCompanion = a.opts.OnReady(a.Deps)
	}
	a.Deps.Logger.Info("ready", "rev", a.Deps.Rev.Current())
}

func (a *App) initState(ctx context.Context) error {
	d := a.Deps
	db, err := store.OpenDB(config.DBPath(d.DataDir))
	if err != nil {
		return fmt.Errorf("open db: %w", err)
	}
	if err := migrations.Run(ctx, db); err != nil {
		db.Close()
		return fmt.Errorf("migrate: %w", err)
	}
	st := store.New(db, d.Rev)
	maxRev, err := st.MaxRev(ctx)
	if err != nil {
		db.Close()
		return err
	}
	d.Rev.Init(maxRev)
	toks, err := st.Tokens(ctx, true)
	if err != nil {
		db.Close()
		return err
	}
	d.Tokens.SetSiteTokens(toks)
	if d.Config.VerboseLog && d.Logger.Enabled(ctx, slog.LevelInfo) {
		log := d.Logger
		st.OnJobDone = func(sum store.JobSummary) {
			attrs := []any{"job", sum.JobID, "site", sum.Site, "kind", sum.Kind, "works", sum.Works, "outputs", sum.Outputs,
				"duration", sum.Duration.Round(time.Millisecond).String()}
			for _, k := range []string{"saved", "skipped", "failed", "needs_browser", "unknown", "canceled"} {
				if n := sum.ByState[k]; n > 0 {
					attrs = append(attrs, k, n)
				}
			}
			if sum.Canceled {
				attrs = append(attrs, "jobCanceled", true)
			}
			if sum.SealReason != "" {
				attrs = append(attrs, "sealReason", sum.SealReason)
			}
			log.Info("job finished", attrs...)
		}
	}
	d.Store = st

	root, vol, code, why := OpenArchive(d.Config.ArchiveRoot)
	d.Root, d.ArchiveCode, d.ArchiveErr = root, code, why
	d.ArchiveFS, d.ArchiveHardlinks = vol.Filesystem, vol.Hardlinks
	if why != "" {
		d.Logger.Warn("archive unavailable", "code", code, "reason", why)
	} else if root != nil {
		d.Logger.Info("archive opened", "fs", vol.Filesystem, "hardlinks", vol.Hardlinks)
	}
	if root != nil && d.Config.DupMode == "hardlink" && !vol.Hardlinks {
		d.Logger.Warn("archive volume does not support hard links; duplicates will use copy mode", "fs", vol.Filesystem)
	}
	rep, err := jobs.Recover(ctx, d)
	if err != nil {
		return fmt.Errorf("recover: %w", err)
	}
	d.Logger.Info("recovered", "requeued", rep.Requeued, "adopted", rep.Adopted, "published", rep.Published, "unknown", rep.Unknown, "swept", rep.Swept)

	a.sched = jobs.New(d, a.opts.Scheduler)
	d.Queue = a.sched
	sched := a.sched
	d.Life.SetBusy(func() bool { return sched.Active() > 0 })
	a.schedWG.Add(2)
	go func() { defer a.schedWG.Done(); a.sched.Run(ctx) }()
	go func() { defer a.schedWG.Done(); a.idleLoop(ctx) }()
	return nil
}

// OpenArchive opens archiveRoot as an os.Root after verifying the volume.
// It returns a stable site-safe code plus a local diagnostic instead of an
// error so the daemon still serves (capabilities reports writable:false)
// when the archive is misconfigured. Only the code ever reaches a site.
func OpenArchive(dir string) (root *os.Root, vol fsx.VolumeInfo, code, detail string) {
	if dir == "" {
		return nil, vol, app.ArchiveNotConfigured, "archiveRoot is not set in config.toml"
	}
	if err := config.ValidateArchiveRoot(dir); err != nil {
		return nil, vol, app.ArchiveNotConfigured, err.Error()
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, vol, app.ArchiveMissing, "create archiveRoot: " + err.Error()
	}
	vol, err := fsx.CheckVolume(dir)
	if err != nil {
		return nil, vol, app.ArchiveUnsupportedVolume, err.Error()
	}
	r, err := os.OpenRoot(dir)
	if err != nil {
		return nil, vol, app.ArchiveUnavailable, "open archiveRoot: " + err.Error()
	}
	return r, vol, "", ""
}

func (a *App) idleLoop(ctx context.Context) {
	tick := a.opts.IdleTick
	if tick == 0 {
		tick = 30 * time.Second
	}
	t := time.NewTicker(tick)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			drained := a.Deps.Life.IdleCheck(func() bool {
				if a.sched.Active() > 0 {
					return true
				}
				busy, err := a.Deps.Store.HasRunnableWork(ctx)
				return err != nil || busy
			})
			if drained {
				a.Deps.Logger.Info("idle timeout reached; draining")
				return
			}
		}
	}
}

// Addr returns the bound "127.0.0.1:<port>".
func (a *App) Addr() string { return a.Deps.HostPort }

// Wait blocks until a stop is requested (signal via ctx, admin stop, idle
// drain or init failure) and then shuts down in order.
func (a *App) Wait(ctx context.Context) error {
	select {
	case <-ctx.Done():
		a.Deps.Life.RequestStop("signal")
	case <-a.Deps.Life.Done():
	case err := <-a.serveErr:
		a.Deps.Logger.Error("http server stopped", "err", err)
		a.Deps.Life.RequestStop("serve_error")
	}
	return a.shutdown()
}

func (a *App) shutdown() error {
	_, reason := a.Deps.Life.Draining()
	a.Deps.Logger.Info("shutting down", "reason", reason)
	sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// Shutdown closes the listener first, so a concurrent wake sees a
	// refused connection and waits on the lock instead of exiting.
	_ = a.srv.Shutdown(sctx)
	<-a.initDone
	if a.stopCompanion != nil {
		a.stopCompanion()
	}
	a.cancel()
	a.schedWG.Wait()
	if a.Deps.Store != nil {
		a.Deps.Store.Close()
	}
	if a.Deps.Root != nil {
		a.Deps.Root.Close()
	}
	a.Deps.Refusals.Flush()
	a.Deps.Logger.Info("stopped")
	if a.logs != nil {
		a.logs.Close() // before the lock: the next instance may open them
	}
	err := a.lock.Release()
	if a.initErr != nil {
		return a.initErr
	}
	return err
}

// Run starts the daemon and blocks until it stops.
func Run(ctx context.Context, o Options) error {
	a, err := Start(ctx, o)
	if err != nil {
		return err
	}
	return a.Wait(ctx)
}

// EnsureAdminToken reads or creates the local admin token (0600).
func EnsureAdminToken(dataDir string) (string, error) {
	p := config.AdminTokenPath(dataDir)
	b, err := os.ReadFile(p)
	if err == nil {
		if t := strings.TrimSpace(string(b)); t != "" {
			return t, nil
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return "", err
	}
	tok := app.NewToken()
	if err := os.WriteFile(p, []byte(tok+"\n"), 0o600); err != nil {
		return "", err
	}
	return tok, nil
}

// HealthyProbe reports whether the lock holder is serving and not draining:
// a 200 ms TCP dial, then (best effort) the admin status. A holder that is
// draining is "unhealthy", so a racing wake keeps retrying the lock and
// takes over instead of exiting.
func HealthyProbe(addr, adminTok string) func() bool {
	tcp := lock.TCPHealthy(addr, 200*time.Millisecond)
	return func() bool {
		if !tcp() {
			return false
		}
		st, err := AdminCall(addr, adminTok, http.MethodGet, "/v1/admin/status", 500*time.Millisecond)
		if err != nil {
			return true // port open and our lock is held: assume healthy
		}
		return st["state"] != "draining"
	}
}

var errAdminRedirect = errors.New("admin client refuses redirects")

// AdminHTTPError is a non-2xx admin API reply.
type AdminHTTPError struct {
	Method, Path string
	Status       int
}

func (e *AdminHTTPError) Error() string {
	return fmt.Sprintf("%s %s: HTTP %d", e.Method, e.Path, e.Status)
}

// AdminCall performs an admin API request and decodes the JSON reply.
func AdminCall(addr, adminTok, method, path string, timeout time.Duration) (map[string]any, error) {
	var body *strings.Reader
	if method != http.MethodGet {
		body = strings.NewReader("{}")
	} else {
		body = strings.NewReader("")
	}
	req, err := http.NewRequest(method, "http://"+addr+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-Aether-Token", adminTok)
	if method != http.MethodGet {
		req.Header.Set("Content-Type", "application/json")
	}
	c := &http.Client{
		Timeout:   timeout,
		Transport: &http.Transport{Proxy: nil},
		// Never follow redirects: the admin token must only ever reach
		// the loopback daemon that was asked.
		CheckRedirect: func(*http.Request, []*http.Request) error { return errAdminRedirect },
	}
	resp, err := c.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return nil, &AdminHTTPError{Method: method, Path: path, Status: resp.StatusCode}
	}
	var m map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&m); err != nil {
		return nil, err
	}
	return m, nil
}
