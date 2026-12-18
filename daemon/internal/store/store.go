// Package store owns every SQLite statement. The database runs in WAL mode
// with a single connection (SetMaxOpenConns(1)), so transactions are fully
// serialised. Revisions are allocated inside the transaction that commits
// them, which keeps the in-memory revision counter and committed rows in
// order for the GET /v1/jobs?since= short-poll.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	_ "modernc.org/sqlite" // pure-Go driver, CGO_ENABLED=0 friendly

	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

// CollectingStaleAfter is how long an unsealed job may go without a chunk or
// action before it stops blocking a new collection and stops keeping the
// daemon awake.
const CollectingStaleAfter = 10 * time.Minute

var (
	ErrNotFound       = errors.New("not found")
	ErrConflict       = errors.New("conflict")
	ErrDigestMismatch = errors.New("same sequence number with different payload")
	ErrSealed         = errors.New("job is sealed")
	ErrCanceled       = errors.New("job is canceled")
	ErrNonContiguous  = errors.New("chunks are not contiguous")
	ErrInvalidState   = errors.New("invalid state for action")
	ErrBadRequest     = errors.New("bad request")
)

// CollectingExistsError reports the live unsealed collection for a site.
type CollectingExistsError struct{ JobID string }

func (e *CollectingExistsError) Error() string {
	return "an unsealed collecting job already exists for this site: " + e.JobID
}

// NonContiguousError lists missing chunk sequence numbers.
type NonContiguousError struct {
	Missing []int
	Extra   []int
}

func (e *NonContiguousError) Error() string { return ErrNonContiguous.Error() }
func (e *NonContiguousError) Unwrap() error { return ErrNonContiguous }

// RevSource allocates monotonically increasing revisions.
type RevSource interface{ Next() int64 }

// Store wraps the database.
type Store struct {
	db  *sql.DB
	rev RevSource
	Now func() time.Time

	// OnJobDone, when set, receives one summary each time a job becomes
	// done: sealed or canceled with no output left queued, running,
	// prepared or waiting for a retry. It is called after the commit of the
	// change that finished the job. A repair or retry that reopens a job
	// leads to a later second summary. nil (verbose logging off) skips the
	// extra queries entirely. Set it before the store is shared.
	OnJobDone func(JobSummary)
}

// JobSummary describes a job that just became done.
type JobSummary struct {
	JobID      string
	Site       string
	Kind       string
	Canceled   bool
	SealReason string
	Works      int
	Outputs    int
	ByState    map[string]int // saved, skipped, failed, needs_browser, unknown, canceled
	Duration   time.Duration  // since job creation
}

// jobDone reports whether the job is sealed or canceled with nothing left
// to run. Missing jobs are not done.
func jobDone(ctx context.Context, tx *sql.Tx, jobID string) (bool, error) {
	var closed, open bool
	err := tx.QueryRowContext(ctx, `SELECT (sealed = 1 OR canceled = 1),
		EXISTS(SELECT 1 FROM outputs WHERE job_id = jobs.id AND state IN ('queued','running','retry_wait','prepared'))
		FROM jobs WHERE id = ?`, jobID).Scan(&closed, &open)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return closed && !open, err
}

func (s *Store) summarize(ctx context.Context, tx *sql.Tx, jobID string) (JobSummary, error) {
	sum := JobSummary{JobID: jobID, ByState: map[string]int{}}
	var created int64
	if err := tx.QueryRowContext(ctx, `SELECT site, kind, canceled, COALESCE(seal_reason,''), works, created_at FROM jobs WHERE id = ?`, jobID).
		Scan(&sum.Site, &sum.Kind, &sum.Canceled, &sum.SealReason, &sum.Works, &created); err != nil {
		return sum, err
	}
	rows, err := tx.QueryContext(ctx, `SELECT state, COUNT(*) FROM outputs WHERE job_id = ? GROUP BY state`, jobID)
	if err != nil {
		return sum, err
	}
	defer rows.Close()
	for rows.Next() {
		var st string
		var n int
		if err := rows.Scan(&st, &n); err != nil {
			return sum, err
		}
		sum.ByState[st] = n
		sum.Outputs += n
	}
	sum.Duration = time.Duration(s.now()-created) * time.Millisecond
	return sum, rows.Err()
}

// doneTracker collects jobs that become done inside one transaction.
type doneTracker struct {
	s      *Store
	before map[string]bool
	done   []JobSummary
}

// track records a job's done state before the transaction changes it.
// No-op (and no query) when OnJobDone is nil.
func (d *doneTracker) track(ctx context.Context, tx *sql.Tx, jobID string) error {
	if d.s.OnJobDone == nil {
		return nil
	}
	if d.before == nil {
		d.before = map[string]bool{}
	}
	if _, ok := d.before[jobID]; ok {
		return nil
	}
	v, err := jobDone(ctx, tx, jobID)
	d.before[jobID] = v
	return err
}

// settle compares each tracked job after the change.
func (d *doneTracker) settle(ctx context.Context, tx *sql.Tx) error {
	for id, was := range d.before {
		if was {
			continue
		}
		now, err := jobDone(ctx, tx, id)
		if err != nil {
			return err
		}
		if now {
			sum, err := d.s.summarize(ctx, tx, id)
			if err != nil {
				return err
			}
			d.done = append(d.done, sum)
		}
	}
	return nil
}

// emit runs after commit.
func (d *doneTracker) emit() {
	for _, sum := range d.done {
		d.s.OnJobDone(sum)
	}
}

// txDone runs fn in a transaction with done tracking for the jobs fn
// declares through track, and emits summaries after commit.
func (s *Store) txDone(ctx context.Context, fn func(tx *sql.Tx, d *doneTracker) error) error {
	d := &doneTracker{s: s}
	err := s.tx(ctx, func(tx *sql.Tx) error {
		if err := fn(tx, d); err != nil {
			return err
		}
		if s.OnJobDone == nil {
			return nil
		}
		return d.settle(ctx, tx)
	})
	if err == nil && s.OnJobDone != nil {
		d.emit()
	}
	return err
}

// OpenDB opens (creating) the SQLite database with WAL, a busy timeout,
// foreign keys and a single connection.
func OpenDB(path string) (*sql.DB, error) {
	dsn := "file:" + path + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)&_pragma=synchronous(NORMAL)&_txlock=immediate"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// New wraps an opened, migrated database.
func New(db *sql.DB, rev RevSource) *Store {
	return &Store{db: db, rev: rev, Now: time.Now}
}

// DB exposes the handle (migrations, tests).
func (s *Store) DB() *sql.DB { return s.db }

// Close closes the database.
func (s *Store) Close() error { return s.db.Close() }

func (s *Store) now() int64 { return s.Now().UnixMilli() }

func (s *Store) tx(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		tx.Rollback()
		return err
	}
	return tx.Commit()
}

// bump allocates a revision inside tx and stamps the job with it.
func (s *Store) bump(ctx context.Context, tx *sql.Tx, jobID string) (int64, error) {
	r := s.rev.Next()
	_, err := tx.ExecContext(ctx, `UPDATE jobs SET rev = ?, updated_at = ? WHERE id = ?`, r, s.now(), jobID)
	return r, err
}

// MaxRev returns the highest committed revision.
func (s *Store) MaxRev(ctx context.Context) (int64, error) {
	var r sql.NullInt64
	err := s.db.QueryRowContext(ctx, `SELECT MAX(rev) FROM jobs`).Scan(&r)
	return r.Int64, err
}

// ---------------------------------------------------------------- jobs

// NewJob is a validated job creation request.
type NewJob struct {
	ID            string
	Site          string
	Kind          string
	Source        json.RawMessage
	Template      string
	SkipScope     string
	RequestDigest string
}

// CreateJob idempotently creates a job. Re-sending the same request returns
// the existing job (created=false); a different request under the same ID is
// ErrConflict. A second live unsealed collection for the same site is a
// *CollectingExistsError; one idle for CollectingStaleAfter is auto-sealed
// (seal_reason "stale") so its accepted outputs still finish.
func (s *Store) CreateJob(ctx context.Context, n NewJob) (job *models.Job, created bool, err error) {
	err = s.txDone(ctx, func(tx *sql.Tx, d *doneTracker) error {
		var site, digest string
		e := tx.QueryRowContext(ctx, `SELECT site, request_digest FROM jobs WHERE id = ?`, n.ID).Scan(&site, &digest)
		if e == nil {
			if site != n.Site {
				return ErrNotFound
			}
			if digest != n.RequestDigest {
				return ErrConflict
			}
			return nil
		}
		if !errors.Is(e, sql.ErrNoRows) {
			return e
		}
		now := s.now()
		if n.Kind == models.KindCollection {
			var otherID string
			var activity int64
			e := tx.QueryRowContext(ctx, `SELECT id, activity_at FROM jobs
				WHERE site = ? AND kind = 'collection' AND sealed = 0 AND canceled = 0
				ORDER BY activity_at DESC LIMIT 1`, n.Site).Scan(&otherID, &activity)
			if e == nil {
				if now-activity < CollectingStaleAfter.Milliseconds() {
					return &CollectingExistsError{JobID: otherID}
				}
				if e := d.track(ctx, tx, otherID); e != nil {
					return e
				}
				if _, e := tx.ExecContext(ctx, `UPDATE jobs SET sealed = 1, seal_reason = 'stale',
					final_seq = (SELECT MAX(seq) FROM chunk_receipts WHERE job_id = ?) WHERE id = ?`, otherID, otherID); e != nil {
					return e
				}
				if _, e := s.bump(ctx, tx, otherID); e != nil {
					return e
				}
			} else if !errors.Is(e, sql.ErrNoRows) {
				return e
			}
		}
		src := string(n.Source)
		if src == "" {
			src = "{}"
		}
		r := s.rev.Next()
		_, e = tx.ExecContext(ctx, `INSERT INTO jobs(id, site, kind, source, template, skip_scope, request_digest,
			created_at, updated_at, activity_at, rev) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
			n.ID, n.Site, n.Kind, src, n.Template, n.SkipScope, n.RequestDigest, now, now, now, r)
		created = e == nil
		return e
	})
	if err != nil {
		return nil, false, err
	}
	job, err = s.GetJob(ctx, n.ID, n.Site)
	return job, created, err
}

const jobCols = `id, site, kind, source, template, skip_scope, sealed, final_seq, COALESCE(seal_reason,''),
	paused, canceled, works, created_at, updated_at, activity_at, rev,
	(SELECT COALESCE(MAX(seq), -1) + 1 FROM chunk_receipts WHERE job_id = jobs.id)`

func scanJob(row interface{ Scan(...any) error }) (*models.Job, error) {
	var j models.Job
	var src string
	var finalSeq sql.NullInt64
	err := row.Scan(&j.ID, &j.Site, &j.Kind, &src, &j.Template, &j.SkipScope, &j.Sealed, &finalSeq, &j.SealReason,
		&j.Paused, &j.Canceled, &j.Works, &j.CreatedAt, &j.UpdatedAt, &j.ActivityAt, &j.Rev, &j.NextSeq)
	if err != nil {
		return nil, err
	}
	j.Source = json.RawMessage(src)
	if finalSeq.Valid {
		v := int(finalSeq.Int64)
		j.FinalSeq = &v
	}
	return &j, nil
}

// GetJob returns a job (scoped to site) with counters and repair needs.
func (s *Store) GetJob(ctx context.Context, id, site string) (*models.Job, error) {
	j, err := scanJob(s.db.QueryRowContext(ctx, `SELECT `+jobCols+` FROM jobs WHERE id = ? AND site = ?`, id, site))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return j, s.fillCounts(ctx, j)
}

func (s *Store) fillCounts(ctx context.Context, j *models.Job) error {
	rows, err := s.db.QueryContext(ctx, `SELECT state, COUNT(*) FROM outputs WHERE job_id = ? GROUP BY state`, j.ID)
	if err != nil {
		return err
	}
	c := &j.Counts
	for rows.Next() {
		var st string
		var n int
		if err := rows.Scan(&st, &n); err != nil {
			rows.Close()
			return err
		}
		c.Accepted += n
		switch st {
		case models.StateQueued, models.StateRetryWait:
			c.Queued += n
		case models.StateRunning, models.StatePrepared:
			c.Running += n
		case models.StateSaved:
			c.Saved += n
		case models.StateSkipped:
			c.Skipped += n
		case models.StateNeedsBrowser:
			c.NeedsBrowser += n
		case models.StateFailed:
			c.Failed += n
		case models.StateUnknown:
			c.Unknown += n
		case models.StateCanceled:
			c.Canceled += n
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if c.NeedsBrowser > 0 {
		rows, err := s.db.QueryContext(ctx, `SELECT id, work_id, page FROM outputs WHERE job_id = ? AND state = 'needs_browser' ORDER BY id LIMIT 200`, j.ID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var r models.RepairNeed
			if err := rows.Scan(&r.OutputID, &r.WorkID, &r.Page); err != nil {
				return err
			}
			j.Repairs = append(j.Repairs, r)
		}
	}
	j.Status = deriveStatus(j)
	return nil
}

func deriveStatus(j *models.Job) string {
	switch {
	case j.Canceled:
		return models.JobCanceled
	case j.Paused:
		return models.JobPaused
	case !j.Sealed:
		return models.JobCollecting
	case j.Counts.Queued+j.Counts.Running > 0:
		return models.JobRunning
	}
	return models.JobDone
}

// ListJobs returns the site's jobs changed after since, oldest change first.
func (s *Store) ListJobs(ctx context.Context, site string, since int64, limit int) ([]*models.Job, error) {
	if limit <= 0 || limit > 200 {
		limit = 100
	}
	rows, err := s.db.QueryContext(ctx, `SELECT `+jobCols+` FROM jobs WHERE site = ? AND rev > ? ORDER BY rev LIMIT ?`, site, since, limit)
	if err != nil {
		return nil, err
	}
	var out []*models.Job
	for rows.Next() {
		j, err := scanJob(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, j)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, j := range out {
		if err := s.fillCounts(ctx, j); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// ---------------------------------------------------------------- chunks

// WorkRow is one work stored with a chunk.
type WorkRow struct {
	WorkID string
	Facts  []byte
}

// Chunk is a validated chunk with planned outputs (rel paths rendered).
type Chunk struct {
	JobID   string
	Site    string
	Seq     int
	Digest  string
	Cursor  json.RawMessage
	Works   []WorkRow
	Outputs []models.Output
}

// AppendChunk commits works, outputs, receipt, digest and cursor in one
// transaction. Replaying the same seq with the same digest returns the stored
// receipt; a different digest is ErrDigestMismatch.
func (s *Store) AppendChunk(ctx context.Context, c Chunk) (*models.ChunkResponse, error) {
	var resp models.ChunkResponse
	err := s.tx(ctx, func(tx *sql.Tx) error {
		var site string
		var sealed, canceled bool
		var scope string
		e := tx.QueryRowContext(ctx, `SELECT site, sealed, canceled, skip_scope FROM jobs WHERE id = ?`, c.JobID).Scan(&site, &sealed, &canceled, &scope)
		if errors.Is(e, sql.ErrNoRows) || (e == nil && site != c.Site) {
			return ErrNotFound
		}
		if e != nil {
			return e
		}
		var digest, stored string
		e = tx.QueryRowContext(ctx, `SELECT digest, response FROM chunk_receipts WHERE job_id = ? AND seq = ?`, c.JobID, c.Seq).Scan(&digest, &stored)
		if e == nil {
			if digest != c.Digest {
				return ErrDigestMismatch
			}
			if err := json.Unmarshal([]byte(stored), &resp); err != nil {
				return err
			}
			resp.Replayed = true
			return nil
		}
		if !errors.Is(e, sql.ErrNoRows) {
			return e
		}
		if sealed {
			return ErrSealed
		}
		if canceled {
			return ErrCanceled
		}
		now := s.now()
		for _, w := range c.Works {
			if _, e := tx.ExecContext(ctx, `INSERT OR IGNORE INTO works(job_id, work_id, facts) VALUES (?,?,?)`, c.JobID, w.WorkID, string(w.Facts)); e != nil {
				return e
			}
		}
		resp = models.ChunkResponse{JobID: c.JobID, Seq: c.Seq, Works: len(c.Works)}
		for _, o := range c.Outputs {
			state := models.StateQueued
			skip, _, e := planStatus(ctx, tx, site, scope, o)
			if e != nil {
				return e
			}
			if skip {
				state = models.StateSkipped
			}
			res, e := tx.ExecContext(ctx, `INSERT OR IGNORE INTO outputs(job_id, site, work_id, role, page, url, inferred, ext, rel_path, state, updated_at)
				VALUES (?,?,?,?,?,?,?,?,?,?,?)`, c.JobID, site, o.WorkID, o.Role, o.Page, o.URL, o.Inferred, o.Ext, o.RelPath, state, now)
			if e != nil {
				return e
			}
			if n, _ := res.RowsAffected(); n == 1 {
				resp.Outputs++
				if skip {
					resp.Skipped++
				}
			}
		}
		body, _ := json.Marshal(resp)
		if _, e := tx.ExecContext(ctx, `INSERT INTO chunk_receipts(job_id, seq, digest, response, created_at) VALUES (?,?,?,?,?)`,
			c.JobID, c.Seq, c.Digest, string(body), now); e != nil {
			return e
		}
		cursor := sql.NullString{String: string(c.Cursor), Valid: len(c.Cursor) > 0}
		if _, e := tx.ExecContext(ctx, `UPDATE jobs SET works = (SELECT COUNT(*) FROM works WHERE job_id = ?),
			cursor = COALESCE(?, cursor), activity_at = ? WHERE id = ?`, c.JobID, cursor, now, c.JobID); e != nil {
			return e
		}
		_, e = s.bump(ctx, tx, c.JobID)
		return e
	})
	if err != nil {
		return nil, err
	}
	return &resp, nil
}

type querier interface {
	QueryRowContext(ctx context.Context, q string, args ...any) *sql.Row
}

// planStatus: skip = an existing placement satisfies the skip scope;
// elsewhere = the same logical output exists at another path.
func planStatus(ctx context.Context, q querier, site, scope string, o models.Output) (skip, elsewhere bool, err error) {
	var n int
	if err = q.QueryRowContext(ctx, `SELECT COUNT(*) FROM placements WHERE rel_path = ?`, o.RelPath).Scan(&n); err != nil {
		return
	}
	if n > 0 {
		return true, false, nil
	}
	if err = q.QueryRowContext(ctx, `SELECT COUNT(*) FROM placements WHERE site = ? AND work_id = ? AND role = ? AND page = ?`,
		site, o.WorkID, o.Role, o.Page).Scan(&n); err != nil {
		return
	}
	if n > 0 {
		if scope == models.SkipWork {
			return true, false, nil
		}
		return false, true, nil
	}
	return false, false, nil
}

// Plan classifies outputs without writing anything.
func (s *Store) Plan(ctx context.Context, site, scope string, outs []models.Output) ([]string, error) {
	res := make([]string, len(outs))
	for i, o := range outs {
		skip, elsewhere, err := planStatus(ctx, s.db, site, scope, o)
		if err != nil {
			return nil, err
		}
		switch {
		case skip:
			res[i] = "skip"
		case elsewhere:
			res[i] = "elsewhere"
		default:
			res[i] = "new"
		}
	}
	return res, nil
}

// ---------------------------------------------------------------- actions

// RepairUpdate carries the re-rendered descriptor for a repair action.
type RepairUpdate struct {
	URL     string
	Ext     string
	RelPath string
}

// ActionResult is returned by ApplyAction.
type ActionResult struct {
	Response models.ActionResponse
	// CancelOutputs are running outputs the scheduler must abort.
	CancelOutputs []int64
}

// ApplyAction applies a closed-set job action idempotently by opId.
func (s *Store) ApplyAction(ctx context.Context, jobID, site, digest string, a models.ActionRequest, repair *RepairUpdate) (*ActionResult, error) {
	if a.Action == models.ActionSeal && (a.FinalSeq == nil || *a.FinalSeq < -1 || *a.FinalSeq > MaxChunkSeq) {
		return nil, fmt.Errorf("%w: seal requires -1 <= finalSeq <= %d", ErrBadRequest, MaxChunkSeq)
	}
	res := &ActionResult{}
	err := s.txDone(ctx, func(tx *sql.Tx, d *doneTracker) error {
		j, e := scanJob(tx.QueryRowContext(ctx, `SELECT `+jobCols+` FROM jobs WHERE id = ? AND site = ?`, jobID, site))
		if errors.Is(e, sql.ErrNoRows) {
			return ErrNotFound
		}
		if e != nil {
			return e
		}
		if e := d.track(ctx, tx, jobID); e != nil {
			return e
		}
		var dg, stored string
		e = tx.QueryRowContext(ctx, `SELECT digest, response FROM action_receipts WHERE job_id = ? AND op_id = ?`, jobID, a.OpID).Scan(&dg, &stored)
		if e == nil {
			if dg != digest {
				return ErrConflict
			}
			if err := json.Unmarshal([]byte(stored), &res.Response); err != nil {
				return err
			}
			res.Response.Replayed = true
			return nil
		}
		if !errors.Is(e, sql.ErrNoRows) {
			return e
		}
		now := s.now()
		affected := int64(0)
		exec := func(q string, args ...any) error {
			r, err := tx.ExecContext(ctx, q, args...)
			if err != nil {
				return err
			}
			n, _ := r.RowsAffected()
			affected += n
			return nil
		}
		switch a.Action {
		case models.ActionSeal:
			if a.FinalSeq == nil || *a.FinalSeq < -1 || *a.FinalSeq > MaxChunkSeq {
				return fmt.Errorf("%w: seal requires -1 <= finalSeq <= %d", ErrBadRequest, MaxChunkSeq)
			}
			fs := *a.FinalSeq
			if j.Sealed {
				if j.FinalSeq != nil && *j.FinalSeq == fs {
					break
				}
				return ErrSealed
			}
			if j.Canceled {
				return ErrCanceled
			}
			if err := checkContiguous(ctx, tx, jobID, fs); err != nil {
				return err
			}
			if err := exec(`UPDATE jobs SET sealed = 1, final_seq = ?, seal_reason = 'client' WHERE id = ?`, fs, jobID); err != nil {
				return err
			}
		case models.ActionPause:
			if err := exec(`UPDATE jobs SET paused = 1 WHERE id = ? AND paused = 0`, jobID); err != nil {
				return err
			}
		case models.ActionResume:
			if err := exec(`UPDATE jobs SET paused = 0 WHERE id = ? AND paused = 1`, jobID); err != nil {
				return err
			}
		case models.ActionCancel:
			rows, err := tx.QueryContext(ctx, `SELECT id FROM outputs WHERE job_id = ? AND state = 'running'`, jobID)
			if err != nil {
				return err
			}
			for rows.Next() {
				var id int64
				if err := rows.Scan(&id); err != nil {
					rows.Close()
					return err
				}
				res.CancelOutputs = append(res.CancelOutputs, id)
			}
			rows.Close()
			if err := exec(`UPDATE jobs SET canceled = 1 WHERE id = ?`, jobID); err != nil {
				return err
			}
			if err := exec(`UPDATE outputs SET state = 'canceled', updated_at = ? WHERE job_id = ? AND state IN ('queued','retry_wait','needs_browser')`, now, jobID); err != nil {
				return err
			}
		case models.ActionRetryMissing:
			if err := exec(`UPDATE outputs SET state = 'queued', attempts = 0, next_attempt_at = 0, error = NULL, updated_at = ?
				WHERE job_id = ? AND state IN ('failed','canceled')`, now, jobID); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `UPDATE jobs SET canceled = 0 WHERE id = ?`, jobID); err != nil {
				return err
			}
		case models.ActionRepair:
			if repair == nil {
				return fmt.Errorf("%w: repair requires outputId and url", ErrBadRequest)
			}
			if j.Canceled {
				return ErrCanceled
			}
			var st string
			e := tx.QueryRowContext(ctx, `SELECT state FROM outputs WHERE id = ? AND job_id = ?`, a.OutputID, jobID).Scan(&st)
			if errors.Is(e, sql.ErrNoRows) {
				return ErrNotFound
			}
			if e != nil {
				return e
			}
			if st != models.StateNeedsBrowser {
				return fmt.Errorf("%w: output is %s", ErrInvalidState, st)
			}
			if err := exec(`UPDATE outputs SET url = ?, ext = ?, rel_path = ?, inferred = 0, state = 'queued', attempts = 0,
				next_attempt_at = 0, error = NULL, updated_at = ? WHERE id = ?`, repair.URL, repair.Ext, repair.RelPath, now, a.OutputID); err != nil {
				return err
			}
		default:
			return fmt.Errorf("%w: unknown action %q", ErrBadRequest, a.Action)
		}
		if _, err := tx.ExecContext(ctx, `UPDATE jobs SET activity_at = ? WHERE id = ?`, now, jobID); err != nil {
			return err
		}
		if _, err := s.bump(ctx, tx, jobID); err != nil {
			return err
		}
		j2, err := scanJob(tx.QueryRowContext(ctx, `SELECT `+jobCols+` FROM jobs WHERE id = ?`, jobID))
		if err != nil {
			return err
		}
		res.Response = models.ActionResponse{JobID: jobID, Action: a.Action, Affected: int(affected)}
		res.Response.Status = statusLite(j2)
		body, _ := json.Marshal(res.Response)
		_, err = tx.ExecContext(ctx, `INSERT INTO action_receipts(job_id, op_id, digest, response, created_at) VALUES (?,?,?,?,?)`,
			jobID, a.OpID, digest, string(body), now)
		return err
	})
	if err != nil {
		return nil, err
	}
	return res, nil
}

func statusLite(j *models.Job) string {
	switch {
	case j.Canceled:
		return models.JobCanceled
	case j.Paused:
		return models.JobPaused
	case !j.Sealed:
		return models.JobCollecting
	}
	return models.JobRunning
}

// MaxChunkSeq bounds chunk sequence numbers (same cap as PUT .../chunks/{seq}).
const MaxChunkSeq = 1_000_000

// maxReportedGaps caps how many missing/extra seqs a NonContiguousError lists.
const maxReportedGaps = 20

// checkContiguous verifies chunks 0..finalSeq are all present and none lie
// beyond. Work is bounded by the number of stored receipts, never by
// finalSeq: aggregates decide the common case, and the gap scan stops after
// maxReportedGaps entries.
func checkContiguous(ctx context.Context, tx *sql.Tx, jobID string, finalSeq int) error {
	var count, maxSeq int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(DISTINCT seq), COALESCE(MAX(seq), -1) FROM chunk_receipts WHERE job_id = ?`, jobID).
		Scan(&count, &maxSeq); err != nil {
		return err
	}
	if count == finalSeq+1 && maxSeq == finalSeq {
		return nil
	}
	nce := &NonContiguousError{}
	if maxSeq > finalSeq {
		rows, err := tx.QueryContext(ctx, `SELECT seq FROM chunk_receipts WHERE job_id = ? AND seq > ? ORDER BY seq LIMIT ?`, jobID, finalSeq, maxReportedGaps)
		if err != nil {
			return err
		}
		for rows.Next() {
			var seq int
			if err := rows.Scan(&seq); err != nil {
				rows.Close()
				return err
			}
			nce.Extra = append(nce.Extra, seq)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
	}
	// Walk stored seqs in order, emitting the holes between them; stop at
	// maxReportedGaps so a huge finalSeq costs O(stored + 20), not O(finalSeq).
	rows, err := tx.QueryContext(ctx, `SELECT seq FROM chunk_receipts WHERE job_id = ? AND seq <= ? ORDER BY seq`, jobID, finalSeq)
	if err != nil {
		return err
	}
	next := 0
	for rows.Next() && len(nce.Missing) < maxReportedGaps {
		var seq int
		if err := rows.Scan(&seq); err != nil {
			rows.Close()
			return err
		}
		for ; next < seq && len(nce.Missing) < maxReportedGaps; next++ {
			nce.Missing = append(nce.Missing, next)
		}
		next = seq + 1
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for ; next <= finalSeq && len(nce.Missing) < maxReportedGaps; next++ {
		nce.Missing = append(nce.Missing, next)
	}
	return nce
}

// ---------------------------------------------------------------- outputs

const outCols = `id, job_id, site, work_id, role, page, url, inferred, ext, rel_path, COALESCE(temp_path,''), state,
	attempts, next_attempt_at, COALESCE(length,0), COALESCE(sha256,''), COALESCE(error,'')`

func scanOutput(row interface{ Scan(...any) error }) (*models.Output, error) {
	var o models.Output
	err := row.Scan(&o.ID, &o.JobID, &o.Site, &o.WorkID, &o.Role, &o.Page, &o.URL, &o.Inferred, &o.Ext, &o.RelPath,
		&o.TempPath, &o.State, &o.Attempts, &o.NextAttemptAt, &o.Length, &o.SHA256, &o.Error)
	return &o, err
}

// GetOutput loads one output.
func (s *Store) GetOutput(ctx context.Context, id int64) (*models.Output, error) {
	o, err := scanOutput(s.db.QueryRowContext(ctx, `SELECT `+outCols+` FROM outputs WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return o, err
}

// JobOutputs lists a job's outputs.
func (s *Store) JobOutputs(ctx context.Context, jobID string) ([]*models.Output, error) {
	return s.outputs(ctx, `SELECT `+outCols+` FROM outputs WHERE job_id = ? ORDER BY id`, jobID)
}

func (s *Store) outputs(ctx context.Context, q string, args ...any) ([]*models.Output, error) {
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*models.Output
	for rows.Next() {
		o, err := scanOutput(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

// OutputsInStates lists outputs in any of the given states.
func (s *Store) OutputsInStates(ctx context.Context, states ...string) ([]*models.Output, error) {
	ph := strings.TrimSuffix(strings.Repeat("?,", len(states)), ",")
	args := make([]any, len(states))
	for i, st := range states {
		args[i] = st
	}
	return s.outputs(ctx, `SELECT `+outCols+` FROM outputs WHERE state IN (`+ph+`) ORDER BY id`, args...)
}

// WorkFacts returns the stored facts of a work in a job.
func (s *Store) WorkFacts(ctx context.Context, jobID, workID string) (*models.WorkFacts, error) {
	var b string
	err := s.db.QueryRowContext(ctx, `SELECT facts FROM works WHERE job_id = ? AND work_id = ?`, jobID, workID).Scan(&b)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var w models.WorkFacts
	return &w, json.Unmarshal([]byte(b), &w)
}

// JobTemplate returns the frozen template of a job owned by site. A job of
// another site is reported as ErrNotFound.
func (s *Store) JobTemplate(ctx context.Context, jobID, site string) (string, error) {
	var t string
	err := s.db.QueryRowContext(ctx, `SELECT template FROM jobs WHERE id = ? AND site = ?`, jobID, site).Scan(&t)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return t, err
}

// Claim picks the next runnable output of site and marks it running with its
// daemon-owned temp path recorded before any byte is written. media selects
// CDN outputs (true) or daemon-rendered sidecars (false).
func (s *Store) Claim(ctx context.Context, site string, media bool, tempPath func(rel string, id int64) string) (*models.Output, error) {
	var out *models.Output
	roleCond := `o.role = 'media'`
	if !media {
		roleCond = `o.role <> 'media'`
	}
	err := s.tx(ctx, func(tx *sql.Tx) error {
		now := s.now()
		o, e := scanOutput(tx.QueryRowContext(ctx, `SELECT `+outCols+` FROM outputs WHERE id = (
			SELECT o.id FROM outputs o JOIN jobs j ON j.id = o.job_id
			WHERE o.site = ? AND `+roleCond+` AND j.paused = 0 AND j.canceled = 0
			AND (o.state = 'queued' OR (o.state = 'retry_wait' AND o.next_attempt_at <= ?))
			ORDER BY o.next_attempt_at, o.id LIMIT 1)`, site, now))
		if errors.Is(e, sql.ErrNoRows) {
			return nil
		}
		if e != nil {
			return e
		}
		o.TempPath = tempPath(o.RelPath, o.ID)
		o.State = models.StateRunning
		if _, e := tx.ExecContext(ctx, `UPDATE outputs SET state = 'running', temp_path = ?, updated_at = ? WHERE id = ?`, o.TempPath, now, o.ID); e != nil {
			return e
		}
		if _, e := s.bump(ctx, tx, o.JobID); e != nil {
			return e
		}
		out = o
		return nil
	})
	return out, err
}

// NextRetryAt returns the earliest pending retry time for a site (0 if none).
func (s *Store) NextRetryAt(ctx context.Context, site string) (int64, error) {
	var t sql.NullInt64
	err := s.db.QueryRowContext(ctx, `SELECT MIN(next_attempt_at) FROM outputs WHERE site = ? AND state = 'retry_wait'`, site).Scan(&t)
	return t.Int64, err
}

// MarkPrepared records bytes staged in the temp file (phase one).
func (s *Store) MarkPrepared(ctx context.Context, id int64, length int64, sha string) error {
	return s.setOutput(ctx, id, `state = 'prepared', length = ?, sha256 = ?, error = NULL`, length, sha)
}

// MarkSaved finalises an output and records (or, for owned sidecars,
// updates) its placement in the same transaction.
func (s *Store) MarkSaved(ctx context.Context, o *models.Output, length int64, sha string) error {
	return s.txDone(ctx, func(tx *sql.Tx, d *doneTracker) error {
		if err := d.track(ctx, tx, o.JobID); err != nil {
			return err
		}
		now := s.now()
		if _, err := tx.ExecContext(ctx, `UPDATE outputs SET state = 'saved', temp_path = NULL, length = ?, sha256 = ?, error = NULL, updated_at = ? WHERE id = ?`,
			length, sha, now, o.ID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO placements(site, work_id, role, page, rel_path, sha256, length, output_id, created_at, updated_at)
			VALUES (?,?,?,?,?,?,?,?,?,?)
			ON CONFLICT(rel_path) DO UPDATE SET sha256 = excluded.sha256, length = excluded.length, output_id = excluded.output_id, updated_at = excluded.updated_at`,
			o.Site, o.WorkID, o.Role, o.Page, o.RelPath, sha, length, o.ID, now, now); err != nil {
			return err
		}
		_, err := s.bump(ctx, tx, o.JobID)
		return err
	})
}

// MarkState moves an output to state (forgetting its already-removed temp),
// optionally scheduling a retry.
func (s *Store) MarkState(ctx context.Context, id int64, state, errMsg string, nextAttemptAt int64, attemptsDelta int) error {
	return s.setOutput(ctx, id, `state = ?, temp_path = NULL, error = NULLIF(?, ''), next_attempt_at = ?, attempts = attempts + ?`,
		state, errMsg, nextAttemptAt, attemptsDelta)
}

// Requeue returns an output to the queue and forgets its temp.
func (s *Store) Requeue(ctx context.Context, id int64) error {
	return s.setOutput(ctx, id, `state = 'queued', temp_path = NULL`)
}

// ClearTemp forgets an output's temp path.
func (s *Store) ClearTemp(ctx context.Context, id int64) error {
	return s.setOutput(ctx, id, `temp_path = NULL`)
}

func (s *Store) setOutput(ctx context.Context, id int64, set string, args ...any) error {
	return s.txDone(ctx, func(tx *sql.Tx, d *doneTracker) error {
		var jobID string
		if err := tx.QueryRowContext(ctx, `SELECT job_id FROM outputs WHERE id = ?`, id).Scan(&jobID); err != nil {
			return err
		}
		if err := d.track(ctx, tx, jobID); err != nil {
			return err
		}
		args = append(args, s.now(), id)
		if _, err := tx.ExecContext(ctx, `UPDATE outputs SET `+set+`, updated_at = ? WHERE id = ?`, args...); err != nil {
			return err
		}
		_, err := s.bump(ctx, tx, jobID)
		return err
	})
}

// PlacementAt returns the placement owning rel (case-insensitive).
func (s *Store) PlacementAt(ctx context.Context, rel string) (*models.Placement, error) {
	return s.placement(ctx, `WHERE rel_path = ?`, rel)
}

// PlacementFor returns any placement of the logical output (dupMode=copy).
func (s *Store) PlacementFor(ctx context.Context, site, workID, role string, page int) (*models.Placement, error) {
	return s.placement(ctx, `WHERE site = ? AND work_id = ? AND role = ? AND page = ? ORDER BY id LIMIT 1`, site, workID, role, page)
}

func (s *Store) placement(ctx context.Context, where string, args ...any) (*models.Placement, error) {
	var p models.Placement
	var oid sql.NullInt64
	err := s.db.QueryRowContext(ctx, `SELECT id, site, work_id, role, page, rel_path, sha256, length, output_id FROM placements `+where, args...).
		Scan(&p.ID, &p.Site, &p.WorkID, &p.Role, &p.Page, &p.RelPath, &p.SHA256, &p.Length, &oid)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	p.OutputID = oid.Int64
	return &p, err
}

// HasRunnableWork reports whether anything should keep the daemon awake:
// queued/running/prepared outputs or scheduled retries in jobs that are not
// paused or canceled, or an unsealed job with activity inside the stale
// window. Paused jobs, needs_browser-only jobs, terminal jobs and passive
// polling do not count.
func (s *Store) HasRunnableWork(ctx context.Context) (bool, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT
		(SELECT COUNT(*) FROM outputs o JOIN jobs j ON j.id = o.job_id
			WHERE j.paused = 0 AND j.canceled = 0 AND o.state IN ('queued','running','retry_wait','prepared'))
		+ (SELECT COUNT(*) FROM jobs WHERE sealed = 0 AND canceled = 0 AND paused = 0 AND activity_at > ?)`,
		s.now()-CollectingStaleAfter.Milliseconds()).Scan(&n)
	return n > 0, err
}

// ---------------------------------------------------------------- templates

// Template returns the site's stored folder template.
func (s *Store) Template(ctx context.Context, site string) (string, bool, error) {
	var f string
	err := s.db.QueryRowContext(ctx, `SELECT folder FROM templates WHERE site = ?`, site).Scan(&f)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	return f, err == nil, err
}

// PutTemplate stores the site's folder template.
func (s *Store) PutTemplate(ctx context.Context, site, folder string) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO templates(site, folder, updated_at) VALUES (?,?,?)
		ON CONFLICT(site) DO UPDATE SET folder = excluded.folder, updated_at = excluded.updated_at`, site, folder, s.now())
	return err
}

// DeleteTemplate resets the site to its default template.
func (s *Store) DeleteTemplate(ctx context.Context, site string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM templates WHERE site = ?`, site)
	return err
}

// ---------------------------------------------------------------- tokens

// CreateToken stores a token hash for a site.
func (s *Store) CreateToken(ctx context.Context, site, label, hash string) (int64, error) {
	r, err := s.db.ExecContext(ctx, `INSERT INTO tokens(site, label, hash, created_at) VALUES (?,?,?,?)`, site, label, hash, s.now())
	if err != nil {
		return 0, err
	}
	return r.LastInsertId()
}

// Tokens lists tokens (activeOnly skips revoked ones).
func (s *Store) Tokens(ctx context.Context, activeOnly bool) ([]models.Token, error) {
	q := `SELECT id, site, label, hash, created_at, revoked_at FROM tokens`
	if activeOnly {
		q += ` WHERE revoked_at IS NULL`
	}
	rows, err := s.db.QueryContext(ctx, q+` ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []models.Token
	for rows.Next() {
		var t models.Token
		var rev sql.NullInt64
		if err := rows.Scan(&t.ID, &t.Site, &t.Label, &t.Hash, &t.CreatedAt, &rev); err != nil {
			return nil, err
		}
		if rev.Valid {
			v := rev.Int64
			t.RevokedAt = &v
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// RevokeToken marks a token revoked.
func (s *Store) RevokeToken(ctx context.Context, id int64) error {
	r, err := s.db.ExecContext(ctx, `UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`, s.now(), id)
	if err != nil {
		return err
	}
	if n, _ := r.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// ---------------------------------------------------------------- lookup

// LookupWorks reports, per work id of site, the distinct media pages saved
// (placements) out of the expected total. Only works with at least one media
// placement are returned. Sidecars never count.
//
// total = max(pageCount, distinct media pages) of the newest job that holds
// the work (jobs.created_at, then rowid), or max(saved, highest saved page + 1) when no job holds it.
// Pages saved earlier beyond a shortened total do not count. An ugoira whose
// .zip is saved but whose frames sidecar is not is marked incomplete.
func (s *Store) LookupWorks(ctx context.Context, site string, ids []string) (map[string]models.WorkStatus, error) {
	res := map[string]models.WorkStatus{}
	if len(ids) == 0 {
		return res, nil
	}
	in := strings.Repeat(",?", len(ids))[1:]
	args := make([]any, 0, len(ids)+1)
	args = append(args, site)
	for _, id := range ids {
		args = append(args, id)
	}

	type found struct {
		pages  map[int]bool
		zip    bool // media page 0 is an ugoira .zip
		frames bool
	}
	byID := map[string]*found{}
	rows, err := s.db.QueryContext(ctx, `SELECT work_id, role, page, rel_path FROM placements
		WHERE site = ? AND work_id IN (`+in+`) AND role IN ('media', 'frames')`, args...)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var workID, role, rel string
		var page int
		if err := rows.Scan(&workID, &role, &page, &rel); err != nil {
			rows.Close()
			return nil, err
		}
		f := byID[workID]
		if f == nil {
			f = &found{pages: map[int]bool{}}
			byID[workID] = f
		}
		if role == models.RoleFrames {
			f.frames = true
			continue
		}
		f.pages[page] = true
		if page == 0 && strings.HasSuffix(strings.ToLower(rel), ".zip") {
			f.zip = true
		}
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Only works with at least one media placement are answered; the second
	// query is restricted to those ids.
	placed := make([]any, 0, len(byID)+1)
	placed = append(placed, site)
	for id, f := range byID {
		if len(f.pages) > 0 {
			placed = append(placed, id)
		}
	}
	if len(placed) == 1 {
		return res, nil
	}
	in = strings.Repeat(",?", len(placed)-1)[1:]

	// Newest job holding each work: its facts' pageCount and its media
	// output count.
	expected := map[string]int{}
	rows, err = s.db.QueryContext(ctx, `SELECT work_id, facts,
			(SELECT COUNT(DISTINCT o.page) FROM outputs o WHERE o.job_id = x.job_id AND o.work_id = x.work_id AND o.role = 'media')
		FROM (SELECT w.work_id, w.job_id, w.facts,
				ROW_NUMBER() OVER (PARTITION BY w.work_id ORDER BY j.created_at DESC, j.rowid DESC) AS rn
			FROM works w JOIN jobs j ON j.id = w.job_id AND j.site = ?
			WHERE w.work_id IN (`+in+`)) x
		WHERE x.rn = 1`, placed...)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var workID, facts string
		var outs int
		if err := rows.Scan(&workID, &facts, &outs); err != nil {
			rows.Close()
			return nil, err
		}
		var wf struct {
			Pixiv *struct {
				PageCount int `json:"pageCount"`
			} `json:"pixiv"`
		}
		total := outs
		if json.Unmarshal([]byte(facts), &wf) == nil && wf.Pixiv != nil && wf.Pixiv.PageCount > total {
			total = wf.Pixiv.PageCount
		}
		expected[workID] = total
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	for id, f := range byID {
		if len(f.pages) == 0 {
			continue // frames only: not a saved work
		}
		st := models.WorkStatus{Incomplete: f.zip && !f.frames}
		total := expected[id]
		if total <= 0 {
			// No job record: the highest saved page bounds the total, so gaps
			// (pages 0 and 3 only) read as partial, not complete.
			st.Saved = len(f.pages)
			st.Total = st.Saved
			for p := range f.pages {
				if p+1 > st.Total {
					st.Total = p + 1
				}
			}
		} else {
			for p := range f.pages {
				if p >= 0 && p < total {
					st.Saved++
				}
			}
			st.Total = total
		}
		res[id] = st
	}
	return res, nil
}
