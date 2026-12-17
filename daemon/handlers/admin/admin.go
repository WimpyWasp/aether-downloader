// Package admin serves the local CLI control channel (/v1/admin/*),
// authenticated only by %LOCALAPPDATA%\Aether\admin.token. Site tokens are
// rejected by the route's AuthToken(AdminOnly) layer.
package admin

import (
	"net/http"
	"os"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/handlers/common"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/httpx"
)

var started = time.Now()

// Status reports process state; safe while starting or draining.
func Status(r *httpx.Request) *httpx.Response {
	d := r.Deps
	state := "starting"
	if d.Life.Ready() {
		state = "ready"
	}
	draining, reason := d.Life.Draining()
	if draining {
		state = "draining"
	}
	body := map[string]any{
		"state":       state,
		"ready":       d.Life.Ready(),
		"draining":    draining,
		"stopReason":  reason,
		"incarnation": d.Incarnation,
		"version":     d.Version,
		"pid":         os.Getpid(),
		"uptimeSec":   int(time.Since(started).Seconds()),
		"addr":        d.HostPort,
		"dataDir":     d.DataDir,
		"archiveRoot": d.Config.ArchiveRoot,
		"writable":    d.Ready() && d.Root != nil,
		"idleTimeout": d.Config.IdleTimeout,
		"rev":         d.Rev.Current(),
	}
	// Root/ArchiveCode/ArchiveErr/ArchiveFS/ArchiveHardlinks are written during
	// cold start and published by SetReady; read them only after observing readiness.
	if d.Ready() {
		body["archiveCode"] = d.ArchiveCode
		body["archiveErr"] = d.ArchiveErr
		body["archiveFS"] = d.ArchiveFS
		body["hardlinks"] = d.ArchiveHardlinks
		body["dupModeEffective"] = "copy" // hardlink dedup is not implemented yet
	}
	if d.Ready() && !draining {
		busy, err := d.Store.HasRunnableWork(r.Context())
		if err == nil {
			body["busy"] = busy
		}
	}
	return httpx.JSON(http.StatusOK, body)
}

// Stop begins a graceful drain.
func Stop(r *httpx.Request) *httpx.Response {
	r.Deps.Life.RequestStop("admin")
	return httpx.JSON(http.StatusAccepted, map[string]any{"stopping": true})
}

// ReloadTokens refreshes the in-memory site token cache from SQLite.
func ReloadTokens(r *httpx.Request) *httpx.Response {
	if !r.Deps.Ready() {
		return httpx.Status(http.StatusServiceUnavailable).With("Retry-After", "1")
	}
	list, err := r.Deps.Store.Tokens(r.Context(), true)
	if err != nil {
		return common.Internal(r, err)
	}
	r.Deps.Tokens.SetSiteTokens(list)
	return httpx.JSON(http.StatusOK, map[string]any{"tokens": len(list)})
}
