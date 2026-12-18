// Package middleware holds the composable security stack every route
// inherits. Global (http.Handler) layers run before routing so even unknown
// paths get Host and CORS enforcement; route layers wrap httpx handlers.
package middleware

import (
	"errors"
	"io"
	"mime"
	"net/http"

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
				return httpx.Status(http.StatusServiceUnavailable).With("Retry-After", "1")
			}
			if !ok {
				return httpx.Status(http.StatusUnauthorized)
			}
			switch {
			case p.Admin && scope == SiteOnly:
				return httpx.Status(http.StatusUnauthorized)
			case !p.Admin && scope == AdminOnly:
				return httpx.Status(http.StatusUnauthorized)
			}
			if !p.Admin {
				if _, known := r.Deps.Sites.Get(p.Site); !known {
					return httpx.Status(http.StatusUnauthorized)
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
			if g != GatePing && !r.Deps.Life.Ready() {
				return httpx.Status(http.StatusServiceUnavailable).With("Retry-After", "1").With("X-Aether-State", "starting")
			}
			return next(r)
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
