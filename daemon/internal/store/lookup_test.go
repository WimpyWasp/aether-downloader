package store_test

import (
	"context"
	"reflect"
	"strconv"
	"testing"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/store"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

// seeder writes rows directly so each lookup case states its exact history.
type seeder struct {
	t *testing.T
	s *store.Store
	n int
}

func (sd *seeder) exec(q string, args ...any) {
	sd.t.Helper()
	if _, err := sd.s.DB().ExecContext(context.Background(), q, args...); err != nil {
		sd.t.Fatal(err)
	}
}

// job inserts a job holding one work with the given pageCount (0 = none) and
// media outputs for pages.
func (sd *seeder) job(id, site string, createdAt int64, work string, pageCount int, pages ...int) {
	sd.exec(`INSERT INTO jobs(id, site, kind, template, skip_scope, request_digest, created_at, updated_at, activity_at, rev)
		VALUES (?, ?, 'single', '{x}', 'work', 'd', ?, ?, ?, 1)`, id, site, createdAt, createdAt, createdAt)
	facts := `{"workId":"` + work + `","outputs":[]}`
	if pageCount > 0 {
		facts = `{"workId":"` + work + `","outputs":[],"pixiv":{"userId":"1","userName":"u","type":"manga","pageCount":` + strconv.Itoa(pageCount) + `}}`
	}
	sd.exec(`INSERT INTO works(job_id, work_id, facts) VALUES (?, ?, ?)`, id, work, facts)
	for _, p := range pages {
		sd.exec(`INSERT INTO outputs(job_id, site, work_id, role, page, ext, rel_path, state, updated_at)
			VALUES (?, ?, ?, 'media', ?, 'png', ?, 'saved', 0)`, id, site, work, p, id+"/"+work+"_p"+strconv.Itoa(p)+".png")
	}
}

func (sd *seeder) place(site, work, role string, page int, rel string) {
	sd.n++
	if rel == "" {
		rel = "f" + strconv.Itoa(sd.n) + "/" + work + "_p" + strconv.Itoa(page) + ".png"
	}
	sd.exec(`INSERT INTO placements(site, work_id, role, page, rel_path, sha256, length, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, 'x', 1, 0, 0)`, site, work, role, page, rel)
}

func TestLookupWorks(t *testing.T) {
	s, _ := newStore(t)
	sd := &seeder{t: t, s: s}
	const px = "pixiv"

	// sidecar-only: no media placement → absent
	sd.job("j-side", px, 1, "10", 1, 0)
	sd.place(px, "10", models.RoleMeta, 0, "")

	// multi-folder + dupMode copy: same page twice counts once
	sd.job("j-multi", px, 1, "11", 1, 0)
	sd.place(px, "11", models.RoleMedia, 0, "")
	sd.place(px, "11", models.RoleMedia, 0, "")
	sd.place(px, "11", models.RoleMeta, 0, "")

	// multi-page partial (2 of 3) and full (3 of 3)
	sd.job("j-part", px, 1, "12", 3, 0, 1, 2)
	sd.place(px, "12", models.RoleMedia, 0, "")
	sd.place(px, "12", models.RoleMedia, 1, "")
	sd.job("j-full", px, 1, "13", 3, 0, 1, 2)
	for p := range 3 {
		sd.place(px, "13", models.RoleMedia, p, "")
	}

	// newest pageCount wins: the artist removed pages 2 and 3
	sd.job("j-old", px, 1, "14", 4, 0, 1, 2, 3)
	sd.job("j-new", px, 2, "14", 2, 0, 1)
	sd.place(px, "14", models.RoleMedia, 0, "")
	sd.place(px, "14", models.RoleMedia, 1, "")

	// shortened work: an out-of-range old page does not count
	sd.job("j-s-old", px, 1, "15", 3, 0, 1, 2)
	sd.job("j-s-new", px, 2, "15", 2, 0, 1)
	sd.place(px, "15", models.RoleMedia, 0, "")
	sd.place(px, "15", models.RoleMedia, 2, "")

	// same created_at: the later rowid wins
	sd.job("j-tie-a", px, 5, "16", 4)
	sd.job("j-tie-b", px, 5, "16", 1, 0)
	sd.place(px, "16", models.RoleMedia, 0, "")

	// ugoira with and without frames
	sd.job("j-u1", px, 1, "17", 1, 0)
	sd.place(px, "17", models.RoleMedia, 0, "a/17_ugoira.ZIP")
	sd.job("j-u2", px, 1, "18", 1, 0)
	sd.place(px, "18", models.RoleMedia, 0, "a/18_ugoira.zip")
	sd.place(px, "18", models.RoleFrames, 0, "a/18_ugoira_frames.json")

	// placements without a works row: total = max(saved, highest page + 1)
	sd.place(px, "19", models.RoleMedia, 0, "")
	sd.place(px, "19", models.RoleMedia, 3, "")

	// cross-site: same id under zerochan does not leak into pixiv
	sd.job("j-z", "zerochan", 9, "12", 0, 0)
	sd.place("zerochan", "12", models.RoleMedia, 0, "z/12.png")
	sd.place("zerochan", "20", models.RoleMedia, 0, "z/20.png")

	got, err := s.LookupWorks(context.Background(), px, []string{"10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "99"})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]models.WorkStatus{
		"11": {Saved: 1, Total: 1},
		"12": {Saved: 2, Total: 3},
		"13": {Saved: 3, Total: 3},
		"14": {Saved: 2, Total: 2},
		"15": {Saved: 1, Total: 2},
		"16": {Saved: 1, Total: 1},
		"17": {Saved: 1, Total: 1, Incomplete: true},
		"18": {Saved: 1, Total: 1},
		"19": {Saved: 2, Total: 4}, // no job row: highest page bounds the total
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("pixiv lookup:\n got %v\nwant %v", got, want)
	}
	z, err := s.LookupWorks(context.Background(), "zerochan", []string{"12", "20", "13"})
	if err != nil {
		t.Fatal(err)
	}
	if want := (map[string]models.WorkStatus{"12": {Saved: 1, Total: 1}, "20": {Saved: 1, Total: 1}}); !reflect.DeepEqual(z, want) {
		t.Fatalf("zerochan lookup: %v", z)
	}
}
