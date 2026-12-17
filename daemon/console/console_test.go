package console

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestReloadTokensAt(t *testing.T) {
	// nothing listening: daemon not running, nothing to reload
	ln, _ := net.Listen("tcp4", "127.0.0.1:0")
	dead := ln.Addr().String()
	ln.Close()
	if err := ReloadTokensAt(dead, "tok", time.Second); err != nil {
		t.Fatalf("not running must be fine: %v", err)
	}

	// cold start answers 503 a few times, then reloads
	var calls atomic.Int32
	warm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) < 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Write([]byte(`{"tokens":1}`))
	}))
	defer warm.Close()
	if err := ReloadTokensAt(strings.TrimPrefix(warm.URL, "http://"), "tok", 3*time.Second); err != nil || calls.Load() != 3 {
		t.Fatalf("503 retry: %v after %d calls", err, calls.Load())
	}

	// a running daemon that keeps failing: the stale cache must be reported
	broken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer broken.Close()
	if err := ReloadTokensAt(strings.TrimPrefix(broken.URL, "http://"), "tok", time.Second); err == nil || !strings.Contains(err.Error(), "old tokens") {
		t.Fatalf("stale cache not reported: %v", err)
	}

	// redirects are never followed with the admin token
	var leaked atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Aether-Token") != "" {
			leaked.Store(true)
		}
	}))
	defer target.Close()
	redir := httptest.NewServer(http.RedirectHandler(target.URL+"/v1/admin/reload-tokens", http.StatusTemporaryRedirect))
	defer redir.Close()
	if err := ReloadTokensAt(strings.TrimPrefix(redir.URL, "http://"), "tok", time.Second); err == nil || leaked.Load() {
		t.Fatalf("redirect followed: err=%v leaked=%v", err, leaked.Load())
	}
}
