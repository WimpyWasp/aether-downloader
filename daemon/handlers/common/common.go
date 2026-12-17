// Package common holds helpers shared by handler packages: policy lookup,
// template resolution and store-error mapping.
package common

import (
	"errors"
	"net/http"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/httpx"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/render"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/sites"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/store"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

// MaxWorksPerChunk caps works per chunk or plan request.
const MaxWorksPerChunk = 25

// Policy returns the authenticated site's policy.
func Policy(r *httpx.Request) *sites.Policy {
	p, _ := r.Deps.Sites.Get(r.Auth.Site)
	return p
}

// ResolveOptions fills template and skip scope from (in order) the request,
// the stored site template, then policy defaults, and validates both.
func ResolveOptions(r *httpx.Request, p *sites.Policy, o models.JobOptions) (tpl, scope string, resp *httpx.Response) {
	tpl = o.Template
	if tpl == "" {
		stored, ok, err := r.Deps.Store.Template(r.Context(), p.Name)
		if err != nil {
			return "", "", Internal(r, err)
		}
		tpl = p.DefaultTemplate
		if ok {
			tpl = stored
		}
	}
	if err := p.ValidateTemplate(tpl); err != nil {
		return "", "", httpx.Error(http.StatusUnprocessableEntity, "invalid_template", "detail", err.Error())
	}
	scope = o.SkipScope
	if scope == "" {
		scope = p.DefaultSkipScope
	}
	if scope != models.SkipFolder && scope != models.SkipWork {
		return "", "", httpx.Error(http.StatusUnprocessableEntity, "invalid_skip_scope")
	}
	return tpl, scope, nil
}

// WorkError maps policy/render validation errors.
func WorkError(workID string, err error) *httpx.Response {
	switch {
	case errors.Is(err, sites.ErrURLNotAllowed):
		return httpx.Error(http.StatusForbidden, "url_not_allowed", "workId", workID, "detail", err.Error())
	case errors.Is(err, render.ErrTooLong), errors.Is(err, render.ErrInvalidPath):
		return httpx.Error(http.StatusUnprocessableEntity, "invalid_path", "workId", workID, "detail", err.Error())
	}
	return httpx.Error(http.StatusUnprocessableEntity, "invalid_work", "workId", workID, "detail", err.Error())
}

// StoreError maps store errors to responses.
func StoreError(r *httpx.Request, err error) *httpx.Response {
	var ce *store.CollectingExistsError
	var nce *store.NonContiguousError
	switch {
	case errors.As(err, &ce):
		return httpx.Error(http.StatusConflict, "collecting_job_exists", "jobId", ce.JobID)
	case errors.As(err, &nce):
		return httpx.Error(http.StatusConflict, "non_contiguous", "missing", nce.Missing, "extra", nce.Extra)
	case errors.Is(err, store.ErrNotFound):
		return httpx.Error(http.StatusNotFound, "not_found")
	case errors.Is(err, store.ErrDigestMismatch):
		return httpx.Error(http.StatusConflict, "digest_mismatch")
	case errors.Is(err, store.ErrSealed):
		return httpx.Error(http.StatusConflict, "sealed")
	case errors.Is(err, store.ErrCanceled):
		return httpx.Error(http.StatusConflict, "canceled")
	case errors.Is(err, store.ErrInvalidState):
		return httpx.Error(http.StatusConflict, "invalid_state", "detail", err.Error())
	case errors.Is(err, store.ErrConflict):
		return httpx.Error(http.StatusConflict, "conflict")
	case errors.Is(err, store.ErrBadRequest):
		return httpx.Error(http.StatusUnprocessableEntity, "bad_request", "detail", err.Error())
	}
	return Internal(r, err)
}

// Internal logs err and returns an opaque 500.
func Internal(r *httpx.Request, err error) *httpx.Response {
	r.Deps.Logger.Error("internal error", "path", r.URL.Path, "err", err)
	return httpx.Error(http.StatusInternalServerError, "internal")
}

// BadJSON is the response for undecodable bodies.
func BadJSON(err error) *httpx.Response {
	return httpx.Error(http.StatusBadRequest, "bad_json", "detail", err.Error())
}
