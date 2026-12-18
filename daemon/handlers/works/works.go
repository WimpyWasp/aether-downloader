// Package works serves POST /v1/works/lookup: which works of the caller's
// site are already archived. Passive: it never keeps the daemon awake.
package works

import (
	"net/http"

	"github.com/WimpyWasp/aether-downloader/daemon/handlers/common"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/httpx"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

// MaxLookupIDs caps ids per lookup request.
const MaxLookupIDs = 200

// Lookup reports saved/total media pages per work. The site comes only from
// the authenticated token.
func Lookup(r *httpx.Request) *httpx.Response {
	var req models.WorksLookupRequest
	if err := r.Decode(&req); err != nil {
		return common.BadJSON(err)
	}
	// Count before deduplicating: a request is bounded by what was sent.
	if len(req.IDs) == 0 || len(req.IDs) > MaxLookupIDs {
		return httpx.Error(http.StatusUnprocessableEntity, "ids_count", "max", MaxLookupIDs)
	}
	p := common.Policy(r)
	seen := make(map[string]bool, len(req.IDs))
	ids := make([]string, 0, len(req.IDs))
	for _, id := range req.IDs {
		if !p.ValidWorkID(id) {
			return httpx.Error(http.StatusUnprocessableEntity, "invalid_work_id")
		}
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	works, err := r.Deps.Store.LookupWorks(r.Context(), p.Name, ids)
	if err != nil {
		return common.Internal(r, err)
	}
	return httpx.JSON(http.StatusOK, models.WorksLookupResponse{Works: works})
}
