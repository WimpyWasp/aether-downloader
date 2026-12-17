package migrations

import (
	"context"
	"database/sql"
)

func initial(ctx context.Context, tx *sql.Tx) error {
	return exec(ctx, tx,
		`CREATE TABLE jobs (
			id             TEXT PRIMARY KEY,           -- client UUID
			site           TEXT NOT NULL,
			kind           TEXT NOT NULL,              -- single|collection
			source         TEXT NOT NULL DEFAULT '{}', -- opaque JSON descriptor
			template       TEXT NOT NULL,              -- frozen folder template
			skip_scope     TEXT NOT NULL,              -- folder|work
			request_digest TEXT NOT NULL,              -- idempotent PUT
			sealed         INTEGER NOT NULL DEFAULT 0,
			final_seq      INTEGER,
			seal_reason    TEXT,
			paused         INTEGER NOT NULL DEFAULT 0,
			canceled       INTEGER NOT NULL DEFAULT 0,
			cursor         TEXT,
			works          INTEGER NOT NULL DEFAULT 0,
			created_at     INTEGER NOT NULL,
			updated_at     INTEGER NOT NULL,
			activity_at    INTEGER NOT NULL,           -- last create/chunk/action
			rev            INTEGER NOT NULL
		)`,
		`CREATE INDEX jobs_site_rev ON jobs(site, rev)`,
		`CREATE INDEX jobs_collecting ON jobs(site, kind, sealed, canceled)`,
		`CREATE TABLE chunk_receipts (
			job_id     TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
			seq        INTEGER NOT NULL,
			digest     TEXT NOT NULL,
			response   TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			PRIMARY KEY (job_id, seq)
		)`,
		`CREATE TABLE works (
			job_id  TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
			work_id TEXT NOT NULL,
			facts   TEXT NOT NULL,
			PRIMARY KEY (job_id, work_id)
		)`,
		`CREATE TABLE outputs (
			id              INTEGER PRIMARY KEY,
			job_id          TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
			site            TEXT NOT NULL,
			work_id         TEXT NOT NULL,
			role            TEXT NOT NULL,             -- media|meta|frames
			page            INTEGER NOT NULL,
			url             TEXT NOT NULL DEFAULT '',
			inferred        INTEGER NOT NULL DEFAULT 0,
			ext             TEXT NOT NULL,
			rel_path        TEXT NOT NULL,
			temp_path       TEXT,
			state           TEXT NOT NULL,
			attempts        INTEGER NOT NULL DEFAULT 0,
			next_attempt_at INTEGER NOT NULL DEFAULT 0,
			length          INTEGER,
			sha256          TEXT,
			error           TEXT,
			updated_at      INTEGER NOT NULL,
			UNIQUE (job_id, work_id, role, page)
		)`,
		`CREATE INDEX outputs_runnable ON outputs(state, next_attempt_at)`,
		`CREATE INDEX outputs_job ON outputs(job_id, state)`,
		`CREATE TABLE placements (
			id         INTEGER PRIMARY KEY,
			site       TEXT NOT NULL,
			work_id    TEXT NOT NULL,
			role       TEXT NOT NULL,
			page       INTEGER NOT NULL,
			rel_path   TEXT NOT NULL COLLATE NOCASE UNIQUE, -- NTFS is case-insensitive
			sha256     TEXT NOT NULL,
			length     INTEGER NOT NULL,
			output_id  INTEGER,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE INDEX placements_work ON placements(site, work_id, role, page)`,
		`CREATE TABLE templates (
			site       TEXT PRIMARY KEY,
			folder     TEXT NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE tokens (
			id         INTEGER PRIMARY KEY,
			site       TEXT NOT NULL,
			label      TEXT NOT NULL DEFAULT '',
			hash       TEXT NOT NULL UNIQUE,  -- hex SHA-256 of the raw token
			created_at INTEGER NOT NULL,
			revoked_at INTEGER
		)`,
		`CREATE TABLE action_receipts (
			job_id     TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
			op_id      TEXT NOT NULL,
			digest     TEXT NOT NULL,
			response   TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			PRIMARY KEY (job_id, op_id)
		)`,
	)
}
