// Package httpx is a thin wrapper over net/http's ServeMux giving handlers
// the Laravel Go shape: func(r *httpx.Request) *httpx.Response, with the
// dependency container on the request instead of in globals.
package httpx

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
)

// Request is an incoming request plus its dependencies and auth context.
type Request struct {
	*http.Request
	Deps *app.Deps
	Auth app.Principal
	Body []byte // filled by middleware.JSONOnly for mutating requests
}

// Decode unmarshals the JSON body strictly into v.
func (r *Request) Decode(v any) error {
	return DecodeStrict(r.Body, v)
}

// Response is what a handler returns.
type Response struct {
	Status int
	Header http.Header
	Body   []byte

	// Diagnostics for the refusal log, set by Error. Never serialized.
	Code   string
	WorkID string
	Detail string
}

// Info is per-request state shared between the outer refusal logger and the
// router: whether a token was accepted, and why one was refused.
type Info struct {
	Authed bool
	Reason string // 401 reason: missing | unknown | scope | site
}

type infoKey struct{}

// WithInfo attaches a fresh Info to ctx.
func WithInfo(ctx context.Context) (context.Context, *Info) {
	i := &Info{}
	return context.WithValue(ctx, infoKey{}, i), i
}

// InfoFrom returns the request's Info (nil outside the refusal logger).
func InfoFrom(ctx context.Context) *Info {
	i, _ := ctx.Value(infoKey{}).(*Info)
	return i
}

// With sets a header and returns the response.
func (r *Response) With(key, value string) *Response {
	if r.Header == nil {
		r.Header = http.Header{}
	}
	r.Header.Set(key, value)
	return r
}

// JSON builds a JSON response.
func JSON(status int, v any) *Response {
	b, err := json.Marshal(v)
	if err != nil {
		return Status(http.StatusInternalServerError)
	}
	return &Response{Status: status, Header: http.Header{"Content-Type": {"application/json"}}, Body: append(b, '\n')}
}

// Status builds an empty-bodied response.
func Status(status int) *Response { return &Response{Status: status} }

// Error builds a JSON error {"error": code, ...extra}.
func Error(status int, code string, extra ...any) *Response {
	m := map[string]any{"error": code}
	var workID, detail string
	for i := 0; i+1 < len(extra); i += 2 {
		if k, ok := extra[i].(string); ok {
			m[k] = extra[i+1]
			switch k {
			case "workId":
				workID, _ = extra[i+1].(string)
			case "detail":
				detail, _ = extra[i+1].(string)
			}
		}
	}
	r := JSON(status, m)
	r.Code, r.WorkID, r.Detail = code, workID, detail
	return r
}

// HandlerFunc is the handler signature.
type HandlerFunc func(*Request) *Response

// Middleware wraps a handler.
type Middleware func(HandlerFunc) HandlerFunc

// Router maps patterns to handlers with per-group middleware stacks.
type Router struct {
	mux  *http.ServeMux
	deps *app.Deps
	mw   []Middleware
}

// NewRouter creates a router bound to deps.
func NewRouter(deps *app.Deps) *Router {
	return &Router{mux: http.NewServeMux(), deps: deps}
}

// Group returns a sub-router sharing the mux with extra middleware.
func (rt *Router) Group(mw ...Middleware) *Router {
	all := append(append([]Middleware(nil), rt.mw...), mw...)
	return &Router{mux: rt.mux, deps: rt.deps, mw: all}
}

// Handle registers a Go 1.22+ pattern such as "PUT /v1/jobs/{id}".
func (rt *Router) Handle(pattern string, h HandlerFunc, mw ...Middleware) {
	all := append(append([]Middleware(nil), rt.mw...), mw...)
	for i := len(all) - 1; i >= 0; i-- {
		h = all[i](h)
	}
	rt.mux.HandleFunc(pattern, func(w http.ResponseWriter, hr *http.Request) {
		req := &Request{Request: hr, Deps: rt.deps}
		resp := h(req)
		if req.Auth != (app.Principal{}) {
			if info := InfoFrom(hr.Context()); info != nil {
				info.Authed = true
			}
			logRefusal(rt.deps, req, resp)
		}
		Write(w, resp)
	})
}

// ServeHTTP implements http.Handler.
func (rt *Router) ServeHTTP(w http.ResponseWriter, r *http.Request) { rt.mux.ServeHTTP(w, r) }

// Write sends resp.
func Write(w http.ResponseWriter, resp *Response) {
	if resp == nil {
		resp = Status(http.StatusInternalServerError)
	}
	h := w.Header()
	for k, v := range resp.Header {
		h[k] = v
	}
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	if len(resp.Body) > 0 {
		h.Set("Content-Length", strconv.Itoa(len(resp.Body)))
	}
	w.WriteHeader(resp.Status)
	if len(resp.Body) > 0 {
		_, _ = w.Write(resp.Body)
	}
}

// DecodeStrict unmarshals JSON rejecting unknown fields and trailing data.
func DecodeStrict(b []byte, v any) error {
	dec := json.NewDecoder(bytesReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if dec.More() {
		return errTrailing
	}
	return nil
}

// logRefusal writes one WARN line for a 4xx/5xx answer to an authenticated
// caller. Internal errors are already logged by their handler, and 503
// starting/draining answers are normal during cold start and shutdown.
// Only the path is logged (never the query or a header).
func logRefusal(d *app.Deps, r *Request, resp *Response) {
	if d == nil || d.Logger == nil {
		return
	}
	status := http.StatusInternalServerError
	if resp != nil {
		status = resp.Status
	}
	if status < 400 {
		return
	}
	if resp != nil {
		if resp.Code == "internal" {
			return
		}
		if st := resp.Header.Get("X-Aether-State"); status == http.StatusServiceUnavailable && (st == "starting" || st == "draining") {
			return
		}
	}
	attrs := []any{"method", r.Method, "path", r.URL.Path, "status", status}
	if r.Auth.Admin {
		attrs = append(attrs, "caller", "admin")
	} else {
		attrs = append(attrs, "site", r.Auth.Site)
	}
	if resp != nil {
		if resp.Code != "" {
			attrs = append(attrs, "code", resp.Code)
		}
		if resp.WorkID != "" {
			attrs = append(attrs, "workId", resp.WorkID)
		}
		if resp.Detail != "" {
			attrs = append(attrs, "detail", resp.Detail)
		}
	}
	d.Logger.Warn("request refused", attrs...)
}
