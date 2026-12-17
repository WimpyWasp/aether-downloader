package routes_test

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/config"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/sites"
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
