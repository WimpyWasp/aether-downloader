// Package templates serves the site-scoped folder template settings.
// Templates are relative only; archiveRoot is never readable or settable.
package templates

import (
	"net/http"

	"github.com/WimpyWasp/aether-downloader/daemon/handlers/common"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/httpx"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

// UpdateRequest is the PUT body.
type UpdateRequest struct {
	Site   string `json:"site,omitempty"`
	Folder string `json:"folder"`
	Reset  bool   `json:"reset,omitempty"`
}

// Show serves GET /v1/settings/templates.
func Show(r *httpx.Request) *httpx.Response {
	p := common.Policy(r)
	if s := r.URL.Query().Get("site"); s != "" && s != p.Name {
		return httpx.Error(http.StatusForbidden, "site_mismatch")
	}
	f, ok, err := r.Deps.Store.Template(r.Context(), p.Name)
	if err != nil {
		return common.Internal(r, err)
	}
	t := models.Template{Site: p.Name, Folder: f, IsDefault: !ok}
	if !ok {
		t.Folder = p.DefaultTemplate
	}
	return httpx.JSON(http.StatusOK, map[string]any{"template": t, "tokens": p.TemplateTokens, "default": p.DefaultTemplate})
}

// Update serves PUT /v1/settings/templates.
func Update(r *httpx.Request) *httpx.Response {
	var req UpdateRequest
	if err := r.Decode(&req); err != nil {
		return common.BadJSON(err)
	}
	p := common.Policy(r)
	if req.Site != "" && req.Site != p.Name {
		return httpx.Error(http.StatusForbidden, "site_mismatch")
	}
	if req.Reset {
		if err := r.Deps.Store.DeleteTemplate(r.Context(), p.Name); err != nil {
			return common.Internal(r, err)
		}
		return Show(r)
	}
	if err := p.ValidateTemplate(req.Folder); err != nil {
		return httpx.Error(http.StatusUnprocessableEntity, "invalid_template", "detail", err.Error())
	}
	if err := r.Deps.Store.PutTemplate(r.Context(), p.Name, req.Folder); err != nil {
		return common.Internal(r, err)
	}
	return Show(r)
}
