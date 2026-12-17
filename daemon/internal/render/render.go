// Package render turns site folder templates plus work facts into validated,
// Windows-safe relative paths. It is the only place paths are built; every
// path that reaches the filesystem layer passes ValidateRelPath.
package render

import (
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf16"
)

// DefaultMaxLen is the default cap, in UTF-16 code units, of a relative path.
// archiveRoot plus this must stay under the classic Windows MAX_PATH budget.
const DefaultMaxLen = 200

// SegmentMaxLen caps a single sanitized token value.
const SegmentMaxLen = 120

// TempPrefix is reserved for daemon-owned temporary files.
const TempPrefix = ".aether-"

var (
	ErrInvalidTemplate = errors.New("invalid template")
	ErrInvalidPath     = errors.New("invalid path")
	ErrTooLong         = errors.New("path too long")
)

var tokenRe = regexp.MustCompile(`\{([A-Za-z][A-Za-z0-9]*)\}`)

// forbidden are characters Windows refuses in names (plus both separators,
// which are handled separately). ':' also blocks NTFS alternate data streams
// and drive prefixes.
const forbidden = `<>:"|?*\`

// IsReservedName reports whether a path segment is a Windows reserved device
// name. Windows ignores the extension and trailing spaces for this check:
// "nul.txt", "COM1.tar.gz" and "AUX " are all devices.
func IsReservedName(seg string) bool {
	stem := seg
	if i := strings.IndexByte(stem, '.'); i >= 0 {
		stem = stem[:i]
	}
	stem = strings.ToUpper(strings.TrimRight(stem, " "))
	switch stem {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
		return true
	}
	if len(stem) >= 4 && (strings.HasPrefix(stem, "COM") || strings.HasPrefix(stem, "LPT")) {
		d := stem[3:]
		if (len(d) == 1 && d[0] >= '0' && d[0] <= '9') || d == "¹" || d == "²" || d == "³" {
			return true
		}
	}
	return false
}

// SanitizeSegment turns an arbitrary token value into one safe path segment.
// Separators and forbidden characters become '_', control characters are
// dropped, whitespace collapses, trailing dots/spaces are trimmed, bare dot
// names and reserved device names are neutralised.
func SanitizeSegment(v string) string {
	var b strings.Builder
	lastSpace := false
	for _, r := range v {
		switch {
		case unicode.IsSpace(r):
			if !lastSpace {
				b.WriteByte(' ')
			}
			lastSpace = true
		case r < 0x20 || r == 0x7f || (r >= 0x80 && r < 0xa0):
			continue
		case r == '/' || strings.ContainsRune(forbidden, r):
			b.WriteByte('_')
			lastSpace = false
		default:
			b.WriteRune(r)
			lastSpace = false
		}
	}
	s := strings.TrimSpace(b.String())
	if s != "" && strings.Trim(s, ".") == "" {
		return "_"
	}
	s = trimTrailing(truncateRunes(s, SegmentMaxLen))
	if s == "" {
		return ""
	}
	if IsReservedName(s) {
		s = "_" + s
	}
	if strings.HasPrefix(s, TempPrefix) {
		s = "_" + s[1:]
	}
	return s
}

func trimTrailing(s string) string { return strings.TrimRight(s, ". ") }

func truncateRunes(s string, n int) string {
	if n <= 0 {
		return ""
	}
	i := 0
	for pos := range s {
		if i == n {
			return s[:pos]
		}
		i++
	}
	return s
}

// UTF16Len is the Windows path length of s.
func UTF16Len(s string) int {
	n := 0
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	return n
}

// ValidateTemplate checks the literal text of a folder template. Tokens must
// be in allowed; literal text must not form absolute, drive, UNC, device,
// traversal, stream or reserved-name segments.
func ValidateTemplate(tpl string, allowed []string) error {
	if strings.TrimSpace(tpl) == "" {
		return fmt.Errorf("%w: empty", ErrInvalidTemplate)
	}
	if len(tpl) > 512 {
		return fmt.Errorf("%w: too long", ErrInvalidTemplate)
	}
	ok := map[string]bool{}
	for _, a := range allowed {
		ok[a] = true
	}
	for _, m := range tokenRe.FindAllStringSubmatch(tpl, -1) {
		if !ok[m[1]] {
			return fmt.Errorf("%w: unknown token {%s}", ErrInvalidTemplate, m[1])
		}
	}
	if strings.HasPrefix(tpl, "/") {
		return fmt.Errorf("%w: absolute", ErrInvalidTemplate)
	}
	for _, seg := range strings.Split(tpl, "/") {
		lit := tokenRe.ReplaceAllString(seg, "")
		if strings.ContainsAny(lit, "{}") {
			return fmt.Errorf("%w: unbalanced braces", ErrInvalidTemplate)
		}
		for _, r := range lit {
			if r < 0x20 || r == 0x7f || strings.ContainsRune(forbidden, r) {
				return fmt.Errorf("%w: forbidden character %q", ErrInvalidTemplate, r)
			}
		}
		if seg == "" {
			continue // collapsed later
		}
		if !tokenRe.MatchString(seg) {
			t := strings.TrimSpace(seg)
			if t == "." || t == ".." || IsReservedName(t) {
				return fmt.Errorf("%w: segment %q", ErrInvalidTemplate, seg)
			}
		}
	}
	return nil
}

// ValidateRelPath is the final whole-path gate before any filesystem call.
func ValidateRelPath(p string, maxLen int) error {
	if p == "" {
		return fmt.Errorf("%w: empty", ErrInvalidPath)
	}
	if maxLen > 0 && UTF16Len(p) > maxLen {
		return fmt.Errorf("%w: %d > %d", ErrTooLong, UTF16Len(p), maxLen)
	}
	if strings.HasPrefix(p, "/") {
		return fmt.Errorf("%w: absolute", ErrInvalidPath)
	}
	for _, r := range p {
		if r < 0x20 || r == 0x7f || strings.ContainsRune(forbidden, r) {
			return fmt.Errorf("%w: forbidden character %q", ErrInvalidPath, r)
		}
	}
	segs := strings.Split(p, "/")
	for i, seg := range segs {
		switch {
		case seg == "":
			return fmt.Errorf("%w: empty segment", ErrInvalidPath)
		case seg == "." || seg == "..":
			return fmt.Errorf("%w: traversal", ErrInvalidPath)
		case strings.HasSuffix(seg, ".") || strings.HasSuffix(seg, " ") || strings.HasPrefix(seg, " "):
			return fmt.Errorf("%w: leading/trailing dot or space in %q", ErrInvalidPath, seg)
		case IsReservedName(seg):
			return fmt.Errorf("%w: reserved name %q", ErrInvalidPath, seg)
		case UTF16Len(seg) > 255: // NTFS caps a component at 255 UTF-16 units
			return fmt.Errorf("%w: segment too long", ErrInvalidPath)
		case i == len(segs)-1 && strings.HasPrefix(seg, TempPrefix):
			return fmt.Errorf("%w: reserved temp prefix", ErrInvalidPath)
		}
	}
	return nil
}

// Spec is one path to render.
type Spec struct {
	Template    string            // folder template, e.g. "{userName}-{userId}/{workId}-{title}"
	Vars        map[string]string // raw (unsanitised) token values
	Filename    string            // already-safe file name; never truncated
	Truncatable []string          // vars that may be shortened, in no order
	MaxLen      int               // UTF-16 cap of the whole relative path
}

// Render produces the validated relative path for spec. When the path is too
// long it shortens the longest truncatable value first (title before user
// name), so the work ID (in the filename and non-truncatable vars) and the
// extension always survive.
func Render(s Spec) (string, error) {
	if s.MaxLen <= 0 {
		s.MaxLen = DefaultMaxLen
	}
	if err := ValidateRelPath(s.Filename, 0); err != nil || strings.Contains(s.Filename, "/") {
		return "", fmt.Errorf("%w: filename %q", ErrInvalidPath, s.Filename)
	}
	vals := map[string]string{}
	for k, v := range s.Vars {
		vals[k] = SanitizeSegment(v)
	}
	for {
		p := renderOnce(s.Template, vals, s.Filename)
		over := UTF16Len(p) - s.MaxLen
		if over <= 0 {
			if err := ValidateRelPath(p, s.MaxLen); err != nil {
				return "", err
			}
			return p, nil
		}
		var keys []string
		for _, k := range s.Truncatable {
			if vals[k] != "" && strings.Contains(s.Template, "{"+k+"}") {
				keys = append(keys, k)
			}
		}
		if len(keys) == 0 {
			return "", fmt.Errorf("%w: cannot fit %q in %d", ErrTooLong, p, s.MaxLen)
		}
		sort.SliceStable(keys, func(i, j int) bool { return UTF16Len(vals[keys[i]]) > UTF16Len(vals[keys[j]]) })
		// Cut the longest value down towards the runner-up first, so a long
		// title is shortened before a short user name is touched.
		cut := over
		if len(keys) > 1 {
			if diff := UTF16Len(vals[keys[0]]) - UTF16Len(vals[keys[1]]); diff > 0 && diff < over {
				cut = diff
			} else if diff == 0 && over > 1 {
				cut = 1
			}
		}
		vals[keys[0]] = shrink(vals[keys[0]], cut)
	}
}

// shrink removes at least over UTF-16 units from v (rune-safe) and re-trims.
func shrink(v string, over int) string {
	r := []rune(v)
	for over > 0 && len(r) > 0 {
		over -= utf16.RuneLen(r[len(r)-1])
		r = r[:len(r)-1]
	}
	return trimTrailing(strings.TrimSpace(string(r)))
}

func renderOnce(tpl string, vals map[string]string, filename string) string {
	var segs []string
	for _, seg := range strings.Split(tpl, "/") {
		out := tokenRe.ReplaceAllStringFunc(seg, func(m string) string {
			return vals[m[1:len(m)-1]]
		})
		out = trimTrailing(strings.TrimSpace(out))
		if out == "" {
			continue
		}
		if strings.Trim(out, ".") == "" {
			out = "_"
		}
		if IsReservedName(out) {
			out = "_" + out
		}
		segs = append(segs, out)
	}
	segs = append(segs, filename)
	return strings.Join(segs, "/")
}
