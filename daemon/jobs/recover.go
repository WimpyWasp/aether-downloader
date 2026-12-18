package jobs

import (
	"context"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fsx"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

// Report summarises startup recovery.
type Report struct {
	Requeued, Adopted, Published, Unknown, Swept int
}

// Recover reconciles the database with the archive after a crash:
//   - running rows: the process died mid-download; their recorded temp is
//     removed and the output requeued.
//   - prepared media rows: adopt a final file whose digest matches, finish a
//     pending publish from a verified temp, requeue when neither exists, or
//     mark unknown when the final holds different bytes.
//   - prepared sidecars are simply regenerated.
//   - any other row still naming a temp has it removed. Only temp paths
//     recorded in the database are ever deleted (no directory globbing).
func Recover(ctx context.Context, deps *app.Deps) (Report, error) {
	var rep Report
	st, root := deps.Store, deps.Root
	if root == nil {
		return rep, nil
	}
	rows, err := st.OutputsInStates(ctx, models.StateRunning, models.StatePrepared)
	if err != nil {
		return rep, err
	}
	for _, o := range rows {
		if o.State == models.StateRunning || o.Role != models.RoleMedia {
			if o.TempPath != "" {
				_ = fsx.RemoveTemp(root, o.TempPath)
			}
			if err := st.Requeue(ctx, o.ID); err != nil {
				return rep, err
			}
			rep.Requeued++
			continue
		}
		out, err := fsx.Reconcile(root, o.TempPath, o.RelPath, fsx.Digest{Length: o.Length, SHA256: o.SHA256})
		if err != nil {
			deps.Logger.Warn("reconcile", "output", o.ID, "outcome", out.String(), "err", err)
		}
		switch out {
		case fsx.Adopted, fsx.Published:
			if err := st.MarkSaved(ctx, o, o.Length, o.SHA256); err != nil {
				return rep, err
			}
			if out == fsx.Adopted {
				rep.Adopted++
			} else {
				rep.Published++
			}
		case fsx.Requeue:
			if err := st.Requeue(ctx, o.ID); err != nil {
				return rep, err
			}
			rep.Requeued++
		case fsx.Unknown:
			_ = fsx.RemoveTemp(root, o.TempPath)
			if err := st.MarkState(ctx, o.ID, models.StateUnknown, "final exists with different content after crash", 0, 0); err != nil {
				return rep, err
			}
			deps.Logger.Warn("output unknown", "job", o.JobID, "site", o.Site, "workId", o.WorkID, "page", o.Page, "role", o.Role,
				"reason", "final exists with different content after crash")
			rep.Unknown++
		}
	}
	stale, err := st.OutputsInStates(ctx, models.StateQueued, models.StateRetryWait, models.StateFailed,
		models.StateCanceled, models.StateNeedsBrowser, models.StateUnknown, models.StateSaved, models.StateSkipped)
	if err != nil {
		return rep, err
	}
	for _, o := range stale {
		if o.TempPath == "" {
			continue
		}
		_ = fsx.RemoveTemp(root, o.TempPath)
		if err := st.ClearTemp(ctx, o.ID); err != nil {
			return rep, err
		}
		rep.Swept++
	}
	return rep, nil
}
