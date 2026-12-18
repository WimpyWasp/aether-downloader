// Package middleware holds the composable security stack every route
// inherits. Global (http.Handler) layers run before routing so even unknown
// paths get Host and CORS enforcement; route layers wrap httpx handlers.
package middleware

import (
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/httpx"
)

// MaxBody caps request bodies (a 25-work chunk fits comfortably).
const MaxBody = 256 << 10

// TokenHeader carries the site or admin token.
const TokenHeader = "X-Aether-Token"

// HostCheck rejects any Host other than the literal "127.0.0.1:<port>" with
// 421 Misdirected Request. This defeats DNS rebinding: a rebound name sends
// its own Host header.
func HostCheck(deps *app.Deps, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != deps.HostPort {
			httpx.Write(w, httpx.Status(http.StatusMisdirectedRequest))
			return
		}
		next.ServeHTTP(w, r)
	})
}

// NoCORS answers every preflight with 403 and never emits Access-Control-*
// headers, so no web page can read a response or send a non-simple request.
func NoCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodOptions {
			httpx.Write(w, httpx.Status(http.StatusForbidden))
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Scope selects which token kinds a route accepts.
type Scope int

const (
	SiteOnly  Scope = iota // userscript tokens
	AdminOnly              // admin.token (CLI)
	AnyToken               // either (ping)
)

// AuthToken authenticates X-Aether-Token against the in-memory hash cache.
// Failures are an empty 401 (no body, no Server header). While site tokens
// are still loading during cold start, non-admin callers get 503 +
// Retry-After so a client never mistakes startup for "re-pair needed".
func AuthToken(scope Scope) httpx.Middleware {
	return func(next httpx.HandlerFunc) httpx.HandlerFunc {
		return func(r *httpx.Request) *httpx.Response {
			raw := r.Header.Get(TokenHeader)
			p, ok := r.Deps.Tokens.Lookup(raw)
			if !ok && raw != "" && !r.Deps.Tokens.SiteTokensLoaded() {
				return httpx.Status(http.StatusServiceUnavailable).With("Retry-After", "1").With("X-Aether-State", "starting")
			}
			deny := func(reason string) *httpx.Response {
				// The reason is a fixed word for the aggregated refusal log;
				// nothing from the request is kept.
				if info := httpx.InfoFrom(r.Context()); info != nil {
					info.Reason = reason
				}
				return httpx.Status(http.StatusUnauthorized)
			}
			if !ok {
				if raw == "" {
					return deny("missing")
				}
				return deny("unknown")
			}
			switch {
			case p.Admin && scope == SiteOnly:
				return deny("scope")
			case !p.Admin && scope == AdminOnly:
				return deny("scope")
			}
			if !p.Admin {
				if _, known := r.Deps.Sites.Get(p.Site); !known {
					return deny("site")
				}
			}
			r.Auth = p
			return next(r)
		}
	}
}

// Gate selects IdleGate behaviour.
type Gate int

const (
	GatePing    Gate = iota // admitted before ready; counts as activity unless ?passive=1
	GateActive              // requires ready; counts as activity
	GatePassive             // requires ready; does NOT count as activity (polls)
)

// IdleHeader reports, on every response that passed the idle gate, how many
// milliseconds remain before the daemon may shut down for idleness if no
// other activity arrives ("off" when idle shutdown is disabled). Passive
// requests report it without resetting it, so a client can track the
// deadline without keeping the daemon awake.
const IdleHeader = "X-Aether-Idle-Remaining"

func idleValue(d time.Duration) string {
	if d < 0 {
		return "off"
	}
	return strconv.FormatInt(d.Milliseconds(), 10)
}

// Refusals wraps the whole handler and counts refusals of callers that never
// presented an accepted token (Host/CORS/401/unknown route). They can come
// from any web page, so they are aggregated: at most one log line per
// minute, with counts per status and per 401 reason, and nothing taken from
// the request (no path, header or token). 503 starting/draining is skipped.
func Refusals(deps *app.Deps, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, info := httpx.WithInfo(r.Context())
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r.WithContext(ctx))
		if rec.status < 400 || info.Authed {
			return
		}
		if rec.status == http.StatusServiceUnavailable {
			if st := w.Header().Get("X-Aether-State"); st == "starting" || st == "draining" {
				return
			}
		}
		deps.Refusals.Note(rec.status, info.Reason)
	})
}

type statusRecorder struct {
	http.ResponseWriter
	status  int
	written bool
}

func (s *statusRecorder) WriteHeader(code int) {
	if !s.written {
		s.status, s.written = code, true
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusRecorder) Write(b []byte) (int, error) {
	s.written = true
	return s.ResponseWriter.Write(b)
}

// IdleGate admits requests through the lifecycle: refused with 503 +
// X-Aether-State: draining once shutdown began, 503 + Retry-After: 1 before
// cold start completes (except ping), and records activity for idle timing.
func IdleGate(g Gate) httpx.Middleware {
	return func(next httpx.HandlerFunc) httpx.HandlerFunc {
		return func(r *httpx.Request) *httpx.Response {
			touch := g == GateActive
			if g == GatePing {
				// A passive ping (status refresh) reports state without
				// keeping the daemon awake. Only ping reads the flag.
				touch = r.URL.Query().Get("passive") != "1"
			}
			leave, ok := r.Deps.Life.Enter(touch)
			if !ok {
				return httpx.Status(http.StatusServiceUnavailable).With("X-Aether-State", "draining").With("Retry-After", "1")
			}
			defer leave()
			var resp *httpx.Response
			if g != GatePing && !r.Deps.Life.Ready() {
				resp = httpx.Status(http.StatusServiceUnavailable).With("Retry-After", "1").With("X-Aether-State", "starting")
			} else {
				resp = next(r)
			}
			if resp == nil {
				resp = httpx.Status(http.StatusInternalServerError)
			}
			return resp.With(IdleHeader, idleValue(r.Deps.Life.Remaining()))
		}
	}
}

// JSONOnly requires Content-Type: application/json on mutating requests and
// reads at most MaxBody bytes into r.Body.
func JSONOnly(next httpx.HandlerFunc) httpx.HandlerFunc {
	return func(r *httpx.Request) *httpx.Response {
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			return next(r)
		}
		mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mt != "application/json" {
			return httpx.Error(http.StatusUnsupportedMediaType, "content_type_must_be_json")
		}
		body, err := io.ReadAll(http.MaxBytesReader(nil, r.Request.Body, MaxBody))
		if err != nil {
			var mbe *http.MaxBytesError
			if errors.As(err, &mbe) {
				return httpx.Error(http.StatusRequestEntityTooLarge, "body_too_large", "limit", MaxBody)
			}
			return httpx.Error(http.StatusBadRequest, "bad_body")
		}
		r.Body = body
		return next(r)
	}
}
