package logx

import (
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"
)

// MaxAttrLen bounds every string value written to a log file.
const MaxAttrLen = 400

var (
	// URLs inside free text (error strings from net/http embed the request URL).
	urlRe = regexp.MustCompile(`[a-zA-Z][a-zA-Z0-9+.-]*://[^\s"'<>]+`)
	// Per-user profile directories: C:\Users\<name>, /home/<name>, /Users/<name>.
	winHomeRe  = regexp.MustCompile(`(?i)([a-z]:[\\/]+(?:users|documents and settings)[\\/]+)[^\\/\s"']+`)
	unixHomeRe = regexp.MustCompile(`(/(?:home|Users)/)[^/\s"']+`)
)

// Sanitize makes a diagnostic string safe to keep in a log file or to show
// in the userscript activity log: URLs lose their userinfo, query and
// fragment, user profile directory names are replaced by <user>, and the
// result is truncated to max runes (0 = MaxAttrLen).
func Sanitize(s string, max int) string {
	if max <= 0 {
		max = MaxAttrLen
	}
	if strings.Contains(s, "://") {
		s = urlRe.ReplaceAllStringFunc(s, StripURL)
	}
	s = winHomeRe.ReplaceAllString(s, "${1}<user>")
	s = unixHomeRe.ReplaceAllString(s, "${1}<user>")
	return Truncate(s, max)
}

// StripURL keeps scheme://host/path of an absolute URL and drops userinfo,
// query and fragment. Unparsable input is reduced to its scheme.
func StripURL(raw string) string {
	// Trailing punctuation from prose ("...failed: https://x/y.") is not part
	// of the URL.
	trail := ""
	for len(raw) > 0 && strings.ContainsRune(".,;:)]}", rune(raw[len(raw)-1])) {
		trail = raw[len(raw)-1:] + trail
		raw = raw[:len(raw)-1]
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" {
		if i := strings.Index(raw, "://"); i > 0 {
			return raw[:i] + "://<invalid>" + trail
		}
		return "<invalid>" + trail
	}
	if u.Opaque != "" {
		return u.Scheme + ":<opaque>" + trail
	}
	return u.Scheme + "://" + u.Host + u.EscapedPath() + trail
}

// Truncate cuts s to at most max runes, marking the cut with "…".
func Truncate(s string, max int) string {
	if utf8.RuneCountInString(s) <= max {
		return s
	}
	r := []rune(s)
	return string(r[:max-1]) + "…"
}
