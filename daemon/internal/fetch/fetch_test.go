package fetch_test

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/netip"
	"testing"
	"time"

	. "github.com/WimpyWasp/aether-downloader/daemon/internal/fetch"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fetch/fetchtest"
)

var pngBytes = append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte{1}, 2000)...)

func testClient(opts Options, allowLoopback bool) *Client {
	opts.AllowLoopback = allowLoopback
	return New(opts)
}

func TestFetchHardening(t *testing.T) {
	var gotReferer string
	srv, opts := fetchtest.NewCDN(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok.png":
			gotReferer = r.Header.Get("Referer")
			w.Write(pngBytes)
		case "/html.png":
			w.Header().Set("Content-Type", "image/png")
			w.Write([]byte("<!DOCTYPE html><html>blocked</html>"))
		case "/redirect.png":
			http.Redirect(w, r, "https://i.pximg.net/ok.png", http.StatusFound)
		case "/limited.png":
			w.Header().Set("Retry-After", "7")
			w.WriteHeader(http.StatusTooManyRequests)
		case "/big.png":
			w.Write(pngBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	c := testClient(opts, true)
	ctx := context.Background()

	var buf bytes.Buffer
	n, err := c.Fetch(ctx, Request{URL: "https://i.pximg.net/ok.png", Referer: "https://www.pixiv.net/", Ext: "png"}, &buf)
	if err != nil || n != int64(len(pngBytes)) || !bytes.Equal(buf.Bytes(), pngBytes) {
		t.Fatalf("ok: %d %v", n, err)
	}
	if gotReferer != "https://www.pixiv.net/" {
		t.Fatalf("referer %q", gotReferer)
	}
	if _, err := c.Fetch(ctx, Request{URL: "https://i.pximg.net/html.png", Ext: "png"}, &bytes.Buffer{}); !errors.Is(err, ErrBadContent) {
		t.Fatalf("html masquerade: %v", err)
	}
	if _, err := c.Fetch(ctx, Request{URL: "https://i.pximg.net/redirect.png", Ext: "png"}, &bytes.Buffer{}); !errors.Is(err, ErrRedirect) {
		t.Fatalf("redirect: %v", err)
	}
	_, err = c.Fetch(ctx, Request{URL: "https://i.pximg.net/limited.png", Ext: "png"}, &bytes.Buffer{})
	var he *HTTPError
	if !errors.As(err, &he) || he.Status != 429 || he.RetryAfter != 7*time.Second {
		t.Fatalf("429: %v", err)
	}
	if _, err := c.Fetch(ctx, Request{URL: "https://i.pximg.net/big.png", Ext: "png", MaxBytes: 100}, &bytes.Buffer{}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("cap: %v", err)
	}
	if _, err := c.Fetch(ctx, Request{URL: "http://i.pximg.net/ok.png", Ext: "png"}, &bytes.Buffer{}); !errors.Is(err, ErrNotHTTPS) {
		t.Fatalf("http: %v", err)
	}
	// default (production) client refuses the loopback test server
	if _, err := testClient(opts, false).Fetch(ctx, Request{URL: "https://i.pximg.net/ok.png", Ext: "png"}, &bytes.Buffer{}); !errors.Is(err, ErrBlockedAddress) {
		t.Fatalf("loopback not blocked: %v", err)
	}
}

func TestAddrAllowed(t *testing.T) {
	for _, s := range []string{"127.0.0.1", "::1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "fe80::1", "fd00::1", "fc00::1", "0.0.0.0", "100.64.0.1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "224.0.0.1", "::"} {
		if AddrAllowed(netip.MustParseAddr(s), false) {
			t.Errorf("%s allowed", s)
		}
	}
	for _, s := range []string{"104.18.1.1", "2606:4700::1"} {
		if !AddrAllowed(netip.MustParseAddr(s), false) {
			t.Errorf("%s blocked", s)
		}
	}
}

func TestSniff(t *testing.T) {
	cases := []struct {
		head string
		ext  string
		ok   bool
	}{
		{"\x89PNG\r\n\x1a\nxxxx", "png", true},
		{"\xff\xd8\xff\xe0", "jpg", true},
		{"\xff\xd8\xff\xe0", "png", false},
		{"GIF89a..", "gif", true},
		{"RIFF\x00\x00\x00\x00WEBPVP8 ", "webp", true},
		{"PK\x03\x04", "zip", true},
		{"  <html>", "png", false},
		{"\xef\xbb\xbf<!doctype html>", "jpg", false},
		{"", "png", false},
	}
	for _, c := range cases {
		if Sniff([]byte(c.head), c.ext) != c.ok {
			t.Errorf("Sniff(%q,%s) != %v", c.head, c.ext, c.ok)
		}
	}
	if d := ParseRetryAfter(time.Now().Add(30*time.Second).UTC().Format(http.TimeFormat), time.Now()); d < 28*time.Second || d > 31*time.Second {
		t.Errorf("http-date retry-after %v", d)
	}
}

func TestFetchStalledBodyTimesOut(t *testing.T) {
	release := make(chan struct{})
	srv, opts := fetchtest.NewCDN(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/stall.png":
			w.Header().Set("Content-Length", "100000")
			w.Write(pngBytes[:1000])
			w.(http.Flusher).Flush()
			select { // then go silent
			case <-release:
			case <-r.Context().Done():
			}
		case "/slow.png":
			// slow but steady progress must never trip the watchdog
			for i := 0; i < len(pngBytes); i += 500 {
				w.Write(pngBytes[i:min(i+500, len(pngBytes))])
				w.(http.Flusher).Flush()
				time.Sleep(60 * time.Millisecond)
			}
		}
	}))
	defer srv.Close()
	defer close(release)
	opts.IdleReadTimeout = 150 * time.Millisecond
	c := testClient(opts, true)
	start := time.Now()
	_, err := c.Fetch(context.Background(), Request{URL: "https://i.pximg.net/stall.png", Ext: "png"}, &bytes.Buffer{})
	if !errors.Is(err, ErrStalled) {
		t.Fatalf("stalled body: %v", err)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatalf("watchdog too slow: %v", time.Since(start))
	}
	var buf bytes.Buffer
	if n, err := c.Fetch(context.Background(), Request{URL: "https://i.pximg.net/slow.png", Ext: "png"}, &buf); err != nil || n != int64(len(pngBytes)) {
		t.Fatalf("slow-but-progressing: %d %v", n, err)
	}
}
