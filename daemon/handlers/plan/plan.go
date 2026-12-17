// Package plan serves POST /v1/plan: a dry run that renders paths and
// classifies each output as new, skip or elsewhere without writing anything.
package plan

import (
	"net/http"

	"github.com/WimpyWasp/aether-downloader/daemon/handlers/common"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/httpx"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

// Store computes a plan.
func Store(r *httpx.Request) *httpx.Response {
	var req models.PlanRequest
	if err := r.Decode(&req); err != nil {
		return common.BadJSON(err)
	}
	if len(req.Works) == 0 || len(req.Works) > common.MaxWorksPerChunk {
		return httpx.Error(http.StatusUnprocessableEntity, "works_count", "max", common.MaxWorksPerChunk)
	}
	p := common.Policy(r)
	tpl, scope, resp := common.ResolveOptions(r, p, req.Options)
	if resp != nil {
		return resp
	}
	var outs []models.Output
	for i := range req.Works {
		o, err := p.PlanWork(tpl, &req.Works[i], r.Deps.Config.MaxPathLen)
		if err != nil {
			return common.WorkError(req.Works[i].WorkID, err)
		}
		outs = append(outs, o...)
	}
	st, err := r.Deps.Store.Plan(r.Context(), p.Name, scope, outs)
	if err != nil {
		return common.Internal(r, err)
	}
	res := models.PlanResponse{Template: tpl, SkipScope: scope}
	for i, o := range outs {
		res.Items = append(res.Items, models.PlanItem{WorkID: o.WorkID, Role: o.Role, Page: o.Page, Path: o.RelPath, Status: st[i]})
		switch st[i] {
		case "new":
			res.New++
		case "skip":
			res.Skip++
		case "elsewhere":
			res.Elsewhere++
		}
	}
	return httpx.JSON(http.StatusOK, res)
}
