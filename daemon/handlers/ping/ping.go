// Package ping serves GET /v1/ping: an authenticated, in-memory readiness
// probe that never touches SQLite and answers before cold start completes.
package ping

import (
	"net/http"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/httpx"
)

// Show reports liveness, readiness and the process incarnation.
func Show(r *httpx.Request) *httpx.Response {
	return httpx.JSON(http.StatusOK, map[string]any{
		"ok":          true,
		"ready":       r.Deps.Life.Ready(),
		"incarnation": r.Deps.Incarnation,
		"api":         app.APIVersion,
		"version":     r.Deps.Version,
		"site":        r.Auth.Site,
		"rev":         r.Deps.Rev.Current(),
	})
}
