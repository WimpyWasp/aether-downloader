package bootstrap_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pelletier/go-toml/v2"

	"github.com/WimpyWasp/aether-downloader/daemon/bootstrap"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/config"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fetch"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fetch/fetchtest"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/lock"
	"github.com/WimpyWasp/aether-downloader/daemon/jobs"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

var (
	pngBytes  = append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte("p"), 3000)...)
	jpgBytes  = append([]byte{0xFF, 0xD8, 0xFF, 0xE0}, bytes.Repeat([]byte("j"), 3000)...)
	webpBytes = append([]byte("RIFF\x00\x00\x00\x00WEBPVP8 "), bytes.Repeat([]byte("w"), 3000)...)
	zipBytes  = append([]byte("PK\x03\x04"), bytes.Repeat([]byte("z"), 5000)...)
)

// cdn is a mock of i.pximg.net + static.zerochan.net.
type cdn struct {
	mu       sync.Mutex
	referers map[string]string
	hits     map[string]int
	once429  map[string]bool
	// onceStall: the first hit sends a partial body, then goes silent.
	onceStall map[string]bool
}

func (c *cdn) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	c.hits[r.Host+r.URL.Path]++
	c.referers[r.Host+r.URL.Path] = r.Header.Get("Referer")
	first429 := c.once429[r.URL.Path] && c.hits[r.Host+r.URL.Path] == 1
	firstStall := c.onceStall[r.URL.Path] && c.hits[r.Host+r.URL.Path] == 1
	c.mu.Unlock()
	if firstStall {
		w.Header().Set("Content-Length", "100000")
		w.Write(webpBytes[:1000])
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		return
	}
	if first429 {
		w.Header().Set("Retry-After", "0")
		w.WriteHeader(http.StatusTooManyRequests)
		return
	}
	host := strings.Split(r.Host, ":")[0]
	body := map[string][]byte{
		"static.zerochan.net/Hatsune.Miku.full.100.jpg":                              jpgBytes,
		"static.zerochan.net/full/12/34/101.webp":                                    webpBytes,
		"i.pximg.net/img-original/img/2024/01/02/03/04/05/200_p0.png":                pngBytes,
		"i.pximg.net/img-original/img/2024/01/02/03/04/05/200_p1.jpg":                jpgBytes,
		"i.pximg.net/img-zip-ugoira/img/2024/01/02/03/04/05/201_ugoira1920x1080.zip": zipBytes,
	}[host+r.URL.Path]
	if body == nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	w.Write(body)
}

type harness struct {
	t       *testing.T
	a       *bootstrap.App
	archive string
	dataDir string
	zTok    string
	pTok    string
	admin   string
	cdn     *cdn
	cancel  context.CancelFunc
	done    chan error
	stopped bool
}

func start(t *testing.T, idle string, fo fetch.Options, addr string, dataDir string) *harness {
	t.Helper()
	return startWith(t, idle, fo, addr, dataDir, nil)
}

// startWith is start with a hook that adjusts the options (config and
// logging) before Start.
func startWith(t *testing.T, idle string, fo fetch.Options, addr string, dataDir string, mod func(*bootstrap.Options)) *harness {
	t.Helper()
	if dataDir == "" {
		dataDir = t.TempDir()
	}
	archive := filepath.Join(dataDir, "archive")
	cfg := config.Default()
	cfg.ArchiveRoot = archive
	cfg.IdleTimeout = idle
	if err := config.Save(dataDir, cfg); err != nil {
		t.Fatal(err)
	}
	cfg, _ = config.Load(dataDir)
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	ctx, cancel := context.WithCancel(context.Background())
	opts := bootstrap.Options{
		Version: "test", DataDir: dataDir, Config: cfg, Addr: addr,
		Logger:   slog.New(slog.NewTextHandler(io.Discard, nil)),
		Fetch:    fo,
		LockName: `Local\AetherTest-` + t.Name(),
		IdleTick: 50 * time.Millisecond,
		Scheduler: jobs.Options{
			Backoff: []time.Duration{30 * time.Millisecond, 60 * time.Millisecond, 90 * time.Millisecond},
			Jitter:  func(d time.Duration) time.Duration { return d },
			Tick:    20 * time.Millisecond,
			Spacing: map[string]time.Duration{"zerochan": 20 * time.Millisecond},
		},
	}
	if mod != nil {
		mod(&opts)
	}
	a, err := bootstrap.Start(ctx, opts)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	h := &harness{t: t, a: a, archive: archive, dataDir: dataDir, cancel: cancel, done: make(chan error, 1)}
	go func() { h.done <- a.Wait(ctx) }()
	t.Cleanup(h.stop)
	deadline := time.Now().Add(5 * time.Second)
	for !a.Deps.Life.Ready() {
		if time.Now().After(deadline) {
			t.Fatal("daemon never became ready")
		}
		time.Sleep(5 * time.Millisecond)
	}
	adm, _ := os.ReadFile(config.AdminTokenPath(dataDir))
	h.admin = strings.TrimSpace(string(adm))
	return h
}

func (h *harness) stop() {
	if h.stopped {
		return
	}
	h.stopped = true
	h.cancel()
	select {
	case <-h.done:
	case <-time.After(10 * time.Second):
		h.t.Error("daemon did not stop")
	}
}

// pair creates site tokens the way `aetherd token create` does (SQLite +
// admin reload-tokens), exercising the admin channel.
func (h *harness) pair() {
	ctx := context.Background()
	h.zTok, h.pTok = app.NewToken(), app.NewToken()
	h.a.Deps.Store.CreateToken(ctx, "zerochan", "test", app.HashToken(h.zTok))
	h.a.Deps.Store.CreateToken(ctx, "pixiv", "test", app.HashToken(h.pTok))
	res := h.req("POST", "/v1/admin/reload-tokens", h.admin, "{}")
	if res.code != 200 {
		h.t.Fatalf("reload-tokens: %d %s", res.code, res.body)
	}
}

type result struct {
	code   int
	header http.Header
	body   string
	json   map[string]any
}

func (h *harness) raw(method, path, tok, body, ctype, host string) result {
	h.t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req, _ := http.NewRequest(method, "http://"+h.a.Addr()+path, rd)
	if host != "" {
		req.Host = host
	}
	if tok != "" {
		req.Header.Set("X-Aether-Token", tok)
	}
	if ctype != "" {
		req.Header.Set("Content-Type", ctype)
	}
	resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
	if err != nil {
		h.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	r := result{code: resp.StatusCode, header: resp.Header, body: string(b)}
	_ = json.Unmarshal(b, &r.json)
	return r
}

func (h *harness) req(method, path, tok, body string) result {
	h.t.Helper()
	ct := ""
	if body != "" {
		ct = "application/json"
	}
	return h.raw(method, path, tok, body, ct, "")
}

func mustJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(b)
}

func (h *harness) waitJob(tok, id string, cond func(models.Job) bool) models.Job {
	h.t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		r := h.req("GET", "/v1/jobs/"+id, tok, "")
		var got struct {
			Job     models.Job      `json:"job"`
			Outputs []models.Output `json:"outputs"`
		}
		json.Unmarshal([]byte(r.body), &got)
		if cond(got.Job) {
			return got.Job
		}
		if time.Now().After(deadline) {
			h.t.Fatalf("job %s never reached condition: %s", id, r.body)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func (h *harness) file(rel string) []byte {
	h.t.Helper()
	b, err := os.ReadFile(filepath.Join(h.archive, filepath.FromSlash(rel)))
	if err != nil {
		h.t.Fatalf("expected file %s: %v", rel, err)
	}
	return b
}

const (
	zJob  = "11111111-1111-4111-8111-111111111111"
	zJob2 = "22222222-2222-4222-8222-222222222222"
	pJob  = "33333333-3333-4333-8333-333333333333"
)

func zerochanWork(id, url string, inferred bool) models.WorkFacts {
	return models.WorkFacts{WorkID: id, Outputs: []models.OutputFacts{{URL: url, Inferred: inferred}},
		Zerochan: &models.ZerochanMeta{Character: "Hatsune Miku", Tags: []string{"Hatsune Miku", "VOCALOID"}}}
}

func TestEndToEnd(t *testing.T) {
	c := &cdn{referers: map[string]string{}, hits: map[string]int{}, once429: map[string]bool{
		"/img-original/img/2024/01/02/03/04/05/200_p1.jpg": true,
	}}
	srv, fo := fetchtest.NewCDN(c)
	defer srv.Close()
	h := start(t, "0", fo, "", "")
	h.pair()

	// ---- ping & capabilities
	r := h.req("GET", "/v1/ping", h.zTok, "")
	if r.code != 200 || r.json["ready"] != true || r.json["incarnation"] != h.a.Deps.Incarnation {
		t.Fatalf("ping: %d %s", r.code, r.body)
	}
	r = h.req("GET", "/v1/capabilities", h.pTok, "")
	if r.code != 200 || r.json["site"] != "pixiv" || r.json["writable"] != true || strings.Contains(r.body, h.archive) {
		t.Fatalf("capabilities: %s", r.body)
	}
	caps, _ := r.json["caps"].(map[string]any)
	if _, leaked := r.json["archiveFS"]; leaked || caps["hardlink"] != h.a.Deps.ArchiveHardlinks || strings.Contains(r.body, "archiveFS") {
		t.Fatalf("capabilities hardlink/archiveFS: %s", r.body)
	}
	r = h.req("GET", "/v1/admin/status", h.admin, "")
	if r.code != 200 || r.json["archiveFS"] != h.a.Deps.ArchiveFS || h.a.Deps.ArchiveFS == "" ||
		r.json["hardlinks"] != h.a.Deps.ArchiveHardlinks || r.json["dupModeEffective"] != "copy" {
		t.Fatalf("admin status archive volume: %s", r.body)
	}

	// ---- Zerochan collection job
	jobBody := mustJSON(models.JobRequest{Site: "zerochan", Kind: models.KindCollection, Source: json.RawMessage(`{"label":"tag: Hatsune Miku"}`)})
	if r = h.req("PUT", "/v1/jobs/"+zJob, h.zTok, jobBody); r.code != 201 {
		t.Fatalf("create: %d %s", r.code, r.body)
	}
	if r = h.req("PUT", "/v1/jobs/"+zJob, h.zTok, jobBody); r.code != 200 || r.json["created"] != false {
		t.Fatalf("idempotent create: %d %s", r.code, r.body)
	}
	r = h.req("PUT", "/v1/jobs/"+zJob2, h.zTok, jobBody)
	if r.code != 409 || r.json["error"] != "collecting_job_exists" || r.json["jobId"] != zJob {
		t.Fatalf("second collector: %d %s", r.code, r.body)
	}

	chunk0 := mustJSON(models.ChunkRequest{Works: []models.WorkFacts{
		zerochanWork("100", "https://static.zerochan.net/Hatsune.Miku.full.100.png", true), // inferred, 404s
	}, Cursor: json.RawMessage(`{"page":1}`)})
	if r = h.req("PUT", "/v1/jobs/"+zJob+"/chunks/0", h.zTok, chunk0); r.code != 200 || r.json["outputs"] != float64(1) {
		t.Fatalf("chunk0: %d %s", r.code, r.body)
	}
	if r = h.req("PUT", "/v1/jobs/"+zJob+"/chunks/0", h.zTok, chunk0); r.code != 200 || r.json["replayed"] != true {
		t.Fatalf("chunk0 replay: %d %s", r.code, r.body)
	}
	r = h.req("GET", "/v1/jobs/"+zJob+"?summary=1", h.zTok, "")
	if r.code != 200 || r.json["outputs"] != nil || !strings.Contains(r.body, `"nextSeq":1`) {
		t.Fatalf("recovery summary after replay: %d %s", r.code, r.body)
	}
	chunk1 := mustJSON(models.ChunkRequest{Works: []models.WorkFacts{
		zerochanWork("101", "https://static.zerochan.net/full/12/34/101.webp", false),
	}})
	if r = h.req("PUT", "/v1/jobs/"+zJob+"/chunks/0", h.zTok, chunk1); r.code != 409 || r.json["error"] != "digest_mismatch" {
		t.Fatalf("seq reuse with other payload: %d %s", r.code, r.body)
	}
	seal := func(opID string, final int) result {
		return h.req("POST", "/v1/jobs/"+zJob+"/actions", h.zTok, mustJSON(models.ActionRequest{OpID: opID, Action: "seal", FinalSeq: &final}))
	}
	if r = seal("seal-early", 1); r.code != 409 || r.json["error"] != "non_contiguous" {
		t.Fatalf("seal with missing chunk: %d %s", r.code, r.body)
	}
	if r = h.req("PUT", "/v1/jobs/"+zJob+"/chunks/1", h.zTok, chunk1); r.code != 200 {
		t.Fatalf("chunk1: %d %s", r.code, r.body)
	}
	if r = seal("seal-1", 1); r.code != 200 {
		t.Fatalf("seal: %d %s", r.code, r.body)
	}
	j := h.waitJob(h.zTok, zJob, func(j models.Job) bool { return j.Counts.Saved == 1 && j.Counts.NeedsBrowser == 1 })
	if j.Status != models.JobDone || len(j.Repairs) != 1 || j.Repairs[0].WorkID != "100" || j.Works != 2 {
		t.Fatalf("after first pass: %+v", j)
	}
	// browser resolves the real original (jpg) and repairs after seal
	rep := models.ActionRequest{OpID: "repair-1", Action: "repair", OutputID: j.Repairs[0].OutputID, URL: "https://static.zerochan.net/Hatsune.Miku.full.100.jpg"}
	if r = h.req("POST", "/v1/jobs/"+zJob+"/actions", h.zTok, mustJSON(rep)); r.code != 200 {
		t.Fatalf("repair: %d %s", r.code, r.body)
	}
	h.waitJob(h.zTok, zJob, func(j models.Job) bool { return j.Counts.Saved == 2 && j.Status == models.JobDone })
	if !bytes.Equal(h.file("zerochan/Hatsune Miku/Hatsune.Miku.full.100.jpg"), jpgBytes) || !bytes.Equal(h.file("zerochan/Hatsune Miku/101.webp"), webpBytes) {
		t.Fatal("zerochan files")
	}
	if ref := c.referers["static.zerochan.net/Hatsune.Miku.full.100.jpg"]; ref != "" {
		t.Fatalf("zerochan got referer %q", ref)
	}

	// plan: already-saved work is skipped
	plan := mustJSON(models.PlanRequest{Works: []models.WorkFacts{zerochanWork("101", "https://static.zerochan.net/full/12/34/101.webp", false)}})
	if r = h.req("POST", "/v1/plan", h.zTok, plan); r.code != 200 || r.json["skip"] != float64(1) {
		t.Fatalf("plan: %d %s", r.code, r.body)
	}

	// ---- Pixiv multi-page + ugoira job
	pjob := mustJSON(models.JobRequest{Site: "pixiv", Kind: models.KindSingle})
	if r = h.req("PUT", "/v1/jobs/"+pJob, h.pTok, pjob); r.code != 201 {
		t.Fatalf("pixiv create: %d %s", r.code, r.body)
	}
	pc := mustJSON(models.ChunkRequest{Works: []models.WorkFacts{
		{WorkID: "200", Title: "Title", Outputs: []models.OutputFacts{
			{Page: 0, URL: "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/200_p0.png"},
			{Page: 1, URL: "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/200_p1.jpg"},
		}, Pixiv: &models.PixivMeta{UserID: "5", UserName: "artist", Type: "manga", PageCount: 2,
			Tags: []string{"オリジナル"}, TagsTranslated: []string{"original"}, Description: "hello<br>world", CreateDate: "2024-01-02"}},
		{WorkID: "201", Title: "Anim", Outputs: []models.OutputFacts{
			{Page: 0, URL: "https://i.pximg.net/img-zip-ugoira/img/2024/01/02/03/04/05/201_ugoira1920x1080.zip"},
		}, Pixiv: &models.PixivMeta{UserID: "5", UserName: "artist", Type: "ugoira", PageCount: 1,
			Ugoira: &models.UgoiraFrames{MimeType: "image/jpeg", Frames: []models.UgoiraFrame{{File: "000000.jpg", Delay: 40}, {File: "000001.jpg", Delay: 120}}}}},
	}})
	if r = h.req("PUT", "/v1/jobs/"+pJob+"/chunks/0", h.pTok, pc); r.code != 200 || r.json["outputs"] != float64(6) {
		t.Fatalf("pixiv chunk: %d %s", r.code, r.body)
	}
	zero := 0
	if r = h.req("POST", "/v1/jobs/"+pJob+"/actions", h.pTok, mustJSON(models.ActionRequest{OpID: "s", Action: "seal", FinalSeq: &zero})); r.code != 200 {
		t.Fatalf("pixiv seal: %d %s", r.code, r.body)
	}
	pj := h.waitJob(h.pTok, pJob, func(j models.Job) bool { return j.Status == models.JobDone })
	if pj.Counts.Saved != 6 {
		t.Fatalf("pixiv counts: %+v", pj.Counts)
	}
	if !bytes.Equal(h.file("pixiv/artist-5/200-Title/200_p0.png"), pngBytes) || !bytes.Equal(h.file("pixiv/artist-5/200-Title/200_p1.jpg"), jpgBytes) ||
		!bytes.Equal(h.file("pixiv/artist-5/201-Anim/201_ugoira.zip"), zipBytes) {
		t.Fatal("pixiv media")
	}
	var meta map[string]any
	if err := toml.Unmarshal(h.file("pixiv/artist-5/200-Title/200-meta.toml"), &meta); err != nil {
		t.Fatal(err)
	}
	if tags, ok := meta["tags"].([]any); !ok || tags[0] != "オリジナル" || meta["description"] != "hello\nworld" {
		t.Fatalf("meta root keys: %#v", meta)
	}
	var frames models.UgoiraFrames
	if err := json.Unmarshal(h.file("pixiv/artist-5/201-Anim/201_ugoira_frames.json"), &frames); err != nil || len(frames.Frames) != 2 {
		t.Fatalf("frames: %v %+v", err, frames)
	}
	c.mu.Lock()
	if ref := c.referers["i.pximg.net/img-original/img/2024/01/02/03/04/05/200_p0.png"]; ref != "https://www.pixiv.net/" {
		t.Errorf("pixiv referer %q", ref)
	}
	if n := c.hits["i.pximg.net/img-original/img/2024/01/02/03/04/05/200_p1.jpg"]; n != 2 {
		t.Errorf("429 retry: %d hits", n)
	}
	c.mu.Unlock()

	// ---- revision poll
	r = h.req("GET", "/v1/jobs?since=0", h.pTok, "")
	cur := r.json["rev"].(float64)
	if r.code != 200 || len(r.json["jobs"].([]any)) != 1 {
		t.Fatalf("poll: %s", r.body)
	}
	r = h.req("GET", fmt.Sprintf("/v1/jobs?since=%d", int64(cur)), h.pTok, "")
	if len(r.json["jobs"].([]any)) != 0 {
		t.Fatalf("poll since current: %s", r.body)
	}
	// filesystem holds no daemon temps
	filepath.Walk(h.archive, func(p string, info os.FileInfo, err error) error {
		if err == nil && strings.HasSuffix(p, ".part") {
			t.Errorf("leftover temp %s", p)
		}
		return nil
	})
}

func TestSecurityOverHTTP(t *testing.T) {
	srv, fo := fetchtest.NewCDN(http.NotFoundHandler())
	defer srv.Close()
	h := start(t, "0", fo, "", "")
	h.pair()

	// DNS rebinding: any Host but the literal loopback address
	if r := h.raw("GET", "/v1/ping", h.zTok, "", "", "localhost:"+strings.Split(h.a.Addr(), ":")[1]); r.code != 421 {
		t.Fatalf("rebinding: %d", r.code)
	}
	if r := h.raw("GET", "/v1/ping", h.zTok, "", "", "attacker.example"); r.code != 421 {
		t.Fatalf("rebinding 2: %d", r.code)
	}
	// preflight
	if r := h.raw("OPTIONS", "/v1/jobs/"+zJob, "", "", "", ""); r.code != 403 || r.header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("OPTIONS: %d %v", r.code, r.header)
	}
	// missing and bad tokens: empty 401, no Server header
	for _, tok := range []string{"", "aet_wrong"} {
		r := h.req("GET", "/v1/capabilities", tok, "")
		if r.code != 401 || r.body != "" || r.header.Get("Server") != "" {
			t.Fatalf("token %q: %d %q %v", tok, r.code, r.body, r.header)
		}
	}
	// site token on admin channel, admin token on site API
	if r := h.req("GET", "/v1/admin/status", h.zTok, ""); r.code != 401 {
		t.Fatalf("site token on admin: %d", r.code)
	}
	if r := h.req("POST", "/v1/admin/stop", h.pTok, "{}"); r.code != 401 {
		t.Fatalf("site token stop: %d", r.code)
	}
	if r := h.req("GET", "/v1/jobs", h.admin, ""); r.code != 401 {
		t.Fatalf("admin token on site API: %d", r.code)
	}
	// JSONOnly
	body := mustJSON(models.JobRequest{Site: "zerochan", Kind: models.KindSingle})
	if r := h.raw("PUT", "/v1/jobs/"+zJob, h.zTok, body, "text/plain", ""); r.code != 415 {
		t.Fatalf("text/plain: %d", r.code)
	}
	if r := h.raw("PUT", "/v1/jobs/"+zJob, h.zTok, strings.Repeat(" ", 300<<10)+body, "application/json", ""); r.code != 413 {
		t.Fatalf("oversize: %d", r.code)
	}
	// cross-site: jobs
	if r := h.req("PUT", "/v1/jobs/"+zJob, h.pTok, body); r.code != 403 {
		t.Fatalf("pixiv token creating zerochan job: %d %s", r.code, r.body)
	}
	if r := h.req("PUT", "/v1/jobs/"+zJob, h.zTok, body); r.code != 201 {
		t.Fatalf("create: %d %s", r.code, r.body)
	}
	if r := h.req("GET", "/v1/jobs/"+zJob, h.pTok, ""); r.code != 404 {
		t.Fatalf("pixiv reading zerochan job: %d", r.code)
	}
	if r := h.req("GET", "/v1/jobs?since=0", h.pTok, ""); len(r.json["jobs"].([]any)) != 0 {
		t.Fatalf("pixiv listing sees zerochan jobs: %s", r.body)
	}
	if r := h.req("PUT", "/v1/jobs/"+zJob+"/chunks/0", h.pTok, mustJSON(models.ChunkRequest{Works: []models.WorkFacts{
		{WorkID: "1", Outputs: []models.OutputFacts{{URL: "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/1_p0.png"}}, Pixiv: &models.PixivMeta{UserID: "1", Type: "illustration"}}}})); r.code != 404 {
		t.Fatalf("pixiv chunk into zerochan job: %d %s", r.code, r.body)
	}
	if r := h.req("POST", "/v1/jobs/"+zJob+"/actions", h.pTok, mustJSON(models.ActionRequest{OpID: "x", Action: "cancel"})); r.code != 404 {
		t.Fatalf("pixiv action on zerochan job: %d", r.code)
	}
	// cross-site: CDN descriptors (pixiv URL in a zerochan job)
	r := h.req("PUT", "/v1/jobs/"+zJob+"/chunks/0", h.zTok, mustJSON(models.ChunkRequest{Works: []models.WorkFacts{
		{WorkID: "1", Outputs: []models.OutputFacts{{URL: "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/1_p0.png"}}}}}))
	if r.code != 403 || r.json["error"] != "url_not_allowed" {
		t.Fatalf("cross-site CDN descriptor: %d %s", r.code, r.body)
	}
	// arbitrary/SSRF URL
	r = h.req("PUT", "/v1/jobs/"+zJob+"/chunks/0", h.zTok, mustJSON(models.ChunkRequest{Works: []models.WorkFacts{
		{WorkID: "1", Outputs: []models.OutputFacts{{URL: "https://169.254.169.254/latest/meta-data"}}}}}))
	if r.code != 403 {
		t.Fatalf("ssrf descriptor: %d %s", r.code, r.body)
	}
	// cross-site: templates
	if r := h.req("PUT", "/v1/settings/templates", h.pTok, `{"site":"zerochan","folder":"{character}"}`); r.code != 403 {
		t.Fatalf("pixiv token writing zerochan template: %d", r.code)
	}
	if r := h.req("GET", "/v1/settings/templates?site=zerochan", h.pTok, ""); r.code != 403 {
		t.Fatalf("pixiv token reading zerochan template: %d", r.code)
	}
	for _, bad := range []string{`{"folder":"../{title}"}`, `{"folder":"C:/x/{title}"}`, `{"folder":"{title}:ads"}`, `{"folder":"CON/{title}"}`, `{"folder":"{bogus}"}`} {
		if r := h.req("PUT", "/v1/settings/templates", h.pTok, bad); r.code != 422 {
			t.Fatalf("template %s: %d", bad, r.code)
		}
	}
	if r := h.req("PUT", "/v1/settings/templates", h.pTok, `{"folder":"{userName}/{workId}"}`); r.code != 200 || r.json["template"].(map[string]any)["folder"] != "{userName}/{workId}" {
		t.Fatalf("valid template: %d %s", r.code, r.body)
	}
	// unknown fields rejected
	if r := h.req("PUT", "/v1/settings/templates", h.pTok, `{"folder":"{userName}","archiveRoot":"C:/"}`); r.code != 400 {
		t.Fatalf("unknown field: %d", r.code)
	}
}

func TestIdleShutdownAndRewake(t *testing.T) {
	srv, fo := fetchtest.NewCDN(http.NotFoundHandler())
	defer srv.Close()
	h := start(t, "300ms", fo, "", "")
	h.pair()
	addr := h.a.Addr()
	// a paused job and a needs_browser-only state must not keep it awake
	r := h.req("PUT", "/v1/jobs/"+zJob, h.zTok, mustJSON(models.JobRequest{Site: "zerochan", Kind: models.KindSingle}))
	if r.code != 201 {
		t.Fatal(r.body)
	}
	h.req("POST", "/v1/jobs/"+zJob+"/actions", h.zTok, mustJSON(models.ActionRequest{OpID: "p", Action: "pause"}))
	// passive polling does not count as activity
	stopPoll := make(chan struct{})
	var polls atomic.Int32
	go func() {
		for {
			select {
			case <-stopPoll:
				return
			case <-time.After(50 * time.Millisecond):
				req, _ := http.NewRequest("GET", "http://"+addr+"/v1/jobs?since=0", nil)
				req.Header.Set("X-Aether-Token", h.zTok)
				if resp, err := http.DefaultClient.Do(req); err == nil {
					resp.Body.Close()
					polls.Add(1)
				}
			}
		}
	}()
	select {
	case err := <-h.done:
		if err != nil {
			t.Fatalf("idle shutdown error: %v", err)
		}
		h.done <- nil
	case <-time.After(5 * time.Second):
		t.Fatal("daemon did not idle-exit")
	}
	close(stopPoll)
	if polls.Load() == 0 {
		t.Fatal("poller never ran")
	}
	// listener closed, lock released
	if _, err := net.DialTimeout("tcp4", addr, 200*time.Millisecond); err == nil {
		t.Fatal("still listening after idle exit")
	}
	l, err := lock.TryAcquire(`Local\AetherTest-`+t.Name(), config.LockPath(h.dataDir))
	if err != nil {
		t.Fatalf("lock not released: %v", err)
	}
	l.Release()
	// wake again on the same port right away (no TIME_WAIT/exclusive-bind stall)
	h2 := start(t, "0", fo, addr, h.dataDir)
	if h2.a.Addr() != addr {
		t.Fatalf("rebound to %s, want %s", h2.a.Addr(), addr)
	}
	h2.zTok = h.zTok
	if r := h2.req("GET", "/v1/ping", h.zTok, ""); r.code != 200 || r.json["incarnation"] == h.a.Deps.Incarnation {
		t.Fatalf("re-wake ping: %d %s", r.code, r.body)
	}
	// the paused job survived the restart
	if r := h2.req("GET", "/v1/jobs/"+zJob, h.zTok, ""); r.code != 200 || !strings.Contains(r.body, `"paused":true`) {
		t.Fatalf("job after restart: %s", r.body)
	}
	// a second instance on the same data dir reports already-running
	_, err = bootstrap.Start(context.Background(), bootstrap.Options{DataDir: h.dataDir, Addr: addr, LockName: `Local\AetherTest-` + t.Name(),
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	if err != bootstrap.ErrAlreadyRunning {
		t.Fatalf("second instance: %v", err)
	}
}

func TestDrainingRejectsNewWork(t *testing.T) {
	srv, fo := fetchtest.NewCDN(http.NotFoundHandler())
	defer srv.Close()
	dataDir := t.TempDir()
	cfg := config.Default()
	cfg.ArchiveRoot = filepath.Join(dataDir, "archive")
	a, err := bootstrap.Start(context.Background(), bootstrap.Options{DataDir: dataDir, Config: cfg, Addr: "127.0.0.1:0", Fetch: fo,
		LockName: `Local\AetherTest-` + t.Name(), Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	if err != nil {
		t.Fatal(err)
	}
	for !a.Deps.Life.Ready() {
		time.Sleep(5 * time.Millisecond)
	}
	tok := app.NewToken()
	a.Deps.Store.CreateToken(context.Background(), "pixiv", "", app.HashToken(tok))
	list, _ := a.Deps.Store.Tokens(context.Background(), true)
	a.Deps.Tokens.SetSiteTokens(list)
	a.Deps.Life.RequestStop("test") // drain begins; HTTP still up until Wait runs
	req, _ := http.NewRequest("PUT", "http://"+a.Addr()+"/v1/jobs/"+pJob, strings.NewReader(`{"site":"pixiv","kind":"single","options":{}}`))
	req.Header.Set("X-Aether-Token", tok)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 503 || resp.Header.Get("X-Aether-State") != "draining" {
		t.Fatalf("draining: %d %v", resp.StatusCode, resp.Header)
	}
	if err := a.Wait(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// Archive diagnostics carry absolute local paths; site callers only ever see
// a stable code, while the admin channel keeps the full reason.
func TestArchiveErrorIsSanitizedForSites(t *testing.T) {
	srv, fo := fetchtest.NewCDN(http.NotFoundHandler())
	defer srv.Close()
	dataDir := t.TempDir()
	blocker := filepath.Join(dataDir, "blocker")
	if err := os.WriteFile(blocker, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := config.Default()
	cfg.ArchiveRoot = filepath.Join(blocker, "archive") // MkdirAll fails: parent is a file
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a, err := bootstrap.Start(ctx, bootstrap.Options{DataDir: dataDir, Config: cfg, Addr: "127.0.0.1:0", Fetch: fo,
		LockName: `Local\AetherTest-` + t.Name(), Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{t: t, a: a, dataDir: dataDir, cancel: cancel, done: make(chan error, 1)}
	go func() { h.done <- a.Wait(ctx) }()
	t.Cleanup(h.stop)
	adm, _ := os.ReadFile(config.AdminTokenPath(dataDir))
	h.admin = strings.TrimSpace(string(adm))
	// Poll admin status throughout cold start: under -race this catches any
	// unsynchronised read of the archive fields initState writes.
	for !a.Deps.Life.Ready() {
		if r := h.req("GET", "/v1/admin/status", h.admin, ""); r.code != 200 {
			t.Fatalf("status during cold start: %d", r.code)
		}
	}
	h.pair()

	r := h.req("GET", "/v1/capabilities", h.pTok, "")
	if r.code != 200 || r.json["archiveError"] != "archive_missing" || r.json["writable"] != false {
		t.Fatalf("capabilities: %d %s", r.code, r.body)
	}
	if strings.Contains(r.body, dataDir) || strings.Contains(r.body, "blocker") {
		t.Fatalf("capabilities leaks local path: %s", r.body)
	}
	r = h.req("PUT", "/v1/jobs/"+pJob, h.pTok, `{"site":"pixiv","kind":"single","options":{}}`)
	if r.code != 409 || r.json["detail"] != "archive_missing" || strings.Contains(r.body, dataDir) {
		t.Fatalf("job create: %d %s", r.code, r.body)
	}
	r = h.req("GET", "/v1/admin/status", h.admin, "")
	if r.code != 200 || r.json["archiveCode"] != "archive_missing" || !strings.Contains(fmt.Sprint(r.json["archiveErr"]), "blocker") {
		t.Fatalf("admin status keeps the full diagnostic: %s", r.body)
	}
}

// A CDN that stops sending mid-body is cut off by the idle watchdog and the
// output is retried (not failed, not hung forever).
func TestStalledCDNBodyIsRetried(t *testing.T) {
	c := &cdn{referers: map[string]string{}, hits: map[string]int{}, once429: map[string]bool{},
		onceStall: map[string]bool{"/full/12/34/101.webp": true}}
	srv, fo := fetchtest.NewCDN(c)
	defer srv.Close()
	fo.IdleReadTimeout = 100 * time.Millisecond
	h := start(t, "0", fo, "", "")
	h.pair()
	if r := h.req("PUT", "/v1/jobs/"+zJob, h.zTok, mustJSON(models.JobRequest{Site: "zerochan", Kind: models.KindSingle})); r.code != 201 {
		t.Fatalf("create: %d %s", r.code, r.body)
	}
	chunk := mustJSON(models.ChunkRequest{Works: []models.WorkFacts{zerochanWork("101", "https://static.zerochan.net/full/12/34/101.webp", false)}})
	if r := h.req("PUT", "/v1/jobs/"+zJob+"/chunks/0", h.zTok, chunk); r.code != 200 {
		t.Fatalf("chunk: %d %s", r.code, r.body)
	}
	zero := 0
	if r := h.req("POST", "/v1/jobs/"+zJob+"/actions", h.zTok, mustJSON(models.ActionRequest{OpID: "s", Action: "seal", FinalSeq: &zero})); r.code != 200 {
		t.Fatalf("seal: %d %s", r.code, r.body)
	}
	h.waitJob(h.zTok, zJob, func(j models.Job) bool { return j.Status == models.JobDone && j.Counts.Saved == 1 })
	if !bytes.Equal(h.file("zerochan/Hatsune Miku/101.webp"), webpBytes) {
		t.Fatal("file after stall retry")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if n := c.hits["static.zerochan.net/full/12/34/101.webp"]; n != 2 {
		t.Fatalf("stall retry: %d hits", n)
	}
}

func TestReadyHookLifetime(t *testing.T) {
	var started, stopped atomic.Int32
	hook := func(d *app.Deps) func() {
		started.Add(1)
		if !d.Ready() || d.Queue == nil || d.Store == nil {
			t.Error("hook ran before initialization")
		}
		return func() {
			if _, err := d.Store.MaxRev(context.Background()); err != nil {
				t.Errorf("store closed before cleanup: %v", err)
			}
			stopped.Add(1)
		}
	}
	h := startWith(t, "0", fetch.Options{}, "", "", func(o *bootstrap.Options) { o.OnReady = hook })
	_, err := bootstrap.Start(context.Background(), bootstrap.Options{
		DataDir: h.dataDir, Addr: h.a.Addr(), LockName: `Local\AetherTest-` + t.Name(), OnReady: hook,
	})
	if err != bootstrap.ErrAlreadyRunning {
		t.Fatalf("duplicate wake: %v", err)
	}
	h.a.Deps.Life.RequestStop("tray")
	h.stop()
	if started.Load() != 1 || stopped.Load() != 1 {
		t.Fatalf("started %d, stopped %d", started.Load(), stopped.Load())
	}
}
