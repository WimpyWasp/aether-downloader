package routes_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/database/migrations"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/config"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/sites"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/store"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
	"github.com/WimpyWasp/aether-downloader/daemon/routes"
)

// coldDeps is a daemon that is serving but has not finished cold start:
// no store, not ready.
func coldDeps() (*app.Deps, string, string) {
	d := &app.Deps{
		Version: "test", Config: config.Default(), HostPort: "127.0.0.1:17841",
		Incarnation: "inc-1", Sites: sites.Default(), Tokens: &app.Tokens{},
		Life: app.NewLifecycle(0), Rev: &app.Rev{}, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	admin, site := app.NewToken(), app.NewToken()
	d.Tokens.SetAdmin(admin)
	return d, admin, site
}

func call(h http.Handler, method, path, tok string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "http://127.0.0.1:17841"+path, nil)
	if tok != "" {
		req.Header.Set("X-Aether-Token", tok)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestColdStartGates(t *testing.T) {
	d, admin, site := coldDeps()
	h := routes.Handler(d)

	// site tokens not loaded yet: a site token gets 503 Retry-After, not 401
	rec := call(h, "GET", "/v1/ping", site)
	if rec.Code != 503 || rec.Header().Get("Retry-After") != "1" {
		t.Fatalf("ping before tokens: %d %v", rec.Code, rec.Header())
	}
	// no token at all is still a plain 401
	if rec := call(h, "GET", "/v1/ping", ""); rec.Code != 401 || rec.Body.Len() != 0 {
		t.Fatalf("anon ping: %d", rec.Code)
	}
	d.Tokens.SetSiteTokens([]models.Token{{ID: 1, Site: "zerochan", Hash: app.HashToken(site)}})

	rec = call(h, "GET", "/v1/ping", site)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"ready":false`) || !strings.Contains(rec.Body.String(), `"incarnation":"inc-1"`) {
		t.Fatalf("ping not ready: %d %s", rec.Code, rec.Body)
	}
	rec = call(h, "GET", "/v1/capabilities", site)
	if rec.Code != 503 || rec.Header().Get("Retry-After") != "1" {
		t.Fatalf("capabilities before ready: %d %v", rec.Code, rec.Header())
	}
	// admin channel works while starting
	rec = call(h, "GET", "/v1/admin/status", admin)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"state":"starting"`) {
		t.Fatalf("admin status: %d %s", rec.Code, rec.Body)
	}
	// draining: 503 + X-Aether-State: draining
	d.Life.RequestStop("test")
	rec = call(h, "GET", "/v1/ping", site)
	if rec.Code != 503 || rec.Header().Get("X-Aether-State") != "draining" {
		t.Fatalf("draining ping: %d %v", rec.Code, rec.Header())
	}
	rec = call(h, "GET", "/v1/jobs", site)
	if rec.Code != 503 || rec.Header().Get("X-Aether-State") != "draining" {
		t.Fatalf("draining jobs: %d", rec.Code)
	}
}

func TestHostAndCORS(t *testing.T) {
	d, _, site := coldDeps()
	d.Tokens.SetSiteTokens([]models.Token{{ID: 1, Site: "zerochan", Hash: app.HashToken(site)}})
	h := routes.Handler(d)
	for _, host := range []string{"localhost:17841", "127.0.0.1", "127.0.0.1:17842", "evil.example:17841", "[::1]:17841"} {
		req := httptest.NewRequest("GET", "http://127.0.0.1:17841/v1/ping", nil)
		req.Host = host
		req.Header.Set("X-Aether-Token", site)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusMisdirectedRequest {
			t.Errorf("Host %q: %d", host, rec.Code)
		}
	}
	for _, p := range []string{"/v1/jobs", "/v1/ping", "/nope"} {
		req := httptest.NewRequest("OPTIONS", "http://127.0.0.1:17841"+p, nil)
		req.Header.Set("Origin", "https://www.pixiv.net")
		req.Header.Set("Access-Control-Request-Method", "PUT")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != 403 {
			t.Errorf("OPTIONS %s: %d", p, rec.Code)
		}
		for k := range rec.Header() {
			if strings.HasPrefix(strings.ToLower(k), "access-control-") {
				t.Errorf("CORS header %s leaked", k)
			}
		}
	}
	rec := call(h, "GET", "/v1/ping", site)
	for k := range rec.Header() {
		if strings.HasPrefix(strings.ToLower(k), "access-control-") || strings.EqualFold(k, "Server") {
			t.Errorf("header %s on ping", k)
		}
	}
}

// clockDeps returns deps with a 1-minute idle timeout on a fake clock.
func clockDeps(t *testing.T) (*app.Deps, string, *time.Time) {
	t.Helper()
	d, _, site := coldDeps()
	d.Life = app.NewLifecycle(time.Minute)
	now := time.Unix(1_700_000_000, 0)
	d.Life.Now = func() time.Time { return now }
	d.Life.Touch()
	d.Tokens.SetSiteTokens([]models.Token{{ID: 1, Site: "pixiv", Hash: app.HashToken(site)}})
	return d, site, &now
}

func TestPassivePing(t *testing.T) {
	// cold start: a passive ping is admitted and reports version and site
	d, site, _ := clockDeps(t)
	h := routes.Handler(d)
	rec := call(h, "GET", "/v1/ping?passive=1", site)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"ready":false`) ||
		!strings.Contains(rec.Body.String(), `"version":"test"`) || !strings.Contains(rec.Body.String(), `"site":"pixiv"`) {
		t.Fatalf("passive ping while starting: %d %s", rec.Code, rec.Body)
	}

	for _, tc := range []struct {
		path     string
		wantIdle bool
	}{{"/v1/ping?passive=1", true}, {"/v1/ping", false}} {
		d, site, now := clockDeps(t)
		d.Life.SetReady()
		h := routes.Handler(d)
		*now = now.Add(50 * time.Second)
		if rec := call(h, "GET", tc.path, site); rec.Code != 200 {
			t.Fatalf("%s: %d", tc.path, rec.Code)
		}
		*now = now.Add(20 * time.Second) // 70 s after the last activity, 20 s after the ping
		if got := d.Life.IdleCheck(func() bool { return false }); got != tc.wantIdle {
			t.Errorf("%s: idle = %v, want %v (passive must not reset the idle deadline)", tc.path, got, tc.wantIdle)
		}
	}
}

func post(h http.Handler, path, tok, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "http://127.0.0.1:17841"+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if tok != "" {
		req.Header.Set("X-Aether-Token", tok)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestWorksLookup(t *testing.T) {
	d, site, now := clockDeps(t)
	db, err := store.OpenDB(filepath.Join(t.TempDir(), "aether.db"))
	if err != nil {
		t.Fatal(err)
	}
	if err := migrations.Run(context.Background(), db); err != nil {
		t.Fatal(err)
	}
	d.Store = store.New(db, d.Rev)
	t.Cleanup(func() { d.Store.Close() })
	zTok, admin := app.NewToken(), app.NewToken()
	d.Tokens.SetAdmin(admin)
	d.Tokens.SetSiteTokens([]models.Token{{ID: 1, Site: "pixiv", Hash: app.HashToken(site)}, {ID: 2, Site: "zerochan", Hash: app.HashToken(zTok)}})
	d.Life.SetReady()
	for _, q := range []string{
		`INSERT INTO placements(site, work_id, role, page, rel_path, sha256, length, created_at, updated_at) VALUES ('pixiv', '100', 'media', 0, 'p/100.png', 'x', 1, 0, 0)`,
		`INSERT INTO placements(site, work_id, role, page, rel_path, sha256, length, created_at, updated_at) VALUES ('zerochan', '100', 'media', 0, 'z/100.png', 'x', 1, 0, 0)`,
		`INSERT INTO placements(site, work_id, role, page, rel_path, sha256, length, created_at, updated_at) VALUES ('zerochan', '100', 'media', 1, 'z/100b.png', 'x', 1, 0, 0)`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	h := routes.Handler(d)

	ids := func(n int) string {
		s := make([]string, n)
		for i := range s {
			s[i] = `"1"`
		}
		return `{"ids":[` + strings.Join(s, ",") + `]}`
	}
	for _, tc := range []struct {
		name, body string
		code       int
	}{
		{"empty", `{"ids":[]}`, 422},
		{"201 duplicates", ids(201), 422},
		{"invalid id", `{"ids":["100","abc"]}`, 422},
		{"200 duplicates", ids(200), 200},
	} {
		if rec := post(h, "/v1/works/lookup", site, tc.body); rec.Code != tc.code {
			t.Errorf("%s: %d %s", tc.name, rec.Code, rec.Body)
		}
	}

	// the site comes only from the token
	rec := post(h, "/v1/works/lookup", site, `{"ids":["100","101"]}`)
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"works":{"100":{"saved":1,"total":1}}}` {
		t.Fatalf("pixiv: %d %s", rec.Code, rec.Body)
	}
	rec = post(h, "/v1/works/lookup", zTok, `{"ids":["100"]}`)
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"works":{"100":{"saved":2,"total":2}}}` {
		t.Fatalf("zerochan: %d %s", rec.Code, rec.Body)
	}
	if rec := post(h, "/v1/works/lookup", site, `{"ids":["7"]}`); strings.TrimSpace(rec.Body.String()) != `{"works":{}}` {
		t.Fatalf("empty works must be an object: %s", rec.Body)
	}
	if rec := post(h, "/v1/works/lookup", admin, `{"ids":["100"]}`); rec.Code != 401 {
		t.Fatalf("admin token: %d", rec.Code)
	}

	// passive: a lookup never resets the idle timer
	*now = now.Add(50 * time.Second)
	post(h, "/v1/works/lookup", site, `{"ids":["100"]}`)
	*now = now.Add(20 * time.Second)
	if !d.Life.IdleCheck(func() bool { return false }) {
		t.Fatal("lookup reset the idle timer")
	}
}
