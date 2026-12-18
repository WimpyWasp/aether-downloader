package bootstrap_test

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/bootstrap"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/config"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fetch/fetchtest"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

// readLogs concatenates every <prefix>-*.log in the data dir's log folder.
func readLogs(t *testing.T, dataDir, prefix string) (string, []string) {
	t.Helper()
	dir := config.LogDir(dataDir)
	ents, _ := os.ReadDir(dir)
	var names []string
	for _, e := range ents {
		if strings.HasPrefix(e.Name(), prefix+"-") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	var b strings.Builder
	for _, n := range names {
		x, _ := os.ReadFile(filepath.Join(dir, n))
		b.Write(x)
	}
	return b.String(), names
}

func TestFileLogs(t *testing.T) {
	c := &cdn{referers: map[string]string{}, hits: map[string]int{}}
	srv, fo := fetchtest.NewCDN(c)
	defer srv.Close()
	h := startWith(t, "0", fo, "", "", func(o *bootstrap.Options) {
		o.FileLogs = true
		o.Config.VerboseLog = true
	})
	h.pair()

	// job A: one output saved, one refused by the CDN (404, not inferred)
	const jobA, jobB = "44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555"
	single := mustJSON(models.JobRequest{Site: "zerochan", Kind: models.KindSingle})
	h.req("PUT", "/v1/jobs/"+jobA, h.zTok, single)
	chunk := mustJSON(models.ChunkRequest{Works: []models.WorkFacts{
		zerochanWork("101", "https://static.zerochan.net/full/12/34/101.webp", false),
		zerochanWork("999", "https://static.zerochan.net/full/12/34/999.webp", false),
	}})
	if r := h.req("PUT", "/v1/jobs/"+jobA+"/chunks/0", h.zTok, chunk); r.code != 200 {
		t.Fatalf("chunk A: %d %s", r.code, r.body)
	}
	zero := 0
	h.req("POST", "/v1/jobs/"+jobA+"/actions", h.zTok, mustJSON(models.ActionRequest{OpID: "sa", Action: "seal", FinalSeq: &zero}))
	h.waitJob(h.zTok, jobA, func(j models.Job) bool { return j.Status == models.JobDone })

	// job B: the same work again is all skipped and finishes on seal
	h.req("PUT", "/v1/jobs/"+jobB, h.zTok, single)
	chunkB := mustJSON(models.ChunkRequest{Works: []models.WorkFacts{zerochanWork("101", "https://static.zerochan.net/full/12/34/101.webp", false)}})
	if r := h.req("PUT", "/v1/jobs/"+jobB+"/chunks/0", h.zTok, chunkB); r.code != 200 || r.json["skipped"] != r.json["outputs"] {
		t.Fatalf("chunk B: %d %s", r.code, r.body)
	}
	h.req("POST", "/v1/jobs/"+jobB+"/actions", h.zTok, mustJSON(models.ActionRequest{OpID: "sb", Action: "seal", FinalSeq: &zero}))
	h.waitJob(h.zTok, jobB, func(j models.Job) bool { return j.Status == models.JobDone })

	// an authenticated refusal and an unauthenticated one
	bad := mustJSON(models.ChunkRequest{Works: []models.WorkFacts{zerochanWork("102", "https://evil.example/102.png?k=SECRETQ", false)}})
	if r := h.req("PUT", "/v1/jobs/"+jobB+"/chunks/1", h.zTok, bad); r.code != 403 {
		t.Fatalf("bad url: %d %s", r.code, r.body)
	}
	h.req("GET", "/v1/ping", "aet_not_a_token", "")
	h.stop()

	errs, _ := readLogs(t, h.dataDir, "errors")
	verbose, vnames := readLogs(t, h.dataDir, "verbose")
	for _, want := range []string{`"msg":"output failed"`, `"cdnStatus":404`, `"workId":"999"`,
		`"msg":"request refused"`, `"code":"url_not_allowed"`, `"msg":"unauthenticated requests refused"`} {
		if !strings.Contains(errs, want) {
			t.Errorf("error log lacks %s:\n%s", want, errs)
		}
	}
	for _, bad := range []string{"job finished", "output saved", `"msg":"serving"`, "SECRETQ", h.zTok, h.admin, "aet_not_a_token"} {
		if strings.Contains(errs, bad) || strings.Contains(verbose, bad) && bad != "job finished" && bad != "output saved" && bad != `"msg":"serving"` {
			t.Errorf("log holds %q", bad)
		}
	}
	if n := strings.Count(verbose, `"msg":"job finished"`); n != 2 {
		t.Fatalf("want 2 job summaries, got %d:\n%s", n, verbose)
	}
	for _, line := range strings.Split(verbose, "\n") {
		if strings.Contains(line, `"msg":"job finished"`) && strings.Contains(line, jobB) &&
			(!strings.Contains(line, `"outputs":1`) || !strings.Contains(line, `"skipped":1`) || strings.Contains(line, `"saved"`)) {
			t.Errorf("all-skipped summary: %s", line)
		}
	}
	for _, want := range []string{`"msg":"output saved"`, `"msg":"output failed"`, `"msg":"serving"`} {
		if !strings.Contains(verbose, want) {
			t.Errorf("verbose log lacks %s", want)
		}
	}
	// The files were closed after the last line, before the lock went.
	if !strings.HasSuffix(strings.TrimSpace(verbose), `"msg":"stopped"}`) || len(vnames) != 1 {
		t.Errorf("verbose log does not end with stopped (%v):\n%s", vnames, verbose)
	}
}

type fileState struct {
	size int64
	mod  time.Time
}

func logSnapshot(t *testing.T, dataDir string) map[string]fileState {
	t.Helper()
	out := map[string]fileState{}
	ents, _ := os.ReadDir(config.LogDir(dataDir))
	for _, e := range ents {
		info, _ := e.Info()
		out[e.Name()] = fileState{info.Size(), info.ModTime()}
	}
	return out
}

// A wake against a running daemon exits without opening, rotating or
// pruning any log file: only the lock holder owns them.
func TestWakeAgainstRunningDaemonLeavesLogsAlone(t *testing.T) {
	srv, fo := fetchtest.NewCDN(c404{})
	defer srv.Close()
	h := startWith(t, "0", fo, "", "", func(o *bootstrap.Options) { o.FileLogs = true })
	dir := config.LogDir(h.dataDir)
	// old backups and an over-age segment that a pruning wake would touch
	for _, n := range []string{"aetherd.log", "aetherd.log.1", "aetherd.log.2", "aetherd.log.3", "errors-20200101-000000.log"} {
		os.WriteFile(filepath.Join(dir, n), []byte(strings.Repeat("x", 100)), 0o600)
		old := time.Now().Add(-90 * 24 * time.Hour)
		os.Chtimes(filepath.Join(dir, n), old, old)
	}
	before := logSnapshot(t, h.dataDir)
	for i := 0; i < 3; i++ {
		_, err := bootstrap.Start(context.Background(), bootstrap.Options{
			Version: "test", DataDir: h.dataDir, Config: h.a.Deps.Config, Addr: h.a.Addr(), FileLogs: true,
			LockName: `Local\AetherTest-` + t.Name(),
		})
		if !errors.Is(err, bootstrap.ErrAlreadyRunning) {
			t.Fatalf("second start: %v", err)
		}
	}
	after := logSnapshot(t, h.dataDir)
	if len(after) != len(before) {
		t.Fatalf("log files changed: %v -> %v", before, after)
	}
	for n, st := range before {
		if after[n] != st {
			t.Errorf("%s changed: %+v -> %+v", n, st, after[n])
		}
	}
}

type c404 struct{}

func (c404) ServeHTTP(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNotFound) }
