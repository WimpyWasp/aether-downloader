package routes_test

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/logx"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
	"github.com/WimpyWasp/aether-downloader/daemon/routes"
)

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func (s *syncBuf) lines(msg string) int {
	return strings.Count(s.String(), `"msg":"`+msg+`"`)
}

// captureDeps is a ready daemon (no store) whose logger writes WARN+ JSON
// through the sanitizing handler into buf, like the error log file.
func captureDeps(t *testing.T) (*app.Deps, string, *syncBuf) {
	t.Helper()
	d, _, site := coldDeps()
	buf := &syncBuf{}
	d.Logger = slog.New(logx.NewHandler(slog.NewJSONHandler(buf, &slog.HandlerOptions{Level: slog.LevelWarn})))
	d.Tokens.SetSiteTokens([]models.Token{{ID: 1, Site: "pixiv", Hash: app.HashToken(site)}})
	return d, site, buf
}

func put(h http.Handler, path, tok, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("PUT", "http://127.0.0.1:17841"+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Aether-Token", tok)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestAuthenticatedRefusalIsLogged(t *testing.T) {
	d, site, buf := captureDeps(t)
	d.Life.SetReady()
	h := routes.Handler(d)
	// A route that fails validation with a workId and a URL detail: the job
	// template lookup needs a store, so use the plan endpoint's validation.
	rec := post(h, "/v1/plan?secret=QUERYSECRET", site, `{"works":[{"workId":"123","outputs":[{"url":"https://user:pw@i.pximg.net/img-original/img/2024/01/02/03/04/05/123_p0.png?x=URLSECRET"}],"pixiv":{"userId":"1","type":"illustration","pageCount":1}}],"options":{"template":"{workId}"}}`)
	if rec.Code < 400 {
		t.Fatalf("plan: %d %s", rec.Code, rec.Body)
	}
	out := buf.String()
	if buf.lines("request refused") != 1 {
		t.Fatalf("want one refusal line:\n%s", out)
	}
	for _, want := range []string{`"status":403`, `"code":"url_not_allowed"`, `"workId":"123"`, `"path":"/v1/plan"`, `https://i.pximg.net/img-original`, `(has userinfo, query)`} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %s in:\n%s", want, out)
		}
	}
	for _, bad := range []string{site, "QUERYSECRET", "URLSECRET", "pw@"} {
		if strings.Contains(out, bad) {
			t.Errorf("log leaks %q:\n%s", bad, out)
		}
	}
	// The response detail is sanitized too.
	if strings.Contains(rec.Body.String(), "URLSECRET") || strings.Contains(rec.Body.String(), "pw@") {
		t.Errorf("response echoes the raw URL: %s", rec.Body)
	}
}

func TestStartingAndDrainingAreNotLogged(t *testing.T) {
	d, site, buf := captureDeps(t)
	h := routes.Handler(d) // not ready: 503 starting
	if rec := call(h, "GET", "/v1/capabilities", site); rec.Code != 503 || rec.Header().Get("X-Aether-State") != "starting" {
		t.Fatalf("capabilities while starting: %d %v", rec.Code, rec.Header())
	}
	d.Life.RequestStop("test")
	call(h, "GET", "/v1/jobs", site)
	d.Refusals.Flush()
	if out := buf.String(); out != "" {
		t.Errorf("503 starting/draining logged:\n%s", out)
	}
}

func TestUnauthenticatedRefusalsAreAggregated(t *testing.T) {
	d, _, buf := captureDeps(t)
	d.Refusals = app.NewRefusalLogWindow(d.Logger, time.Hour, time.Now)
	h := routes.Handler(d)
	for i := 0; i < 300; i++ {
		call(h, "GET", "/v1/ping", "aet_WRONGTOKEN_"+strings.Repeat("x", i%7)) // 401 unknown
		call(h, "GET", "/v1/jobs?token=PATHSECRET", "")                        // 401 missing
		req := httptest.NewRequest("GET", "http://127.0.0.1:17841/v1/ping", nil)
		req.Host = "evil.example:17841" // 421
		h.ServeHTTP(httptest.NewRecorder(), req)
		call(h, "GET", "/nope/SECRETPATH", "") // 404
	}
	if n := buf.lines("unauthenticated requests refused"); n != 1 {
		t.Fatalf("flood produced %d lines (want 1 within the window):\n%s", n, buf)
	}
	d.Refusals.Flush()
	out := buf.String()
	if n := buf.lines("unauthenticated requests refused"); n != 2 {
		t.Fatalf("after flush: %d lines:\n%s", n, out)
	}
	for _, want := range []string{`"total":1199`, `"401":599`, `"421":300`, `"404":300`, `"unknown":299`, `"missing":300`} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %s in:\n%s", want, out)
		}
	}
	for _, bad := range []string{"WRONGTOKEN", "PATHSECRET", "SECRETPATH", "evil.example", "request refused"} {
		if strings.Contains(out, bad) {
			t.Errorf("aggregate leaks %q:\n%s", bad, out)
		}
	}
}

func TestIdleRemainingHeader(t *testing.T) {
	d, site, now := clockDeps(t)
	d.Life.SetReady()
	h := routes.Handler(d)
	*now = now.Add(20 * time.Second)
	// passive: reports the remaining time without resetting it
	if rec := call(h, "GET", "/v1/ping?passive=1", site); rec.Header().Get("X-Aether-Idle-Remaining") != "40000" {
		t.Fatalf("passive ping: %q", rec.Header().Get("X-Aether-Idle-Remaining"))
	}
	if rec := call(h, "GET", "/v1/jobs", site); rec.Header().Get("X-Aether-Idle-Remaining") == "60000" {
		t.Fatal("passive job poll reset the idle timer")
	}
	// active: resets it
	if rec := call(h, "GET", "/v1/ping", site); rec.Header().Get("X-Aether-Idle-Remaining") != "60000" {
		t.Fatalf("active ping: %q", rec.Header().Get("X-Aether-Idle-Remaining"))
	}
	// running work reports the full timeout
	*now = now.Add(50 * time.Second)
	d.Life.SetBusy(func() bool { return true })
	if rec := call(h, "GET", "/v1/ping?passive=1", site); rec.Header().Get("X-Aether-Idle-Remaining") != "60000" {
		t.Fatalf("busy: %q", rec.Header().Get("X-Aether-Idle-Remaining"))
	}
	// disabled idle shutdown
	d2, _, site2 := coldDeps()
	d2.Tokens.SetSiteTokens([]models.Token{{ID: 1, Site: "pixiv", Hash: app.HashToken(site2)}})
	if rec := call(routes.Handler(d2), "GET", "/v1/ping?passive=1", site2); rec.Header().Get("X-Aether-Idle-Remaining") != "off" {
		t.Fatalf("idle off: %q", rec.Header().Get("X-Aether-Idle-Remaining"))
	}
}
