// Package httpx is a thin wrapper over net/http's ServeMux giving handlers
// the Laravel Go shape: func(r *httpx.Request) *httpx.Response, with the
// dependency container on the request instead of in globals.
package httpx

import (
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
	for i := 0; i+1 < len(extra); i += 2 {
		if k, ok := extra[i].(string); ok {
			m[k] = extra[i+1]
		}
	}
	return JSON(status, m)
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
		Write(w, h(&Request{Request: hr, Deps: rt.deps}))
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
