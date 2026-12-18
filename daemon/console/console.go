// Package console implements the aetherd CLI and the aetherdw wake entry.
package console

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"syscall"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/bootstrap"
	"github.com/WimpyWasp/aether-downloader/daemon/database/migrations"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/config"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/sites"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/store"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/winreg"
)

// Version is set at build time with -ldflags "-X .../console.Version=...".
var Version = "0.1.0-dev"

const usage = `aetherd — AetherDownloader local companion daemon

usage: aetherd <command> [flags]

commands:
  run                         run in the foreground (logs to stderr and files)
  wake                        run silently for aether://wake (windowless via aetherdw.exe)
  status                      show daemon status
  stop                        drain and stop the daemon
  token create --site S [--label L]   create a site token (printed once)
  token list                  list site tokens
  token revoke <id>           revoke a site token
  install [--archive DIR] [--port N] [--idle 15m] [--verbose-log on|off]
                              write config.toml and register aether:// (Windows)
  uninstall                   remove the aether:// registration
  probe [--archive DIR] [--live-cdn --pixiv-url U --zerochan-url U]
                              run local D0 checks
  version                     print version

data directory: $AETHER_DATA_DIR, %LOCALAPPDATA%\Aether (Windows) or ~/.local/share/aether
logs: <data directory>/logs/errors-*.log (always; 30 days) and verbose-*.log
      (install --verbose-log on; 30 days or 10 MB in total)
`

// Main runs the aetherd CLI and returns the exit code.
func Main(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	cmd, rest := args[0], args[1:]
	var err error
	switch cmd {
	case "run":
		err = cmdRun(rest, stderr)
	case "wake":
		return RunWake(rest, nil)
	case "status":
		err = cmdStatus(stdout)
	case "stop":
		err = cmdStop(stdout)
	case "token":
		err = cmdToken(rest, stdout)
	case "install":
		err = cmdInstall(rest, stdout)
	case "uninstall":
		err = cmdUninstall(stdout)
	case "probe":
		return cmdProbe(rest, stdout)
	case "version", "--version", "-v":
		fmt.Fprintf(stdout, "aetherd %s (%s/%s, %s)\n", Version, runtime.GOOS, runtime.GOARCH, runtime.Version())
	case "help", "--help", "-h":
		fmt.Fprint(stdout, usage)
	default:
		fmt.Fprintf(stderr, "unknown command %q\n\n%s", cmd, usage)
		return 2
	}
	if err != nil {
		if errors.Is(err, bootstrap.ErrAlreadyRunning) {
			fmt.Fprintln(stderr, "aetherd is already running")
			return 1
		}
		fmt.Fprintln(stderr, "error:", err)
		return 1
	}
	return 0
}

func signalContext() (context.Context, context.CancelFunc) {
	return signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
}

func cmdRun(args []string, stderr io.Writer) error {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	if err := fs.Parse(args); err != nil {
		return err
	}
	dataDir, err := config.DataDir()
	if err != nil {
		return err
	}
	ctx, cancel := signalContext()
	defer cancel()
	// Bootstrap opens the log files only after it holds the instance lock.
	return bootstrap.Run(ctx, bootstrap.Options{Version: Version, DataDir: dataDir, FileLogs: true, Stderr: stderr})
}

// RunWake is the aether://wake entry point (aetherdw.exe wake). Any extra
// arguments are ignored: the protocol handler is registered without "%1", and
// nothing from a URL may influence the daemon. If an instance is already
// healthy it exits 0 without touching the log files; if one is draining it
// waits (≤5 s) and takes over. Failures after the lock is taken are written
// to the error log by bootstrap.
func RunWake(args []string, onReady bootstrap.ReadyHook) int {
	dataDir, err := config.DataDir()
	if err != nil {
		return 1
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return 1
	}
	ctx, cancel := signalContext()
	defer cancel()
	err = bootstrap.Run(ctx, bootstrap.Options{Version: Version, DataDir: dataDir, FileLogs: true, IgnoredArgs: len(args), OnReady: onReady})
	if errors.Is(err, bootstrap.ErrAlreadyRunning) {
		return 0
	}
	if err != nil {
		return 1
	}
	return 0
}

func adminTarget() (addr, tok string, err error) {
	dataDir, err := config.DataDir()
	if err != nil {
		return "", "", err
	}
	cfg, err := config.Load(dataDir)
	if err != nil {
		return "", "", err
	}
	b, err := os.ReadFile(config.AdminTokenPath(dataDir))
	if err != nil {
		return "", "", fmt.Errorf("admin token: %w (has the daemon ever run?)", err)
	}
	return "127.0.0.1:" + strconv.Itoa(cfg.Port), string(trimNL(b)), nil
}

func trimNL(b []byte) []byte {
	for len(b) > 0 && (b[len(b)-1] == '\n' || b[len(b)-1] == '\r') {
		b = b[:len(b)-1]
	}
	return b
}

func cmdStatus(stdout io.Writer) error {
	addr, tok, err := adminTarget()
	if err != nil {
		return err
	}
	st, err := bootstrap.AdminCall(addr, tok, http.MethodGet, "/v1/admin/status", 3*time.Second)
	if err != nil {
		fmt.Fprintf(stdout, "not running (%s)\n", addr)
		return nil
	}
	keys := make([]string, 0, len(st))
	for k := range st {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		fmt.Fprintf(stdout, "%-12s %v\n", k, st[k])
	}
	return nil
}

func cmdStop(stdout io.Writer) error {
	addr, tok, err := adminTarget()
	if err != nil {
		return err
	}
	if _, err := bootstrap.AdminCall(addr, tok, http.MethodPost, "/v1/admin/stop", 3*time.Second); err != nil {
		fmt.Fprintln(stdout, "not running")
		return nil
	}
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if !bootstrap.HealthyProbe(addr, tok)() {
			fmt.Fprintln(stdout, "stopped")
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return errors.New("daemon did not stop within 15s")
}

func openStore(ctx context.Context) (*store.Store, error) {
	dataDir, err := config.DataDir()
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, err
	}
	db, err := store.OpenDB(config.DBPath(dataDir))
	if err != nil {
		return nil, err
	}
	if err := migrations.Run(ctx, db); err != nil {
		db.Close()
		return nil, err
	}
	return store.New(db, &app.Rev{}), nil
}

// reloadTokens asks a running daemon to refresh its in-memory token cache.
// A daemon that is not running needs nothing (it loads tokens on start).
func reloadTokens() error {
	addr, tok, err := adminTarget()
	if err != nil {
		return nil // never ran: no admin token, so no live cache either
	}
	return ReloadTokensAt(addr, tok, 3*time.Second)
}

// ReloadTokensAt posts /v1/admin/reload-tokens, retrying 503 (cold start)
// for up to window. A refused connection means no daemon is running, which
// is fine. Any other failure is an error: the running daemon still holds
// the old token cache (a revoked token would keep working until restart).
func ReloadTokensAt(addr, tok string, window time.Duration) error {
	deadline := time.Now().Add(window)
	for {
		_, err := bootstrap.AdminCall(addr, tok, http.MethodPost, "/v1/admin/reload-tokens", 3*time.Second)
		if err == nil {
			return nil
		}
		var op *net.OpError
		if errors.As(err, &op) && op.Op == "dial" {
			return nil // connection refused: daemon not running
		}
		var he *bootstrap.AdminHTTPError
		if errors.As(err, &he) && he.Status == http.StatusServiceUnavailable && time.Now().Before(deadline) {
			time.Sleep(200 * time.Millisecond)
			continue
		}
		return fmt.Errorf("the running daemon did not reload its token cache (%v); it still uses the old tokens until reloaded or restarted (run `aetherd stop`)", err)
	}
}

func cmdToken(args []string, stdout io.Writer) error {
	if len(args) == 0 {
		return errors.New("token: want create|list|revoke")
	}
	ctx := context.Background()
	switch args[0] {
	case "create":
		fs := flag.NewFlagSet("token create", flag.ContinueOnError)
		site := fs.String("site", "", "zerochan or pixiv")
		label := fs.String("label", "", "free-form label, e.g. chrome")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if _, ok := sites.Default().Get(*site); !ok {
			return fmt.Errorf("token create: --site must be one of %v", sites.Default().Names())
		}
		st, err := openStore(ctx)
		if err != nil {
			return err
		}
		defer st.Close()
		raw := app.NewToken()
		id, err := st.CreateToken(ctx, *site, *label, app.HashToken(raw))
		if err != nil {
			return err
		}
		fmt.Fprintf(stdout, "token %d for %s (shown once; paste into the %s userscript's pairing card):\n%s\n", id, *site, *site, raw)
		if err := reloadTokens(); err != nil {
			return err
		}
	case "list":
		st, err := openStore(ctx)
		if err != nil {
			return err
		}
		defer st.Close()
		list, err := st.Tokens(ctx, false)
		if err != nil {
			return err
		}
		for _, t := range list {
			state := "active"
			if t.RevokedAt != nil {
				state = "revoked"
			}
			fmt.Fprintf(stdout, "%4d  %-9s %-8s %s  %s\n", t.ID, t.Site, state, time.UnixMilli(t.CreatedAt).Format(time.DateTime), t.Label)
		}
	case "revoke":
		if len(args) != 2 {
			return errors.New("token revoke <id>")
		}
		id, err := strconv.ParseInt(args[1], 10, 64)
		if err != nil {
			return err
		}
		st, err := openStore(ctx)
		if err != nil {
			return err
		}
		defer st.Close()
		if err := st.RevokeToken(ctx, id); err != nil {
			return err
		}
		fmt.Fprintf(stdout, "token %d revoked in the database\n", id)
		if err := reloadTokens(); err != nil {
			return err
		}
	default:
		return fmt.Errorf("token: unknown subcommand %q", args[0])
	}
	return nil
}

func cmdInstall(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("install", flag.ContinueOnError)
	archive := fs.String("archive", "", "absolute archive root directory")
	port := fs.Int("port", 0, "loopback port (default 17841)")
	idle := fs.String("idle", "", `idle timeout ("15m"; "0" = never)`)
	verbose := fs.String("verbose-log", "", `verbose log: "on" or "off" (error log is always on)`)
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *verbose != "" && *verbose != "on" && *verbose != "off" {
		return fmt.Errorf("install: --verbose-log must be on or off")
	}
	dataDir, err := config.DataDir()
	if err != nil {
		return err
	}
	cfg, err := config.Load(dataDir)
	if err != nil {
		return err
	}
	prevPort := cfg.Port
	if *archive != "" {
		abs, err := filepath.Abs(*archive)
		if err != nil {
			return err
		}
		cfg.ArchiveRoot = abs
	}
	if *port != 0 {
		cfg.Port = *port
	}
	if *idle != "" {
		cfg.IdleTimeout = *idle
	}
	if *verbose != "" {
		cfg.VerboseLog = *verbose == "on"
	}
	if err := config.Save(dataDir, cfg); err != nil {
		return err
	}
	adminTok, err := bootstrap.EnsureAdminToken(dataDir)
	if err != nil {
		return err
	}
	fmt.Fprintf(stdout, "config: %s\n", config.ConfigPath(dataDir))
	prevAddr := "127.0.0.1:" + strconv.Itoa(prevPort)
	if st, err := bootstrap.AdminCall(prevAddr, adminTok, http.MethodGet, "/v1/admin/status", 500*time.Millisecond); err == nil && st["state"] != "draining" {
		fmt.Fprintln(stdout, "note: aetherd is currently running; run `aetherd.exe stop` (or `aetherd stop`) so config changes take effect on next wake")
	}
	if cfg.ArchiveRoot == "" {
		fmt.Fprintln(stdout, "warning: archiveRoot is not set; re-run with --archive <dir>")
	}
	exe := filepath.Join(dataDir, "aetherdw.exe")
	if runtime.GOOS == "windows" {
		if _, err := os.Stat(exe); err != nil {
			return fmt.Errorf("%s not found; build or copy aetherdw.exe into %s (or run `make daemon-deploy` from WSL) and re-run install to register aether://", exe, dataDir)
		}
	}
	if err := winreg.Install(exe); err != nil {
		if errors.Is(err, winreg.ErrUnsupported) {
			fmt.Fprintln(stdout, "aether:// registration skipped:", err)
			return nil
		}
		return err
	}
	fmt.Fprintf(stdout, "registered aether:// -> %s\n", winreg.Command(exe))
	return nil
}

func cmdUninstall(stdout io.Writer) error {
	if err := winreg.Uninstall(); err != nil {
		if errors.Is(err, winreg.ErrUnsupported) {
			fmt.Fprintln(stdout, err)
			return nil
		}
		return err
	}
	fmt.Fprintln(stdout, "aether:// registration removed (data directory kept)")
	return nil
}
