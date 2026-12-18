// Package routes maps /v1 endpoints to handler functions. Every route
// inherits the global HostCheck + NoCORS layers (see Handler) and declares
// its auth scope, idle-gate mode and JSON body policy here.
package routes

import (
	"net/http"

	"github.com/WimpyWasp/aether-downloader/daemon/handlers/admin"
	"github.com/WimpyWasp/aether-downloader/daemon/handlers/capabilities"
	"github.com/WimpyWasp/aether-downloader/daemon/handlers/jobs"
	"github.com/WimpyWasp/aether-downloader/daemon/handlers/ping"
	"github.com/WimpyWasp/aether-downloader/daemon/handlers/plan"
	"github.com/WimpyWasp/aether-downloader/daemon/handlers/templates"
	"github.com/WimpyWasp/aether-downloader/daemon/handlers/works"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/httpx"
	"github.com/WimpyWasp/aether-downloader/daemon/middleware"
)

// API registers all /v1 routes.
func API(r *httpx.Router) {
	r.Handle("GET /v1/ping", ping.Show, middleware.AuthToken(middleware.AnyToken), middleware.IdleGate(middleware.GatePing))

	site := r.Group(middleware.AuthToken(middleware.SiteOnly))
	active := site.Group(middleware.IdleGate(middleware.GateActive), middleware.JSONOnly)
	passive := site.Group(middleware.IdleGate(middleware.GatePassive))
	passiveJSON := site.Group(middleware.IdleGate(middleware.GatePassive), middleware.JSONOnly)

	active.Handle("GET /v1/capabilities", capabilities.Show)
	active.Handle("POST /v1/plan", plan.Store)
	passive.Handle("GET /v1/jobs", jobs.Index)
	passiveJSON.Handle("POST /v1/works/lookup", works.Lookup)
	active.Handle("GET /v1/jobs/{id}", jobs.Show)
	active.Handle("PUT /v1/jobs/{id}", jobs.Upsert)
	active.Handle("PUT /v1/jobs/{id}/chunks/{seq}", jobs.PutChunk)
	active.Handle("POST /v1/jobs/{id}/actions", jobs.Action)
	active.Handle("GET /v1/settings/templates", templates.Show)
	active.Handle("PUT /v1/settings/templates", templates.Update)

	adm := r.Group(middleware.AuthToken(middleware.AdminOnly), middleware.JSONOnly)
	adm.Handle("GET /v1/admin/status", admin.Status)
	adm.Handle("POST /v1/admin/stop", admin.Stop)
	adm.Handle("POST /v1/admin/reload-tokens", admin.ReloadTokens)
}

// Handler builds the full HTTP handler: global Host and CORS enforcement
// wrapping the router, so unknown paths get the same treatment, all inside
// the aggregated log of unauthenticated refusals.
func Handler(deps *app.Deps) http.Handler {
	r := httpx.NewRouter(deps)
	API(r)
	if deps.Refusals == nil {
		deps.Refusals = app.NewRefusalLog(deps.Logger)
	}
	return middleware.Refusals(deps, middleware.HostCheck(deps, middleware.NoCORS(r)))
}
