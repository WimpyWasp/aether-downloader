package jobs

import (
	"context"
	"errors"
	"fmt"
	"net"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fetch"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fsx"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/sidecar"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/sites"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

// DownloadOutput produces one output: it pulls (or copies) media bytes or
// renders a sidecar into a daemon-owned temp, commits "prepared", publishes
// without clobbering, then commits "saved" plus its placement.
type DownloadOutput struct {
	Deps   *app.Deps
	Output *models.Output
	Policy *sites.Policy
	Opts   Options

	// Cooldown is set when the CDN asked us to back off (429).
	Cooldown time.Duration
	// cdnStatus is the CDN's HTTP status of the last failed pull (0 = none).
	cdnStatus int
}

// mark moves the output to state and logs the transition: failed,
// needs_browser and unknown as WARN (error log), a scheduled retry or a
// cancel as INFO (verbose log only).
func (j *DownloadOutput) mark(ctx context.Context, state, reason string, next int64, delta int) error {
	o := j.Output
	err := j.Deps.Store.MarkState(ctx, o.ID, state, reason, next, delta)
	log := j.Deps.Logger
	if log == nil {
		return err
	}
	attrs := []any{"job", o.JobID, "site", o.Site, "workId", o.WorkID, "page", o.Page, "role", o.Role, "state", state, "attempts", o.Attempts + delta}
	if reason != "" {
		attrs = append(attrs, "reason", reason)
	}
	if j.cdnStatus != 0 {
		attrs = append(attrs, "cdnStatus", j.cdnStatus)
	}
	switch state {
	case models.StateFailed, models.StateNeedsBrowser, models.StateUnknown:
		log.Warn("output "+state, attrs...)
	case models.StateRetryWait:
		log.Info("output retry scheduled", append(attrs, "in", time.Until(time.UnixMilli(next)).Round(time.Millisecond).String())...)
	default:
		log.Info("output "+state, attrs...)
	}
	return err
}

// saved commits the output and its placement and logs the success (INFO:
// verbose log only).
func (j *DownloadOutput) saved(ctx context.Context, d fsx.Digest) error {
	o := j.Output
	if err := j.Deps.Store.MarkSaved(ctx, o, d.Length, d.SHA256); err != nil {
		return err
	}
	if j.Deps.Logger != nil {
		j.Deps.Logger.Info("output saved", "job", o.JobID, "site", o.Site, "workId", o.WorkID, "page", o.Page, "role", o.Role, "bytes", d.Length)
	}
	return nil
}

// Handle runs the job. State transitions are always written (with a
// non-cancelable context) before it returns.
func (j *DownloadOutput) Handle(ctx context.Context) error {
	db := context.WithoutCancel(ctx)
	o := j.Output
	st := j.Deps.Store
	root := j.Deps.Root
	if root == nil {
		return j.mark(db, models.StateFailed, "archive_unavailable", 0, 0)
	}
	w, err := st.WorkFacts(db, o.JobID, o.WorkID)
	if err != nil {
		_ = fsx.RemoveTemp(root, o.TempPath)
		return j.mark(db, models.StateFailed, "work facts missing: "+err.Error(), 0, 0)
	}
	if o.Role != models.RoleMedia {
		return j.sidecar(db, w)
	}

	d, err := j.copyExisting(db)
	if err != nil {
		d, err = j.fetch(ctx)
	}
	if err != nil {
		_ = fsx.RemoveTemp(root, o.TempPath)
		return j.fail(db, err)
	}
	if err := st.MarkPrepared(db, o.ID, d.Length, d.SHA256); err != nil {
		return err
	}
	switch err := fsx.PublishNew(root, o.TempPath, o.RelPath); {
	case err == nil:
	case errors.Is(err, fsx.ErrExists):
		cur, herr := fsx.HashFile(root, o.RelPath)
		_ = fsx.RemoveTemp(root, o.TempPath)
		if herr != nil || cur != d {
			return j.mark(db, models.StateFailed, "exists_conflict: destination exists with different content", 0, 0)
		}
		// identical bytes already there: adopt
	default:
		_ = fsx.RemoveTemp(root, o.TempPath)
		return j.mark(db, models.StateFailed, "publish: "+err.Error(), 0, 0)
	}
	return j.saved(db, d)
}

// copyExisting implements dupMode=copy: when the same logical output is
// already archived elsewhere with a known digest, copy it locally instead
// of pulling the CDN again. Any mismatch falls back to fetching.
func (j *DownloadOutput) copyExisting(ctx context.Context) (fsx.Digest, error) {
	o := j.Output
	p, err := j.Deps.Store.PlacementFor(ctx, o.Site, o.WorkID, o.Role, o.Page)
	if err != nil {
		return fsx.Digest{}, err
	}
	if p.RelPath == o.RelPath {
		return fsx.Digest{}, errors.New("same placement")
	}
	d, err := fsx.CopyFrom(j.Deps.Root, p.RelPath, o.TempPath)
	if err != nil {
		return fsx.Digest{}, err
	}
	if d.SHA256 != p.SHA256 || d.Length != p.Length {
		_ = fsx.RemoveTemp(j.Deps.Root, o.TempPath)
		return fsx.Digest{}, errors.New("source changed")
	}
	return d, nil
}

func (j *DownloadOutput) fetch(ctx context.Context) (fsx.Digest, error) {
	o := j.Output
	w, err := fsx.CreateTemp(j.Deps.Root, o.TempPath)
	if err != nil {
		return fsx.Digest{}, err
	}
	_, err = j.Deps.Fetch.Fetch(ctx, fetch.Request{URL: o.URL, Referer: j.Policy.Referer, Ext: o.Ext, MaxBytes: j.Policy.MaxBytes}, w)
	if err != nil {
		w.Abort()
		if cause := context.Cause(ctx); cause != nil {
			return fsx.Digest{}, cause
		}
		return fsx.Digest{}, err
	}
	return w.Commit()
}

// fail classifies a pull error into canceled / requeued / needs_browser /
// retry_wait / failed.
func (j *DownloadOutput) fail(ctx context.Context, err error) error {
	o := j.Output
	st := j.Deps.Store
	var he *fetch.HTTPError
	if errors.As(err, &he) {
		j.cdnStatus = he.Status
	}
	switch {
	case errors.Is(err, errUserCanceled):
		return j.mark(ctx, models.StateCanceled, "", 0, 0)
	case errors.Is(err, errShutdown):
		return st.Requeue(ctx, o.ID)
	case errors.As(err, &he) && he.Status == 404 && o.Inferred:
		return j.mark(ctx, models.StateNeedsBrowser, "404 on inferred URL; browser must resolve the original", 0, 0)
	case errors.As(err, &he) && he.Status == 429:
		delay := he.RetryAfter
		if delay <= 0 {
			delay = j.backoff()
		}
		j.Cooldown = delay
		return j.retry(ctx, delay, err)
	case errors.As(err, &he) && (he.Status >= 500 || he.Status == 408):
		return j.retry(ctx, j.backoff(), err)
	case errors.As(err, &he):
		return j.mark(ctx, models.StateFailed, err.Error(), 0, 0)
	case errors.Is(err, fetch.ErrLengthMismatch), errors.Is(err, fetch.ErrStalled), isNetErr(err):
		return j.retry(ctx, j.backoff(), err)
	}
	return j.mark(ctx, models.StateFailed, err.Error(), 0, 0)
}

func isNetErr(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) || errors.Is(err, context.DeadlineExceeded)
}

func (j *DownloadOutput) backoff() time.Duration {
	i := j.Output.Attempts
	if i >= len(j.Opts.Backoff) {
		i = len(j.Opts.Backoff) - 1
	}
	return j.Opts.Jitter(j.Opts.Backoff[i])
}

func (j *DownloadOutput) retry(ctx context.Context, delay time.Duration, cause error) error {
	o := j.Output
	if o.Attempts >= j.Opts.MaxRetries {
		return j.mark(ctx, models.StateFailed, fmt.Sprintf("gave up after %d retries: %v", o.Attempts, cause), 0, 0)
	}
	next := time.Now().Add(delay).UnixMilli()
	return j.mark(ctx, models.StateRetryWait, cause.Error(), next, 1)
}

// sidecar renders and publishes a daemon-owned metadata file. An existing
// file is replaced only if its digest matches the placement the daemon
// recorded; a user-edited sidecar is left alone and the output fails.
func (j *DownloadOutput) sidecar(ctx context.Context, w *models.WorkFacts) error {
	o := j.Output
	st := j.Deps.Store
	root := j.Deps.Root
	data, err := sidecar.Render(o.Role, w)
	if err != nil {
		_ = fsx.RemoveTemp(root, o.TempPath)
		return j.mark(ctx, models.StateFailed, err.Error(), 0, 0)
	}
	d, err := fsx.WriteTemp(root, o.TempPath, data)
	if err != nil {
		return j.mark(ctx, models.StateFailed, err.Error(), 0, 0)
	}
	if err := st.MarkPrepared(ctx, o.ID, d.Length, d.SHA256); err != nil {
		return err
	}
	prior := ""
	if p, err := st.PlacementAt(ctx, o.RelPath); err == nil {
		prior = p.SHA256
	}
	if err := fsx.ReplaceOwned(root, o.TempPath, o.RelPath, prior, d.SHA256); err != nil {
		_ = fsx.RemoveTemp(root, o.TempPath)
		code := err.Error()
		if errors.Is(err, fsx.ErrExternalEdit) {
			code = "sidecar_modified_externally"
		}
		return j.mark(ctx, models.StateFailed, code, 0, 0)
	}
	return j.saved(ctx, d)
}
