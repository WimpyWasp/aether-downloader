// Package fetch is the allowlisted CDN client. It only speaks HTTPS to the
// exact host a site policy approved, never follows redirects, refuses to
// connect to loopback/private/link-local/ULA addresses after DNS resolution,
// and verifies the response bytes are really the media type the policy
// expects (an HTML error page is never saved as .png).
package fetch

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"syscall"
	"time"
)

var (
	ErrBadContent     = errors.New("response is not the expected media type")
	ErrTooLarge       = errors.New("response exceeds byte cap")
	ErrLengthMismatch = errors.New("response length mismatch")
	ErrBlockedAddress = errors.New("destination address is not allowed")
	ErrRedirect       = errors.New("redirects are not followed")
	ErrNotHTTPS       = errors.New("only https is allowed")
	// ErrStalled means the body stopped making progress for IdleReadTimeout.
	// It is transient: the scheduler retries it like a network error.
	ErrStalled = errors.New("cdn body transfer stalled")
)

// HTTPError is a non-200 CDN answer.
type HTTPError struct {
	Status     int
	RetryAfter time.Duration // parsed Retry-After, 0 when absent
}

func (e *HTTPError) Error() string { return fmt.Sprintf("cdn http %d", e.Status) }

// Options configure the client. The Allow*/RootCAs/DialOverride knobs exist
// so unit tests can point the real client at an httptest TLS server on
// loopback; production code never sets them.
type Options struct {
	// AllowLoopback permits 127.0.0.0/8 and ::1. TEST ONLY.
	AllowLoopback bool
	// RootCAs replaces the system pool. TEST ONLY.
	RootCAs *x509.CertPool
	// DialOverride maps "host:443" to another dial address. TEST ONLY.
	DialOverride map[string]string
	// HeaderTimeout bounds time to first response byte (default 30s).
	HeaderTimeout time.Duration
	// IdleReadTimeout aborts a body transfer when no byte arrives for this
	// long (default 45s). It resets on every non-empty read, so slow but
	// progressing downloads are never cut off.
	IdleReadTimeout time.Duration
	UserAgent       string
}

// Client is the hardened CDN client.
type Client struct {
	hc   *http.Client
	opts Options
}

// Request describes one CDN pull.
type Request struct {
	URL      string
	Referer  string
	Ext      string // expected media family (png, jpg, jpeg, gif, webp, zip)
	MaxBytes int64
}

// New builds a client.
func New(opts Options) *Client {
	if opts.HeaderTimeout == 0 {
		opts.HeaderTimeout = 30 * time.Second
	}
	if opts.IdleReadTimeout == 0 {
		opts.IdleReadTimeout = 45 * time.Second
	}
	if opts.UserAgent == "" {
		opts.UserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
	}
	d := &net.Dialer{
		Timeout:   15 * time.Second,
		KeepAlive: 30 * time.Second,
		Control:   controlFunc(opts.AllowLoopback),
	}
	tr := &http.Transport{
		Proxy: nil, // a proxy would bypass the address check
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if o, ok := opts.DialOverride[addr]; ok {
				addr = o
			}
			return d.DialContext(ctx, network, addr)
		},
		// Go negotiates TLS 1.3 whenever the CDN offers it; 1.2 stays as the
		// floor until D0 confirms both CDNs speak 1.3.
		TLSClientConfig:       &tls.Config{RootCAs: opts.RootCAs, MinVersion: tls.VersionTLS12},
		ForceAttemptHTTP2:     true,
		ResponseHeaderTimeout: opts.HeaderTimeout,
		TLSHandshakeTimeout:   15 * time.Second,
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConnsPerHost:   2,
	}
	return &Client{
		opts: opts,
		hc: &http.Client{
			Transport: tr,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return ErrRedirect
			},
		},
	}
}

// controlFunc rejects disallowed peers after DNS resolution, right before
// connect(2), so DNS rebinding to an internal address cannot slip through.
func controlFunc(allowLoopback bool) func(network, address string, c syscall.RawConn) error {
	return func(network, address string, _ syscall.RawConn) error {
		host, _, err := net.SplitHostPort(address)
		if err != nil {
			return err
		}
		ip, err := netip.ParseAddr(host)
		if err != nil {
			return fmt.Errorf("%w: %s", ErrBlockedAddress, host)
		}
		if !AddrAllowed(ip, allowLoopback) {
			return fmt.Errorf("%w: %s", ErrBlockedAddress, ip)
		}
		return nil
	}
}

var cgnat = netip.MustParsePrefix("100.64.0.0/10")
var thisNet = netip.MustParsePrefix("0.0.0.0/8")

// AddrAllowed reports whether a resolved peer address may be dialed.
func AddrAllowed(ip netip.Addr, allowLoopback bool) bool {
	ip = ip.Unmap()
	if ip.IsLoopback() {
		return allowLoopback
	}
	if ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsInterfaceLocalMulticast() ||
		ip.IsMulticast() || ip.IsUnspecified() || cgnat.Contains(ip) || thisNet.Contains(ip) {
		return false
	}
	return ip.IsValid()
}

// Fetch streams the CDN response into w after validating status, size and
// magic bytes. It returns the number of bytes written.
func (c *Client) Fetch(ctx context.Context, req Request, w io.Writer) (int64, error) {
	u, err := url.Parse(req.URL)
	if err != nil {
		return 0, err
	}
	if u.Scheme != "https" {
		return 0, ErrNotHTTPS
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	hreq, err := http.NewRequestWithContext(ctx, http.MethodGet, req.URL, nil)
	if err != nil {
		return 0, err
	}
	hreq.Header.Set("User-Agent", c.opts.UserAgent)
	hreq.Header.Set("Accept", "image/avif,image/webp,image/png,image/*,application/zip,*/*;q=0.8")
	if req.Referer != "" {
		hreq.Header.Set("Referer", req.Referer)
	}
	resp, err := c.hc.Do(hreq)
	if err != nil {
		if errors.Is(err, ErrRedirect) {
			return 0, ErrRedirect
		}
		return 0, err
	}
	defer resp.Body.Close()
	body := newStallReader(resp.Body, c.opts.IdleReadTimeout, cancel)
	defer body.stop()
	n, err := c.copyBody(resp, body, req, w)
	if err != nil && errors.Is(context.Cause(ctx), ErrStalled) {
		return n, ErrStalled
	}
	return n, err
}

// stallReader cancels the request (cause ErrStalled) when no byte arrives
// within idle; each non-empty read re-arms the timer.
type stallReader struct {
	r     io.Reader
	idle  time.Duration
	timer *time.Timer
}

func newStallReader(r io.Reader, idle time.Duration, cancel context.CancelCauseFunc) *stallReader {
	return &stallReader{r: r, idle: idle, timer: time.AfterFunc(idle, func() { cancel(ErrStalled) })}
}

func (s *stallReader) Read(p []byte) (int, error) {
	n, err := s.r.Read(p)
	if n > 0 {
		s.timer.Reset(s.idle)
	}
	return n, err
}

func (s *stallReader) stop() { s.timer.Stop() }

func (c *Client) copyBody(resp *http.Response, body io.Reader, req Request, w io.Writer) (int64, error) {
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(body, 64<<10))
		return 0, &HTTPError{Status: resp.StatusCode, RetryAfter: ParseRetryAfter(resp.Header.Get("Retry-After"), time.Now())}
	}
	limit := req.MaxBytes
	if limit <= 0 {
		limit = 512 << 20
	}
	if resp.ContentLength > limit {
		return 0, ErrTooLarge
	}
	head := make([]byte, 512)
	hn, err := io.ReadFull(body, head)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		return 0, err
	}
	head = head[:hn]
	if !Sniff(head, req.Ext) {
		return 0, fmt.Errorf("%w: want %s, got %q", ErrBadContent, req.Ext, http.DetectContentType(head))
	}
	n, err := w.Write(head)
	total := int64(n)
	if err != nil {
		return total, err
	}
	m, err := io.Copy(w, io.LimitReader(body, limit-total+1))
	total += m
	if err != nil {
		return total, err
	}
	if total > limit {
		return total, ErrTooLarge
	}
	if resp.ContentLength >= 0 && total != resp.ContentLength {
		return total, ErrLengthMismatch
	}
	return total, nil
}

// Sniff checks magic bytes for the expected extension family and rejects
// anything that looks like markup.
func Sniff(head []byte, ext string) bool {
	trim := bytes.TrimLeft(head, " \t\r\n\xef\xbb\xbf")
	if len(trim) > 0 && trim[0] == '<' {
		return false
	}
	switch ext {
	case "png":
		return bytes.HasPrefix(head, []byte("\x89PNG\r\n\x1a\n"))
	case "jpg", "jpeg":
		return bytes.HasPrefix(head, []byte{0xFF, 0xD8, 0xFF})
	case "gif":
		return bytes.HasPrefix(head, []byte("GIF87a")) || bytes.HasPrefix(head, []byte("GIF89a"))
	case "webp":
		return len(head) >= 12 && bytes.Equal(head[:4], []byte("RIFF")) && bytes.Equal(head[8:12], []byte("WEBP"))
	case "zip":
		return bytes.HasPrefix(head, []byte("PK\x03\x04"))
	}
	return false
}

// ParseRetryAfter parses delta-seconds or an HTTP date.
func ParseRetryAfter(v string, now time.Time) time.Duration {
	if v == "" {
		return 0
	}
	if s, err := strconv.Atoi(v); err == nil && s >= 0 {
		return time.Duration(s) * time.Second
	}
	if t, err := http.ParseTime(v); err == nil {
		if d := t.Sub(now); d > 0 {
			return d
		}
	}
	return 0
}
