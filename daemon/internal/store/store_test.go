package store_test

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/database/migrations"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/store"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

func newStore(t *testing.T) (*store.Store, *time.Time) {
	t.Helper()
	db, err := store.OpenDB(filepath.Join(t.TempDir(), "aether.db"))
	if err != nil {
		t.Fatal(err)
	}
	if err := migrations.Run(context.Background(), db); err != nil {
		t.Fatal(err)
	}
	// migrations are idempotent
	if err := migrations.Run(context.Background(), db); err != nil {
		t.Fatal(err)
	}
	s := store.New(db, &app.Rev{})
	now := time.Unix(1_700_000_000, 0)
	s.Now = func() time.Time { return now }
	t.Cleanup(func() { s.Close() })
	return s, &now
}

func job(id, kind string) store.NewJob {
	return store.NewJob{ID: id, Site: "zerochan", Kind: kind, Template: "{character}", SkipScope: models.SkipFolder, RequestDigest: "d-" + id}
}

func out(work, rel string) models.Output {
	return models.Output{WorkID: work, Role: models.RoleMedia, URL: "https://static.zerochan.net/full/1/1/" + work + ".png", Ext: "png", RelPath: rel}
}

func TestCreateJobIdempotentAndCollectingLimit(t *testing.T) {
	s, now := newStore(t)
	ctx := context.Background()
	j, created, err := s.CreateJob(ctx, job("a", models.KindCollection))
	if err != nil || !created || j.Status != models.JobCollecting {
		t.Fatalf("%v %v %+v", err, created, j)
	}
	if _, created, err = s.CreateJob(ctx, job("a", models.KindCollection)); err != nil || created {
		t.Fatalf("replay: %v %v", err, created)
	}
	changed := job("a", models.KindCollection)
	changed.RequestDigest = "other"
	if _, _, err := s.CreateJob(ctx, changed); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("changed body: %v", err)
	}
	other := job("a", models.KindCollection)
	other.Site = "pixiv"
	if _, _, err := s.CreateJob(ctx, other); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("cross-site id: %v", err)
	}
	var ce *store.CollectingExistsError
	if _, _, err := s.CreateJob(ctx, job("b", models.KindCollection)); !errors.As(err, &ce) || ce.JobID != "a" {
		t.Fatalf("second collector: %v", err)
	}
	// single jobs are not limited
	if _, _, err := s.CreateJob(ctx, job("single", models.KindSingle)); err != nil {
		t.Fatal(err)
	}
	// after the stale window the old collector is auto-sealed and b proceeds
	*now = now.Add(store.CollectingStaleAfter + time.Second)
	if _, _, err := s.CreateJob(ctx, job("b", models.KindCollection)); err != nil {
		t.Fatalf("after stale: %v", err)
	}
	a, _ := s.GetJob(ctx, "a", "zerochan")
	if !a.Sealed || a.SealReason != "stale" {
		t.Fatalf("stale job not sealed: %+v", a)
	}
}

func TestAppendChunkAtomicReplayAndSeal(t *testing.T) {
	s, _ := newStore(t)
	ctx := context.Background()
	s.CreateJob(ctx, job("j", models.KindCollection))
	c0 := store.Chunk{JobID: "j", Site: "zerochan", Seq: 0, Digest: "h0",
		Works: []store.WorkRow{{WorkID: "1", Facts: []byte(`{"workId":"1"}`)}}, Outputs: []models.Output{out("1", "Miku/1.png")}}
	r, err := s.AppendChunk(ctx, c0)
	if err != nil || r.Outputs != 1 || r.Replayed {
		t.Fatalf("%v %+v", err, r)
	}
	r, err = s.AppendChunk(ctx, c0)
	if err != nil || !r.Replayed || r.Outputs != 1 {
		t.Fatalf("replay: %v %+v", err, r)
	}
	bad := c0
	bad.Digest = "different"
	if _, err := s.AppendChunk(ctx, bad); !errors.Is(err, store.ErrDigestMismatch) {
		t.Fatalf("digest mismatch: %v", err)
	}
	// wrong site cannot append
	xs := c0
	xs.Site, xs.Seq = "pixiv", 5
	if _, err := s.AppendChunk(ctx, xs); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("cross-site chunk: %v", err)
	}
	// seq 2 without 1: seal must refuse
	c2 := store.Chunk{JobID: "j", Site: "zerochan", Seq: 2, Digest: "h2", Works: []store.WorkRow{{WorkID: "3", Facts: []byte(`{}`)}}, Outputs: []models.Output{out("3", "Miku/3.png")}}
	if _, err := s.AppendChunk(ctx, c2); err != nil {
		t.Fatal(err)
	}
	if j, err := s.GetJob(ctx, "j", "zerochan"); err != nil || j.NextSeq != 3 {
		t.Fatalf("receipt high-water mark: %+v %v", j, err)
	}
	fs := 2
	var nce *store.NonContiguousError
	_, err = s.ApplyAction(ctx, "j", "zerochan", "x", models.ActionRequest{OpID: "op1", Action: models.ActionSeal, FinalSeq: &fs}, nil)
	if !errors.As(err, &nce) || len(nce.Missing) != 1 || nce.Missing[0] != 1 {
		t.Fatalf("non-contiguous: %v", err)
	}
	fs1 := 1
	if _, err = s.ApplyAction(ctx, "j", "zerochan", "y", models.ActionRequest{OpID: "op2", Action: models.ActionSeal, FinalSeq: &fs1}, nil); !errors.As(err, &nce) || len(nce.Extra) != 1 {
		t.Fatalf("extra chunk beyond finalSeq: %v", err)
	}
	c1 := store.Chunk{JobID: "j", Site: "zerochan", Seq: 1, Digest: "h1", Works: []store.WorkRow{{WorkID: "2", Facts: []byte(`{}`)}}, Outputs: []models.Output{out("2", "Miku/2.png")}}
	if _, err := s.AppendChunk(ctx, c1); err != nil {
		t.Fatal(err)
	}
	res, err := s.ApplyAction(ctx, "j", "zerochan", "x", models.ActionRequest{OpID: "op3", Action: models.ActionSeal, FinalSeq: &fs}, nil)
	if err != nil || res.Response.Status != models.JobRunning {
		t.Fatalf("seal: %v %+v", err, res)
	}
	// idempotent replay by opId; same opId with different body conflicts
	res, err = s.ApplyAction(ctx, "j", "zerochan", "x", models.ActionRequest{OpID: "op3", Action: models.ActionSeal, FinalSeq: &fs}, nil)
	if err != nil || !res.Response.Replayed {
		t.Fatalf("replay seal: %v", err)
	}
	if _, err := s.ApplyAction(ctx, "j", "zerochan", "zzz", models.ActionRequest{OpID: "op3", Action: models.ActionPause}, nil); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("opId reuse: %v", err)
	}
	if _, err := s.AppendChunk(ctx, store.Chunk{JobID: "j", Site: "zerochan", Seq: 3, Digest: "h3"}); !errors.Is(err, store.ErrSealed) {
		t.Fatalf("append after seal: %v", err)
	}
	j, _ := s.GetJob(ctx, "j", "zerochan")
	if j.Works != 3 || j.Counts.Accepted != 3 || j.Counts.Queued != 3 {
		t.Fatalf("counts: %+v", j)
	}
}

func TestRepairAfterSealAndIdleRules(t *testing.T) {
	s, _ := newStore(t)
	ctx := context.Background()
	s.CreateJob(ctx, job("j", models.KindSingle))
	s.AppendChunk(ctx, store.Chunk{JobID: "j", Site: "zerochan", Seq: 0, Digest: "h", Works: []store.WorkRow{{WorkID: "1", Facts: []byte(`{}`)}}, Outputs: []models.Output{out("1", "Miku/1.png")}})
	zero := 0
	if _, err := s.ApplyAction(ctx, "j", "zerochan", "s", models.ActionRequest{OpID: "seal", Action: models.ActionSeal, FinalSeq: &zero}, nil); err != nil {
		t.Fatal(err)
	}
	busy, _ := s.HasRunnableWork(ctx)
	if !busy {
		t.Fatal("queued output must keep daemon awake")
	}
	outs, _ := s.JobOutputs(ctx, "j")
	o := outs[0]
	if err := s.MarkState(ctx, o.ID, models.StateNeedsBrowser, "404 on inferred url", 0, 1); err != nil {
		t.Fatal(err)
	}
	if busy, _ := s.HasRunnableWork(ctx); busy {
		t.Fatal("needs_browser-only job must not block idle shutdown")
	}
	j, _ := s.GetJob(ctx, "j", "zerochan")
	if j.Status != models.JobDone || len(j.Repairs) != 1 || j.Repairs[0].OutputID != o.ID {
		t.Fatalf("repairs: %+v", j)
	}
	rep := &store.RepairUpdate{URL: "https://static.zerochan.net/full/1/1/1.jpg", Ext: "jpg", RelPath: "Miku/1.jpg"}
	if _, err := s.ApplyAction(ctx, "j", "zerochan", "r", models.ActionRequest{OpID: "rep", Action: models.ActionRepair, OutputID: o.ID}, rep); err != nil {
		t.Fatalf("repair after seal: %v", err)
	}
	o2, _ := s.GetOutput(ctx, o.ID)
	if o2.State != models.StateQueued || o2.Ext != "jpg" || o2.RelPath != "Miku/1.jpg" || o2.Inferred {
		t.Fatalf("repaired: %+v", o2)
	}
	// repair of a non-needs_browser output is refused
	if _, err := s.ApplyAction(ctx, "j", "zerochan", "r2", models.ActionRequest{OpID: "rep2", Action: models.ActionRepair, OutputID: o.ID}, rep); !errors.Is(err, store.ErrInvalidState) {
		t.Fatalf("double repair: %v", err)
	}
	// paused jobs do not keep the daemon awake
	if _, err := s.ApplyAction(ctx, "j", "zerochan", "p", models.ActionRequest{OpID: "pause", Action: models.ActionPause}, nil); err != nil {
		t.Fatal(err)
	}
	if busy, _ := s.HasRunnableWork(ctx); busy {
		t.Fatal("paused job must not block idle shutdown")
	}
	if o, _ := s.Claim(ctx, "zerochan", true, func(string, int64) string { return "t" }); o != nil {
		t.Fatal("claimed from paused job")
	}
	s.ApplyAction(ctx, "j", "zerochan", "q", models.ActionRequest{OpID: "resume", Action: models.ActionResume}, nil)
	c, err := s.Claim(ctx, "zerochan", true, func(rel string, id int64) string { return rel + ".part" })
	if err != nil || c == nil || c.TempPath != "Miku/1.jpg.part" {
		t.Fatalf("claim: %v %+v", err, c)
	}
	if err := s.MarkSaved(ctx, c, 10, "abc"); err != nil {
		t.Fatal(err)
	}
	if busy, _ := s.HasRunnableWork(ctx); busy {
		t.Fatal("terminal job keeps daemon awake")
	}
	// plan: same path → skip; same work in another folder → elsewhere (folder scope) / skip (work scope)
	st, _ := s.Plan(ctx, "zerochan", models.SkipFolder, []models.Output{out("1", "miku/1.JPG"), {WorkID: "1", Role: models.RoleMedia, RelPath: "Other/1.jpg"}, out("9", "Miku/9.png")})
	if st[0] != "skip" || st[1] != "elsewhere" || st[2] != "new" {
		t.Fatalf("plan folder: %v", st)
	}
	st, _ = s.Plan(ctx, "zerochan", models.SkipWork, []models.Output{{WorkID: "1", Role: models.RoleMedia, RelPath: "Other/1.jpg"}})
	if st[0] != "skip" {
		t.Fatalf("plan work: %v", st)
	}
}

func TestUnsealedCollectingKeepsAwakeUntilStale(t *testing.T) {
	s, now := newStore(t)
	ctx := context.Background()
	s.CreateJob(ctx, job("c", models.KindCollection))
	if busy, _ := s.HasRunnableWork(ctx); !busy {
		t.Fatal("active collecting job must keep daemon awake")
	}
	*now = now.Add(store.CollectingStaleAfter + time.Second)
	if busy, _ := s.HasRunnableWork(ctx); busy {
		t.Fatal("stale collecting job must not keep daemon awake")
	}
}

func TestTokensAndTemplates(t *testing.T) {
	s, _ := newStore(t)
	ctx := context.Background()
	id, err := s.CreateToken(ctx, "pixiv", "chrome", app.HashToken("x"))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.RevokeToken(ctx, id); err != nil {
		t.Fatal(err)
	}
	if err := s.RevokeToken(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatal("double revoke")
	}
	if l, _ := s.Tokens(ctx, true); len(l) != 0 {
		t.Fatal("revoked listed as active")
	}
	if _, ok, _ := s.Template(ctx, "pixiv"); ok {
		t.Fatal("template before put")
	}
	s.PutTemplate(ctx, "pixiv", "{userName}")
	if f, ok, _ := s.Template(ctx, "pixiv"); !ok || f != "{userName}" {
		t.Fatal(f)
	}
}

func TestJobTemplateIsSiteScoped(t *testing.T) {
	s, _ := newStore(t)
	ctx := context.Background()
	if _, _, err := s.CreateJob(ctx, job("11111111-1111-4111-8111-111111111111", models.KindSingle)); err != nil {
		t.Fatal(err)
	}
	if tpl, err := s.JobTemplate(ctx, "11111111-1111-4111-8111-111111111111", "zerochan"); err != nil || tpl != "{character}" {
		t.Fatalf("own site: %q %v", tpl, err)
	}
	if _, err := s.JobTemplate(ctx, "11111111-1111-4111-8111-111111111111", "pixiv"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("cross-site template read: %v", err)
	}
}

func TestSealBoundedFinalSeq(t *testing.T) {
	s, _ := newStore(t)
	ctx := context.Background()
	s.CreateJob(ctx, job("j", models.KindCollection))
	for _, seq := range []int{0, 5} {
		c := store.Chunk{JobID: "j", Site: "zerochan", Seq: seq, Digest: fmt.Sprint("h", seq),
			Works: []store.WorkRow{{WorkID: fmt.Sprint(seq), Facts: []byte(`{}`)}}, Outputs: []models.Output{out(fmt.Sprint(seq), fmt.Sprintf("M/%d.png", seq))}}
		if _, err := s.AppendChunk(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	// beyond the cap: rejected as a bad request before any scan
	huge := store.MaxChunkSeq + 1
	if _, err := s.ApplyAction(ctx, "j", "zerochan", "a", models.ActionRequest{OpID: "a", Action: models.ActionSeal, FinalSeq: &huge}, nil); !errors.Is(err, store.ErrBadRequest) {
		t.Fatalf("over cap: %v", err)
	}
	// at the cap: answered quickly with at most 20 missing seqs listed
	capSeq := store.MaxChunkSeq
	start := time.Now()
	var nce *store.NonContiguousError
	_, err := s.ApplyAction(ctx, "j", "zerochan", "b", models.ActionRequest{OpID: "b", Action: models.ActionSeal, FinalSeq: &capSeq}, nil)
	if !errors.As(err, &nce) || len(nce.Missing) != 20 || nce.Missing[0] != 1 || nce.Missing[3] != 4 || nce.Missing[4] != 6 {
		t.Fatalf("bounded gaps: %v %+v", err, nce)
	}
	if time.Since(start) > 2*time.Second {
		t.Fatalf("seal scan not bounded: %v", time.Since(start))
	}
	fs := 2
	if _, err := s.ApplyAction(ctx, "j", "zerochan", "c", models.ActionRequest{OpID: "c", Action: models.ActionSeal, FinalSeq: &fs}, nil); !errors.As(err, &nce) ||
		len(nce.Missing) != 2 || len(nce.Extra) != 1 || nce.Extra[0] != 5 {
		t.Fatalf("missing+extra: %v %+v", err, nce)
	}
}
