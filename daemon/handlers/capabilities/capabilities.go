// Package capabilities serves GET /v1/capabilities.
package capabilities

import (
	"net/http"
	"path/filepath"

	"github.com/WimpyWasp/aether-downloader/daemon/handlers/common"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/httpx"
)

// Show describes what this daemon can do for the caller's site. The archive
// is identified only by its base name; archiveRoot itself is never exposed.
func Show(r *httpx.Request) *httpx.Response {
	d := r.Deps
	p := common.Policy(r)
	label := ""
	if d.Config.ArchiveRoot != "" {
		label = filepath.Base(d.Config.ArchiveRoot)
	}
	return httpx.JSON(http.StatusOK, map[string]any{
		"api":          app.APIVersion,
		"version":      d.Version,
		"site":         p.Name,
		"archiveLabel": label,
		"writable":     d.Root != nil,
		"archiveError": d.SiteArchiveError(),
		"features":     []string{"plan", "jobs", "chunks", "actions", "templates", "sidecars"},
		"caps":         map[string]bool{"ffmpeg": false, "hardlink": d.Root != nil && d.ArchiveHardlinks, "push": false},
		"limits":       map[string]int{"chunkWorks": common.MaxWorksPerChunk, "bodyBytes": 256 << 10},
		"defaults":     map[string]string{"template": p.DefaultTemplate, "skipScope": p.DefaultSkipScope},
		"tokens":       p.TemplateTokens,
	})
}
