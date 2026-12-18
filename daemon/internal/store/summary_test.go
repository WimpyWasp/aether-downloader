package store_test

import (
	"context"
	"testing"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/store"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

func seal(t *testing.T, s *store.Store, id string, finalSeq int, op string) {
	t.Helper()
	if _, err := s.ApplyAction(context.Background(), id, "zerochan", op, models.ActionRequest{OpID: op, Action: models.ActionSeal, FinalSeq: &finalSeq}, nil); err != nil {
		t.Fatal(err)
	}
}

// A job whose outputs are all skipped finishes on seal: exactly one summary.
func TestAllSkippedSealGivesOneSummary(t *testing.T) {
	s, _ := newStore(t)
	ctx := context.Background()
	var got []store.JobSummary
	s.OnJobDone = func(sum store.JobSummary) { got = append(got, sum) }

	// first job saves the file, so the second one skips it
	s.CreateJob(ctx, job("a", models.KindSingle))
	s.AppendChunk(ctx, store.Chunk{JobID: "a", Site: "zerochan", Seq: 0, Digest: "a0",
		Works: []store.WorkRow{{WorkID: "1", Facts: []byte(`{}`)}}, Outputs: []models.Output{out("1", "Miku/1.png")}})
	seal(t, s, "a", 0, "sa")
	if len(got) != 0 {
		t.Fatalf("summary before any output finished: %+v", got)
	}
	o, err := s.Claim(ctx, "zerochan", true, func(rel string, id int64) string { return rel + ".tmp" })
	if err != nil || o == nil {
		t.Fatal(err)
	}
	if err := s.MarkSaved(ctx, o, 10, "sha"); err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].JobID != "a" || got[0].ByState["saved"] != 1 {
		t.Fatalf("after save: %+v", got)
	}

	s.CreateJob(ctx, job("b", models.KindSingle))
	r, _ := s.AppendChunk(ctx, store.Chunk{JobID: "b", Site: "zerochan", Seq: 0, Digest: "b0",
		Works: []store.WorkRow{{WorkID: "1", Facts: []byte(`{}`)}}, Outputs: []models.Output{out("1", "Miku/1.png")}})
	if r.Skipped != 1 {
		t.Fatalf("expected a skip: %+v", r)
	}
	if len(got) != 1 {
		t.Fatal("unsealed job summarized")
	}
	seal(t, s, "b", 0, "sb")
	seal(t, s, "b", 0, "sb") // replay: no second summary
	if len(got) != 2 || got[1].JobID != "b" || got[1].ByState["skipped"] != 1 || got[1].Outputs != 1 {
		t.Fatalf("all-skipped seal: %+v", got)
	}
}

// A scheduled retry is not an end state; a final failure is. A retry of the
// failed output reopens the job and its end gives a second summary.
func TestRetryWaitNoSummaryAndReopen(t *testing.T) {
	s, _ := newStore(t)
	ctx := context.Background()
	var got []store.JobSummary
	s.OnJobDone = func(sum store.JobSummary) { got = append(got, sum) }
	s.CreateJob(ctx, job("j", models.KindSingle))
	s.AppendChunk(ctx, store.Chunk{JobID: "j", Site: "zerochan", Seq: 0, Digest: "j0",
		Works: []store.WorkRow{{WorkID: "1", Facts: []byte(`{}`)}}, Outputs: []models.Output{out("1", "Miku/1.png")}})
	seal(t, s, "j", 0, "s")
	tmp := func(rel string, id int64) string { return rel + ".tmp" }
	o, _ := s.Claim(ctx, "zerochan", true, tmp)
	if err := s.MarkState(ctx, o.ID, models.StateRetryWait, "cdn http 503", 1, 1); err != nil {
		t.Fatal(err)
	}
	if len(got) != 0 {
		t.Fatalf("retry_wait summarized: %+v", got)
	}
	o, _ = s.Claim(ctx, "zerochan", true, tmp)
	s.MarkState(ctx, o.ID, models.StateFailed, "cdn http 403", 0, 0)
	if len(got) != 1 || got[0].ByState["failed"] != 1 {
		t.Fatalf("final failure: %+v", got)
	}
	if _, err := s.ApplyAction(ctx, "j", "zerochan", "r", models.ActionRequest{OpID: "r", Action: models.ActionRetryMissing}, nil); err != nil {
		t.Fatal(err)
	}
	o, _ = s.Claim(ctx, "zerochan", true, tmp)
	s.MarkState(ctx, o.ID, models.StateUnknown, "crash", 0, 0) // recovery outcome
	if len(got) != 2 || got[1].ByState["unknown"] != 1 {
		t.Fatalf("after reopen: %+v", got)
	}
}

// With OnJobDone unset the store runs no extra queries and emits nothing.
func TestNoSummaryHookIsInert(t *testing.T) {
	s, _ := newStore(t)
	ctx := context.Background()
	s.CreateJob(ctx, job("j", models.KindSingle))
	if _, err := s.ApplyAction(ctx, "j", "zerochan", "c", models.ActionRequest{OpID: "c", Action: models.ActionCancel}, nil); err != nil {
		t.Fatal(err)
	}
}
