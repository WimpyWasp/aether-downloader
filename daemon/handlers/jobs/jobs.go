// Package jobs serves the job protocol: idempotent creation, atomic chunks,
// the closed action set and the aggregated revision poll.
package jobs

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/WimpyWasp/aether-downloader/daemon/handlers/common"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/httpx"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/sites"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/store"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

var uuidRe = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func digest(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// Index serves GET /v1/jobs?since=<rev>: jobs of the caller's site whose
// revision is newer than since. When nothing changed it answers from the
// in-memory counter without touching SQLite.
func Index(r *httpx.Request) *httpx.Response {
	var since int64
	if v := r.URL.Query().Get("since"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 0 {
			return httpx.Error(http.StatusBadRequest, "bad_since")
		}
		since = n
	}
	cur := r.Deps.Rev.Current()
	body := map[string]any{"rev": cur, "incarnation": r.Deps.Incarnation, "jobs": []any{}}
	if since >= cur {
		return httpx.JSON(http.StatusOK, body)
	}
	list, err := r.Deps.Store.ListJobs(r.Context(), r.Auth.Site, since, 100)
	if err != nil {
		return common.Internal(r, err)
	}
	if list == nil {
		list = []*models.Job{}
	}
	if len(list) == 100 { // more pending: let the client page by rev
		body["rev"] = list[len(list)-1].Rev
		body["more"] = true
	}
	body["jobs"] = list
	return httpx.JSON(http.StatusOK, body)
}

// Show serves GET /v1/jobs/{id}: one job with its outputs.
func Show(r *httpx.Request) *httpx.Response {
	j, err := r.Deps.Store.GetJob(r.Context(), r.PathValue("id"), r.Auth.Site)
	if err != nil {
		return common.StoreError(r, err)
	}
	// Reload recovery needs only the job and receipt sequence.
	if r.URL.Query().Get("summary") == "1" {
		return httpx.JSON(http.StatusOK, map[string]any{"job": j, "outputs": nil})
	}
	outs, err := r.Deps.Store.JobOutputs(r.Context(), j.ID)
	if err != nil {
		return common.Internal(r, err)
	}
	return httpx.JSON(http.StatusOK, map[string]any{"job": j, "outputs": outs})
}

// Upsert serves PUT /v1/jobs/{clientUUID}: idempotent job creation. 201 on
// create, 200 on an identical replay, 409 on a different body or a second
// live unsealed collection for the site (body carries the existing jobId).
func Upsert(r *httpx.Request) *httpx.Response {
	id := r.PathValue("id")
	if !uuidRe.MatchString(id) {
		return httpx.Error(http.StatusBadRequest, "bad_job_id", "detail", "lowercase RFC 4122 UUID required")
	}
	var req models.JobRequest
	if err := r.Decode(&req); err != nil {
		return common.BadJSON(err)
	}
	if req.Site != r.Auth.Site {
		return httpx.Error(http.StatusForbidden, "site_mismatch")
	}
	if req.Kind != models.KindSingle && req.Kind != models.KindCollection {
		return httpx.Error(http.StatusUnprocessableEntity, "bad_kind")
	}
	if len(req.Source) > 4096 || (len(req.Source) > 0 && !json.Valid(req.Source)) {
		return httpx.Error(http.StatusUnprocessableEntity, "bad_source")
	}
	if r.Deps.Root == nil {
		return httpx.Error(http.StatusConflict, "archive_unavailable", "detail", r.Deps.SiteArchiveError())
	}
	p := common.Policy(r)
	tpl, scope, resp := common.ResolveOptions(r, p, req.Options)
	if resp != nil {
		return resp
	}
	canon, _ := json.Marshal([]any{req.Site, req.Kind, req.Source, req.Options.Template, req.Options.SkipScope})
	j, created, err := r.Deps.Store.CreateJob(r.Context(), store.NewJob{
		ID: id, Site: req.Site, Kind: req.Kind, Source: req.Source,
		Template: tpl, SkipScope: scope, RequestDigest: digest(canon),
	})
	if err != nil {
		return common.StoreError(r, err)
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	return httpx.JSON(status, map[string]any{"job": j, "created": created})
}

// PutChunk serves PUT /v1/jobs/{id}/chunks/{seq}: at most 25 works committed
// atomically with their digest, receipt and cursor.
func PutChunk(r *httpx.Request) *httpx.Response {
	seq, err := strconv.Atoi(r.PathValue("seq"))
	if err != nil || seq < 0 || seq > store.MaxChunkSeq {
		return httpx.Error(http.StatusBadRequest, "bad_seq")
	}
	jobID := r.PathValue("id")
	var req models.ChunkRequest
	if err := r.Decode(&req); err != nil {
		return common.BadJSON(err)
	}
	if len(req.Works) == 0 || len(req.Works) > common.MaxWorksPerChunk {
		return httpx.Error(http.StatusUnprocessableEntity, "works_count", "max", common.MaxWorksPerChunk)
	}
	if len(req.Cursor) > 4096 {
		return httpx.Error(http.StatusUnprocessableEntity, "cursor_too_large")
	}
	p := common.Policy(r)
	tpl, err := r.Deps.Store.JobTemplate(r.Context(), jobID, p.Name)
	if err != nil {
		return common.StoreError(r, err)
	}
	c := store.Chunk{JobID: jobID, Site: p.Name, Seq: seq, Digest: digest(r.Body), Cursor: req.Cursor}
	for i := range req.Works {
		w := &req.Works[i]
		outs, err := p.PlanWork(tpl, w, r.Deps.Config.MaxPathLen)
		if err != nil {
			return common.WorkError(w.WorkID, err)
		}
		facts, _ := json.Marshal(w)
		c.Works = append(c.Works, store.WorkRow{WorkID: w.WorkID, Facts: facts})
		c.Outputs = append(c.Outputs, outs...)
	}
	res, err := r.Deps.Store.AppendChunk(r.Context(), c)
	if err != nil {
		return common.StoreError(r, err)
	}
	r.Deps.Queue.Notify()
	return httpx.JSON(http.StatusOK, res)
}

// Action serves POST /v1/jobs/{id}/actions: seal (contiguous chunks up to
// finalSeq), pause, resume, cancel, retry_missing and repair ({outputId,
// url}; allowed after seal for needs_browser outputs). opId makes every
// action idempotent.
func Action(r *httpx.Request) *httpx.Response {
	jobID := r.PathValue("id")
	var req models.ActionRequest
	if err := r.Decode(&req); err != nil {
		return common.BadJSON(err)
	}
	if req.OpID == "" || len(req.OpID) > 64 {
		return httpx.Error(http.StatusUnprocessableEntity, "bad_op_id")
	}
	// Reject out-of-range seals before any SQLite write transaction opens.
	if req.Action == models.ActionSeal && (req.FinalSeq == nil || *req.FinalSeq < -1 || *req.FinalSeq > store.MaxChunkSeq) {
		return httpx.Error(http.StatusUnprocessableEntity, "bad_final_seq", "max", store.MaxChunkSeq)
	}
	var repair *store.RepairUpdate
	if req.Action == models.ActionRepair {
		rep, resp := planRepair(r, jobID, req)
		if resp != nil {
			return resp
		}
		repair = rep
	}
	res, err := r.Deps.Store.ApplyAction(r.Context(), jobID, r.Auth.Site, digest(r.Body), req, repair)
	if err != nil {
		return common.StoreError(r, err)
	}
	if len(res.CancelOutputs) > 0 {
		r.Deps.Queue.Cancel(res.CancelOutputs)
	}
	r.Deps.Queue.Notify()
	return httpx.JSON(http.StatusOK, res.Response)
}

// planRepair validates the browser-resolved URL against the output's work
// and page and re-renders its path (the extension may change).
func planRepair(r *httpx.Request, jobID string, req models.ActionRequest) (*store.RepairUpdate, *httpx.Response) {
	if req.OutputID == 0 || req.URL == "" {
		return nil, httpx.Error(http.StatusUnprocessableEntity, "bad_request", "detail", "repair requires outputId and url")
	}
	ctx := r.Context()
	o, err := r.Deps.Store.GetOutput(ctx, req.OutputID)
	if err != nil || o.JobID != jobID || o.Site != r.Auth.Site || o.Role != models.RoleMedia {
		return nil, httpx.Error(http.StatusNotFound, "not_found")
	}
	p := common.Policy(r)
	ext, err := p.ValidateURL(req.URL, o.WorkID, o.Page)
	if err != nil {
		return nil, common.WorkError(o.WorkID, err)
	}
	w, err := r.Deps.Store.WorkFacts(ctx, jobID, o.WorkID)
	if err != nil {
		return nil, common.StoreError(r, err)
	}
	// A replacement URL must preserve the original work type (ugoira vs still).
	if (ext == "zip") != (o.Ext == "zip") {
		return nil, httpx.Error(http.StatusUnprocessableEntity, "invalid_work")
	}
	// Keep the repaired file in the work's existing folder (shared with its
	// sidecars); only the file name may change with the extension.
	folder := ""
	if i := strings.LastIndexByte(o.RelPath, '/'); i >= 0 {
		folder = o.RelPath[:i]
	}
	rel, err := sites.JoinInFolder(folder, p.MediaFilename(w, o.Page, req.URL, ext), r.Deps.Config.MaxPathLen)
	if err != nil {
		return nil, common.WorkError(o.WorkID, err)
	}
	return &store.RepairUpdate{URL: req.URL, Ext: ext, RelPath: rel}, nil
}
