// Package app holds the explicit dependency container passed to every
// handler and worker (no globals), plus the process lifecycle, revision
// counter and token cache.
package app

import (
	"crypto/rand"
	"fmt"
	"log/slog"
	"os"
	"sync/atomic"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/config"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fetch"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/sites"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/store"
)

// APIVersion is the major HTTP API version.
const APIVersion = 1

// Queue is the scheduler as seen by handlers.
type Queue interface {
	Active() int
	Notify()
	Cancel(outputIDs []int64)
}

// Deps is the dependency container. Fields in the second block are set once
// during cold start and published by Life.SetReady (an atomic store), so
// handlers behind the readiness gate may read them without locks.
type Deps struct {
	Version     string
	DataDir     string
	Config      *config.Config
	HostPort    string // literal "127.0.0.1:<port>" accepted in Host
	Incarnation string
	Sites       *sites.Registry
	Tokens      *Tokens
	Life        *Lifecycle
	Rev         *Rev
	Logger      *slog.Logger
	Fetch       *fetch.Client
	// Refusals aggregates unauthenticated refusals (routes.Handler creates
	// it when nil; bootstrap flushes it on shutdown).
	Refusals *RefusalLog

	Store       *store.Store
	Root        *os.Root // nil when archive is not configured/usable
	ArchiveCode string   // stable, site-safe reason Root is nil (Archive* constants)
	ArchiveErr  string   // full local diagnostic (may hold absolute paths): admin/logs only
	// ArchiveFS is the archive volume's filesystem ("NTFS", "exFAT", ...):
	// admin/logs only, never sent to site callers.
	ArchiveFS        string
	ArchiveHardlinks bool // archive volume supports hard links
	Queue            Queue
}

// Stable archive error codes. These are the only archive diagnostics site
// clients ever see; raw OS errors (which may contain absolute local paths)
// stay in the local log and /v1/admin/status.
const (
	ArchiveNotConfigured     = "archive_not_configured"
	ArchiveMissing           = "archive_missing"
	ArchiveUnsupportedVolume = "archive_unsupported_volume"
	ArchiveUnavailable       = "archive_unavailable"
)

// SiteArchiveError returns the sanitized archive error code for site callers
// ("" when the archive is writable or cold start has not finished).
func (d *Deps) SiteArchiveError() string {
	if !d.Ready() || d.Root != nil {
		return ""
	}
	if d.ArchiveCode == "" {
		return ArchiveUnavailable
	}
	return d.ArchiveCode
}

// Ready reports whether cold start finished.
func (d *Deps) Ready() bool { return d.Life.Ready() }

// Rev is the in-memory job revision counter (initialised from MAX(rev)).
type Rev struct{ v atomic.Int64 }

// Next allocates a revision.
func (r *Rev) Next() int64 { return r.v.Add(1) }

// Current returns the latest allocated revision.
func (r *Rev) Current() int64 { return r.v.Load() }

// Init raises the counter to at least v.
func (r *Rev) Init(v int64) {
	for {
		cur := r.v.Load()
		if v <= cur || r.v.CompareAndSwap(cur, v) {
			return
		}
	}
}

// NewUUID returns a random RFC 4122 v4 UUID.
func NewUUID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
