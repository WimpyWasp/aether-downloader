package migrations

import (
	"context"
	"database/sql"
)

// worksWork indexes works by work id for POST /v1/works/lookup (newest
// pageCount per work). placements_work and the outputs UNIQUE index already
// cover the other lookup queries.
func worksWork(ctx context.Context, tx *sql.Tx) error {
	return exec(ctx, tx, `CREATE INDEX works_work ON works(work_id)`)
}
