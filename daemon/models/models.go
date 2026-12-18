// Package models holds the plain data structs shared by the HTTP layer, the
// store and the workers. It has no behaviour and imports nothing internal.
package models

import "encoding/json"

// Output roles.
const (
	RoleMedia  = "media"  // CDN bytes (image or ugoira ZIP)
	RoleMeta   = "meta"   // daemon-rendered -meta.toml sidecar
	RoleFrames = "frames" // daemon-rendered _ugoira_frames.json sidecar
)

// Output states.
const (
	StateQueued       = "queued"
	StateRunning      = "running"
	StateRetryWait    = "retry_wait"
	StatePrepared     = "prepared"
	StateSaved        = "saved"
	StateSkipped      = "skipped"
	StateNeedsBrowser = "needs_browser"
	StateFailed       = "failed"
	StateUnknown      = "unknown"
	StateCanceled     = "canceled"
)

// Job kinds.
const (
	KindSingle     = "single"
	KindCollection = "collection"
)

// Skip scopes.
const (
	SkipFolder = "folder"
	SkipWork   = "work"
)

// Job statuses (derived).
const (
	JobCollecting = "collecting"
	JobRunning    = "running"
	JobPaused     = "paused"
	JobCanceled   = "canceled"
	JobDone       = "done"
)

// JobRequest is the body of PUT /v1/jobs/{clientUUID}.
type JobRequest struct {
	Site    string          `json:"site"`
	Kind    string          `json:"kind"`
	Source  json.RawMessage `json:"source,omitempty"`
	Options JobOptions      `json:"options"`
}

// JobOptions are frozen at job creation.
type JobOptions struct {
	Template  string `json:"template,omitempty"`
	SkipScope string `json:"skipScope,omitempty"`
}

// Job is the stored job row.
type Job struct {
	ID         string          `json:"id"`
	Site       string          `json:"site"`
	Kind       string          `json:"kind"`
	Source     json.RawMessage `json:"source,omitempty"`
	Template   string          `json:"template"`
	SkipScope  string          `json:"skipScope"`
	Sealed     bool            `json:"sealed"`
	NextSeq    int             `json:"nextSeq"` // one past the highest receipt; seal still checks for gaps
	FinalSeq   *int            `json:"finalSeq,omitempty"`
	SealReason string          `json:"sealReason,omitempty"`
	Paused     bool            `json:"paused"`
	Canceled   bool            `json:"canceled"`
	Status     string          `json:"status"`
	Works      int             `json:"discovered"`
	Counts     Counts          `json:"counts"`
	Repairs    []RepairNeed    `json:"needsBrowser,omitempty"`
	CreatedAt  int64           `json:"createdAt"`
	UpdatedAt  int64           `json:"updatedAt"`
	ActivityAt int64           `json:"-"`
	Rev        int64           `json:"rev"`
}

// Counts are the HUD counters for a job.
type Counts struct {
	Accepted     int `json:"accepted"`
	Queued       int `json:"queued"`
	Running      int `json:"running"`
	Saved        int `json:"saved"`
	Skipped      int `json:"skipped"`
	NeedsBrowser int `json:"needsBrowser"`
	Failed       int `json:"failed"`
	Unknown      int `json:"unknown"`
	Canceled     int `json:"canceled"`
}

// RepairNeed describes an output the browser must re-resolve.
type RepairNeed struct {
	OutputID int64  `json:"outputId"`
	WorkID   string `json:"workId"`
	Page     int    `json:"page"`
}

// WorkFacts is one resolved work submitted by a userscript. The client sends
// structured facts only; the daemon renders every filesystem path itself.
type WorkFacts struct {
	WorkID   string        `json:"workId"`
	Title    string        `json:"title,omitempty"`
	Outputs  []OutputFacts `json:"outputs"`
	Zerochan *ZerochanMeta `json:"zerochan,omitempty"`
	Pixiv    *PixivMeta    `json:"pixiv,omitempty"`
}

// OutputFacts is one CDN descriptor of a work.
type OutputFacts struct {
	Page int    `json:"page"`
	URL  string `json:"url"`
	// Inferred marks a Zerochan URL built from a thumbnail transform rather
	// than read from the page. A 404 on an inferred URL becomes needs_browser.
	Inferred bool `json:"inferred,omitempty"`
}

// ZerochanMeta carries Zerochan-specific facts.
type ZerochanMeta struct {
	Character string   `json:"character,omitempty"`
	Tag       string   `json:"tag,omitempty"`
	Tags      []string `json:"tags,omitempty"`
	Width     int      `json:"width,omitempty"`
	Height    int      `json:"height,omitempty"`
}

// PixivMeta carries Pixiv-specific facts used for templates and -meta.toml.
type PixivMeta struct {
	UserID         string        `json:"userId"`
	UserName       string        `json:"userName"`
	Type           string        `json:"type"` // illustration|manga|ugoira
	AIGenerated    bool          `json:"aiGenerated,omitempty"`
	Tags           []string      `json:"tags,omitempty"`
	TagsTranslated []string      `json:"tagsTranslated,omitempty"`
	Description    string        `json:"description,omitempty"`
	Width          int           `json:"width,omitempty"`
	Height         int           `json:"height,omitempty"`
	PageCount      int           `json:"pageCount,omitempty"`
	Bookmarks      int           `json:"bookmarks,omitempty"`
	Likes          int           `json:"likes,omitempty"`
	Views          int           `json:"views,omitempty"`
	CreateDate     string        `json:"createDate,omitempty"`
	UploadDate     string        `json:"uploadDate,omitempty"`
	Ugoira         *UgoiraFrames `json:"ugoira,omitempty"`
}

// UgoiraFrames is the frame timing table written to _ugoira_frames.json.
type UgoiraFrames struct {
	MimeType string        `json:"mime_type"`
	Frames   []UgoiraFrame `json:"frames"`
}

// UgoiraFrame is one frame entry.
type UgoiraFrame struct {
	File  string `json:"file"`
	Delay int    `json:"delay"`
}

// ChunkRequest is the body of PUT /v1/jobs/{id}/chunks/{seq}.
type ChunkRequest struct {
	Works  []WorkFacts     `json:"works"`
	Cursor json.RawMessage `json:"cursor,omitempty"`
}

// ChunkResponse is the (replayable) receipt for a chunk.
type ChunkResponse struct {
	JobID    string `json:"jobId"`
	Seq      int    `json:"seq"`
	Works    int    `json:"works"`
	Outputs  int    `json:"outputs"`
	Skipped  int    `json:"skipped"`
	Replayed bool   `json:"replayed"`
}

// ActionRequest is the body of POST /v1/jobs/{id}/actions.
type ActionRequest struct {
	OpID     string `json:"opId"`
	Action   string `json:"action"`
	FinalSeq *int   `json:"finalSeq,omitempty"`
	OutputID int64  `json:"outputId,omitempty"`
	URL      string `json:"url,omitempty"`
}

// Actions.
const (
	ActionSeal         = "seal"
	ActionPause        = "pause"
	ActionResume       = "resume"
	ActionCancel       = "cancel"
	ActionRetryMissing = "retry_missing"
	ActionRepair       = "repair"
)

// ActionResponse is the replayable result of an action.
type ActionResponse struct {
	JobID    string `json:"jobId"`
	Action   string `json:"action"`
	Affected int    `json:"affected"`
	Status   string `json:"status"`
	Replayed bool   `json:"replayed"`
}

// Output is one planned file of a job.
type Output struct {
	ID            int64  `json:"id"`
	JobID         string `json:"jobId"`
	Site          string `json:"site"`
	WorkID        string `json:"workId"`
	Role          string `json:"role"`
	Page          int    `json:"page"`
	URL           string `json:"url,omitempty"`
	Inferred      bool   `json:"inferred,omitempty"`
	Ext           string `json:"ext"`
	RelPath       string `json:"path"`
	TempPath      string `json:"-"`
	State         string `json:"state"`
	Attempts      int    `json:"attempts"`
	NextAttemptAt int64  `json:"-"`
	Length        int64  `json:"length,omitempty"`
	SHA256        string `json:"sha256,omitempty"`
	Error         string `json:"error,omitempty"`
}

// Placement records that bytes of an output exist at a relative path.
type Placement struct {
	ID       int64
	Site     string
	WorkID   string
	Role     string
	Page     int
	RelPath  string
	SHA256   string
	Length   int64
	OutputID int64
}

// PlanRequest is the body of POST /v1/plan.
type PlanRequest struct {
	Works   []WorkFacts `json:"works"`
	Options JobOptions  `json:"options"`
}

// PlanItem is one output in a dry-run plan.
type PlanItem struct {
	WorkID string `json:"workId"`
	Role   string `json:"role"`
	Page   int    `json:"page"`
	Path   string `json:"path"`
	Status string `json:"status"` // new|skip|elsewhere
}

// PlanResponse is the result of POST /v1/plan.
type PlanResponse struct {
	Template  string     `json:"template"`
	SkipScope string     `json:"skipScope"`
	Items     []PlanItem `json:"items"`
	New       int        `json:"new"`
	Skip      int        `json:"skip"`
	Elsewhere int        `json:"elsewhere"`
}

// Template is a site-scoped folder template.
type Template struct {
	Site      string `json:"site"`
	Folder    string `json:"folder"`
	IsDefault bool   `json:"isDefault"`
}

// Token is a stored site token (hash only).
type Token struct {
	ID        int64  `json:"id"`
	Site      string `json:"site"`
	Label     string `json:"label"`
	Hash      string `json:"-"`
	CreatedAt int64  `json:"createdAt"`
	RevokedAt *int64 `json:"revokedAt,omitempty"`
}

// WorksLookupRequest is the POST /v1/works/lookup body.
type WorksLookupRequest struct {
	IDs []string `json:"ids"`
}

// WorkStatus is the archive record of one work: distinct media pages saved
// out of the expected total. No paths, no timestamps.
type WorkStatus struct {
	Saved      int  `json:"saved"`
	Total      int  `json:"total"`
	Incomplete bool `json:"incomplete,omitempty"`
}

// WorksLookupResponse maps work id → status. Only works with at least one
// media placement appear; Works is always an object.
type WorksLookupResponse struct {
	Works map[string]WorkStatus `json:"works"`
}
