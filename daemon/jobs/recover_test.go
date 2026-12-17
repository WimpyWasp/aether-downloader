package jobs_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/WimpyWasp/aether-downloader/daemon/database/migrations"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fsx"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/sites"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/store"
	"github.com/WimpyWasp/aether-downloader/daemon/jobs"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

func TestRecoverBothSidesOfPublish(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	db, err := store.OpenDB(filepath.Join(tmp, "aether.db"))
	if err != nil {
		t.Fatal(err)
	}
	if err := migrations.Run(ctx, db); err != nil {
		t.Fatal(err)
	}
	st := store.New(db, &app.Rev{})
	defer st.Close()
	archive := filepath.Join(tmp, "archive")
	os.MkdirAll(archive, 0o755)
	root, _ := os.OpenRoot(archive)
	defer root.Close()
	deps := &app.Deps{Store: st, Root: root, Sites: sites.Default(), Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}

	st.CreateJob(ctx, store.NewJob{ID: "j", Site: "zerochan", Kind: models.KindSingle, Template: "{character}", SkipScope: "folder", RequestDigest: "d"})
	var outs []models.Output
	var works []store.WorkRow
	for _, w := range []string{"1", "2", "3", "4", "5"} {
		works = append(works, store.WorkRow{WorkID: w, Facts: []byte(`{}`)})
		outs = append(outs, models.Output{WorkID: w, Role: models.RoleMedia, URL: "u", Ext: "png", RelPath: "c/" + w + ".png"})
	}
	if _, err := st.AppendChunk(ctx, store.Chunk{JobID: "j", Site: "zerochan", Seq: 0, Digest: "x", Works: works, Outputs: outs}); err != nil {
		t.Fatal(err)
	}
	data := []byte("payload")
	h := sha256.Sum256(data)
	sum := hex.EncodeToString(h[:])
	claimed := map[string]*models.Output{}
	for range 5 {
		o, err := st.Claim(ctx, "zerochan", true, fsx.TempPath)
		if err != nil || o == nil {
			t.Fatal(err)
		}
		claimed[o.WorkID] = o
	}
	// 1: prepared, crashed after link (final matches)          -> adopted
	// 2: prepared, crashed before link (final absent, temp ok) -> published
	// 3: prepared, final has different bytes                   -> unknown
	// 4: prepared, temp lost                                   -> requeued
	// 5: running (crashed mid-download, partial temp)          -> requeued, temp removed
	for _, w := range []string{"1", "2", "3", "4"} {
		o := claimed[w]
		fsx.WriteTemp(root, o.TempPath, data)
		st.MarkPrepared(ctx, o.ID, int64(len(data)), sum)
	}
	os.Link(filepath.Join(archive, "c", ".aether-"+strconv.FormatInt(claimed["1"].ID, 10)+".part"), filepath.Join(archive, "c/1.png"))
	os.WriteFile(filepath.Join(archive, "c/3.png"), []byte("not ours"), 0o644)
	os.Remove(filepath.Join(archive, "c", ".aether-"+strconv.FormatInt(claimed["4"].ID, 10)+".part"))
	fsx.WriteTemp(root, claimed["5"].TempPath, data[:2])

	rep, err := jobs.Recover(ctx, deps)
	if err != nil {
		t.Fatal(err)
	}
	if rep.Adopted != 1 || rep.Published != 1 || rep.Unknown != 1 || rep.Requeued != 2 {
		t.Fatalf("report %+v", rep)
	}
	want := map[string]string{"1": models.StateSaved, "2": models.StateSaved, "3": models.StateUnknown, "4": models.StateQueued, "5": models.StateQueued}
	for w, state := range want {
		o, _ := st.GetOutput(ctx, claimed[w].ID)
		if o.State != state || o.TempPath != "" {
			t.Errorf("work %s: state %s temp %q, want %s", w, o.State, o.TempPath, state)
		}
	}
	if b, _ := os.ReadFile(filepath.Join(archive, "c/3.png")); string(b) != "not ours" {
		t.Fatal("conflicting final modified")
	}
	entries, _ := os.ReadDir(filepath.Join(archive, "c"))
	for _, e := range entries {
		if filepath.Ext(e.Name()) == ".part" {
			t.Errorf("temp left behind: %s", e.Name())
		}
	}
	// placements were recorded for adopted/published outputs
	if p, err := st.PlacementAt(ctx, "c/2.png"); err != nil || p.SHA256 != sum {
		t.Fatalf("placement: %v", err)
	}
}
