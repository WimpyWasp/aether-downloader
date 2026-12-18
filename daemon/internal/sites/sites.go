// Package sites is the site policy registry. A policy owns everything that is
// specific to one site: the exact CDN host and path families, work-ID shape,
// fixed request headers, template tokens and defaults, concurrency, and how
// output file names are derived. Adding a site means adding one policy.
package sites

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/render"
	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

// ErrURLNotAllowed is returned for any CDN descriptor outside the policy.
var ErrURLNotAllowed = errors.New("url not allowed for site")

// ErrInvalidWork is returned for malformed work facts.
var ErrInvalidWork = errors.New("invalid work")

// MaxPixivPageCount bounds PixivMeta.PageCount.
const MaxPixivPageCount = 500

// Sidecar is a daemon-rendered file attached to a work.
type Sidecar struct {
	Role     string
	Filename string
}

// Policy describes one site.
type Policy struct {
	Name             string
	CDNHost          string
	Referer          string // fixed Referer for CDN pulls ("" = none)
	DefaultTemplate  string
	DefaultSkipScope string
	TemplateTokens   []string
	Truncatable      []string
	Extensions       []string
	MaxConcurrent    int
	MinSpacing       time.Duration
	MaxBytes         int64

	workID    *regexp.Regexp
	pathRules []pathRule
	vars      func(w *models.WorkFacts) map[string]string
	filename  func(w *models.WorkFacts, page int, ext string, u *url.URL) string
	sidecars  func(w *models.WorkFacts) []Sidecar
	check     func(w *models.WorkFacts) error
}

type pathRule struct {
	re *regexp.Regexp
	// group indexes: work id, page (0 = page must be 0), extension (0 = zip)
	idGroup, pageGroup, extGroup int
	fixedExt                     string
}

// ValidWorkID reports whether id has this site's work-ID shape.
func (p *Policy) ValidWorkID(id string) bool { return p.workID.MatchString(id) }

// ValidateURL checks that raw is an allowlisted CDN URL for this site that
// belongs to workID/page, and returns the output extension.
func (p *Policy) ValidateURL(raw, workID string, page int) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		// Never wrap *url.Error: it embeds the raw URL (query included).
		return "", fmt.Errorf("%w: invalid url", ErrURLNotAllowed)
	}
	if u.Scheme != "https" || u.Host != p.CDNHost || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" {
		return "", fmt.Errorf("%w: %s", ErrURLNotAllowed, DescribeURL(u))
	}
	path := u.EscapedPath()
	for _, r := range p.pathRules {
		m := r.re.FindStringSubmatch(path)
		if m == nil {
			continue
		}
		if m[r.idGroup] != workID {
			return "", fmt.Errorf("%w: work id mismatch: path %s: want %s, got %s", ErrURLNotAllowed, clip(path), clip(workID), m[r.idGroup])
		}
		gotPage := 0
		if r.pageGroup > 0 {
			gotPage, _ = strconv.Atoi(m[r.pageGroup])
		}
		if gotPage != page {
			return "", fmt.Errorf("%w: page mismatch: path %s: want %d, got %d", ErrURLNotAllowed, clip(path), page, gotPage)
		}
		ext := r.fixedExt
		if r.extGroup > 0 {
			ext = strings.ToLower(m[r.extGroup])
		}
		return ext, nil
	}
	return "", fmt.Errorf("%w: path %s", ErrURLNotAllowed, clip(path))
}

// maxURLDetail bounds the URL part of a refusal detail.
const maxURLDetail = 256

func clip(s string) string {
	if len(s) <= maxURLDetail {
		return s
	}
	return s[:maxURLDetail] + "…"
}

// DescribeURL renders a refused URL for an error detail: scheme://host/path
// only (at most 256 bytes), plus which parts were dropped. Userinfo, query,
// fragment and opaque data are never echoed.
func DescribeURL(u *url.URL) string {
	var s string
	if u.Opaque != "" {
		s = u.Scheme + ":<opaque>"
	} else {
		s = clip(u.Scheme + "://" + u.Host + u.EscapedPath())
	}
	var flags []string
	if u.User != nil {
		flags = append(flags, "userinfo")
	}
	if u.RawQuery != "" || u.ForceQuery {
		flags = append(flags, "query")
	}
	if u.Fragment != "" {
		flags = append(flags, "fragment")
	}
	if u.Opaque != "" {
		flags = append(flags, "opaque")
	}
	if len(flags) > 0 {
		s += " (has " + strings.Join(flags, ", ") + ")"
	}
	return s
}

// ParseURL extracts the work ID, page and extension from an allowlisted CDN
// URL (used by `aetherd probe --live-cdn`).
func (p *Policy) ParseURL(raw string) (workID string, page int, ext string, err error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", 0, "", fmt.Errorf("%w: invalid url", ErrURLNotAllowed)
	}
	for _, r := range p.pathRules {
		if m := r.re.FindStringSubmatch(u.EscapedPath()); m != nil {
			workID = m[r.idGroup]
			if r.pageGroup > 0 {
				page, _ = strconv.Atoi(m[r.pageGroup])
			}
			ext, err = p.ValidateURL(raw, workID, page)
			return workID, page, ext, err
		}
	}
	return "", 0, "", fmt.Errorf("%w: %s", ErrURLNotAllowed, DescribeURL(u))
}

// ValidateWork checks the work's ID, its site metadata and every descriptor.
func (p *Policy) ValidateWork(w *models.WorkFacts) error {
	if !p.ValidWorkID(w.WorkID) {
		return fmt.Errorf("%w: work id %q", ErrInvalidWork, w.WorkID)
	}
	if len(w.Outputs) == 0 || len(w.Outputs) > 500 {
		return fmt.Errorf("%w: %d outputs", ErrInvalidWork, len(w.Outputs))
	}
	if len(w.Title) > 1024 {
		return fmt.Errorf("%w: title too long", ErrInvalidWork)
	}
	if err := p.check(w); err != nil {
		return err
	}
	seen := map[int]bool{}
	for _, o := range w.Outputs {
		if seen[o.Page] {
			return fmt.Errorf("%w: duplicate page %d", ErrInvalidWork, o.Page)
		}
		seen[o.Page] = true
		if _, err := p.ValidateURL(o.URL, w.WorkID, o.Page); err != nil {
			return err
		}
	}
	return nil
}

// Vars returns raw template values for w.
func (p *Policy) Vars(w *models.WorkFacts) map[string]string { return p.vars(w) }

// MediaFilename returns the safe file name of a media output.
func (p *Policy) MediaFilename(w *models.WorkFacts, page int, rawURL, ext string) string {
	u, _ := url.Parse(rawURL)
	return p.filename(w, page, ext, u)
}

// Sidecars lists daemon-rendered files for w.
func (p *Policy) Sidecars(w *models.WorkFacts) []Sidecar { return p.sidecars(w) }

// RenderPath renders tpl + filename for w within maxLen.
func (p *Policy) RenderPath(tpl string, w *models.WorkFacts, filename string, maxLen int) (string, error) {
	return render.Render(render.Spec{
		Template:    tpl,
		Vars:        p.vars(w),
		Filename:    filename,
		Truncatable: p.Truncatable,
		MaxLen:      maxLen,
	})
}

// ValidateTemplate validates a user folder template for this site.
func (p *Policy) ValidateTemplate(tpl string) error {
	return render.ValidateTemplate(tpl, p.TemplateTokens)
}

// Registry maps site names to policies.
type Registry struct{ m map[string]*Policy }

// Get returns the policy for name.
func (r *Registry) Get(name string) (*Policy, bool) {
	p, ok := r.m[name]
	return p, ok
}

// Names lists registered sites.
func (r *Registry) Names() []string {
	out := make([]string, 0, len(r.m))
	for k := range r.m {
		out = append(out, k)
	}
	return out
}

// Default returns the built-in registry (zerochan, pixiv).
func Default() *Registry {
	return &Registry{m: map[string]*Policy{"zerochan": Zerochan(), "pixiv": Pixiv()}}
}

var idRe = regexp.MustCompile(`^[1-9][0-9]{0,11}$`)

// Zerochan returns the Zerochan policy.
func Zerochan() *Policy {
	return &Policy{
		Name:             "zerochan",
		CDNHost:          "static.zerochan.net",
		DefaultTemplate:  "zerochan/{character}",
		DefaultSkipScope: models.SkipFolder,
		TemplateTokens:   []string{"workId", "character", "tag", "title"},
		Truncatable:      []string{"title", "character", "tag"},
		Extensions:       []string{"jpg", "jpeg", "png", "gif", "webp"},
		MaxConcurrent:    2,
		MinSpacing:       500 * time.Millisecond,
		MaxBytes:         256 << 20,
		workID:           idRe,
		pathRules: []pathRule{
			// name-embedded: /<Name>.full.<id>.<ext>
			{re: regexp.MustCompile(`^/[A-Za-z0-9._~%+()!',;&@=$-]{0,220}\.full\.([1-9][0-9]{0,11})\.(jpg|jpeg|png|gif|webp)$`), idGroup: 1, extGroup: 2},
			// hash-path: /full/<xx>/<yy>/<id>.<ext>
			{re: regexp.MustCompile(`^/full/[0-9]{1,4}/[0-9]{1,4}/([1-9][0-9]{0,11})\.(jpg|jpeg|png|gif|webp)$`), idGroup: 1, extGroup: 2},
		},
		vars: func(w *models.WorkFacts) map[string]string {
			v := map[string]string{"workId": w.WorkID, "title": w.Title}
			if z := w.Zerochan; z != nil {
				v["character"] = z.Character
				v["tag"] = z.Tag
			}
			return v
		},
		filename: func(w *models.WorkFacts, _ int, ext string, u *url.URL) string {
			fallback := w.WorkID + "." + ext
			if u == nil {
				return fallback
			}
			base := u.Path[strings.LastIndexByte(u.Path, '/')+1:]
			if render.UTF16Len(base) > 100 {
				return fallback
			}
			name := render.SanitizeSegment(base)
			if strings.HasPrefix(name, ".") { // nameless /.full.<id>.<ext>
				return fallback
			}
			if !strings.HasSuffix(strings.ToLower(name), "."+ext) || !strings.Contains(name, w.WorkID) {
				return fallback
			}
			if render.ValidateRelPath(name, 0) != nil {
				return fallback
			}
			return name
		},
		sidecars: func(*models.WorkFacts) []Sidecar { return nil },
		check: func(w *models.WorkFacts) error {
			if w.Pixiv != nil {
				return fmt.Errorf("%w: pixiv facts on zerochan work", ErrInvalidWork)
			}
			for _, o := range w.Outputs {
				if o.Page != 0 {
					return fmt.Errorf("%w: zerochan works have one page", ErrInvalidWork)
				}
			}
			return nil
		},
	}
}

// Pixiv returns the Pixiv policy.
func Pixiv() *Policy {
	return &Policy{
		Name:             "pixiv",
		CDNHost:          "i.pximg.net",
		Referer:          "https://www.pixiv.net/",
		DefaultTemplate:  "pixiv/{userName}-{userId}/{workId}-{title}",
		DefaultSkipScope: models.SkipWork,
		TemplateTokens:   []string{"workId", "userId", "userName", "title", "type", "date"},
		Truncatable:      []string{"title", "userName"},
		Extensions:       []string{"jpg", "jpeg", "png", "gif", "zip"},
		MaxConcurrent:    1,
		MinSpacing:       0,
		MaxBytes:         1 << 30,
		workID:           idRe,
		pathRules: []pathRule{
			{re: regexp.MustCompile(`^/img-original/img/[0-9]{4}/[0-9]{2}/[0-9]{2}/[0-9]{2}/[0-9]{2}/[0-9]{2}/([1-9][0-9]{0,11})(?:-[0-9a-f]{32})?_p([0-9]{1,4})\.(jpg|jpeg|png|gif)$`), idGroup: 1, pageGroup: 2, extGroup: 3},
			{re: regexp.MustCompile(`^/img-zip-ugoira/img/[0-9]{4}/[0-9]{2}/[0-9]{2}/[0-9]{2}/[0-9]{2}/[0-9]{2}/([1-9][0-9]{0,11})_ugoira[0-9]{2,5}x[0-9]{2,5}\.zip$`), idGroup: 1, fixedExt: "zip"},
		},
		vars: func(w *models.WorkFacts) map[string]string {
			v := map[string]string{"workId": w.WorkID, "title": w.Title}
			if m := w.Pixiv; m != nil {
				v["userId"] = m.UserID
				v["userName"] = m.UserName
				v["type"] = m.Type
				if len(m.CreateDate) >= 10 {
					v["date"] = m.CreateDate[:10]
				}
			}
			return v
		},
		filename: func(w *models.WorkFacts, page int, ext string, _ *url.URL) string {
			if ext == "zip" {
				return w.WorkID + "_ugoira.zip"
			}
			pages := len(w.Outputs)
			if w.Pixiv != nil && w.Pixiv.PageCount > pages {
				pages = w.Pixiv.PageCount
			}
			if pages <= 1 {
				return w.WorkID + "." + ext
			}
			return fmt.Sprintf("%s_p%d.%s", w.WorkID, page, ext)
		},
		sidecars: func(w *models.WorkFacts) []Sidecar {
			s := []Sidecar{{Role: models.RoleMeta, Filename: w.WorkID + "-meta.toml"}}
			if w.Pixiv != nil && w.Pixiv.Ugoira != nil && len(w.Pixiv.Ugoira.Frames) > 0 {
				s = append(s, Sidecar{Role: models.RoleFrames, Filename: w.WorkID + "_ugoira_frames.json"})
			}
			return s
		},
		check: func(w *models.WorkFacts) error {
			m := w.Pixiv
			if m == nil || w.Zerochan != nil {
				return fmt.Errorf("%w: pixiv facts required", ErrInvalidWork)
			}
			if !idRe.MatchString(m.UserID) {
				return fmt.Errorf("%w: user id %q", ErrInvalidWork, m.UserID)
			}
			switch m.Type {
			case "illustration", "manga", "ugoira":
			default:
				return fmt.Errorf("%w: type %q", ErrInvalidWork, m.Type)
			}
			zips := 0
			for _, o := range w.Outputs {
				if isZipURL(o.URL) {
					zips++
				}
			}
			// Bounded before the ugoira return so no work type bypasses it:
			// the works lookup reads pageCount as the expected total.
			if m.PageCount < 0 || m.PageCount > MaxPixivPageCount {
				return fmt.Errorf("%w: pageCount %d", ErrInvalidWork, m.PageCount)
			}
			if m.Type == "ugoira" {
				// An ugoira is exactly one frame ZIP plus its timing table.
				if m.Ugoira == nil || len(m.Ugoira.Frames) == 0 {
					return fmt.Errorf("%w: ugoira requires a non-empty frame table", ErrInvalidWork)
				}
				if len(m.Ugoira.Frames) > 10000 {
					return fmt.Errorf("%w: too many frames", ErrInvalidWork)
				}
				if len(w.Outputs) != 1 || zips != 1 {
					return fmt.Errorf("%w: ugoira requires exactly one .zip output", ErrInvalidWork)
				}
				return nil
			}
			if zips > 0 {
				return fmt.Errorf("%w: .zip output on a %s work", ErrInvalidWork, m.Type)
			}
			if m.Ugoira != nil {
				return fmt.Errorf("%w: ugoira frames on a %s work", ErrInvalidWork, m.Type)
			}
			return nil
		},
	}
}

func isZipURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && strings.HasSuffix(strings.ToLower(u.Path), ".zip")
}

// PlanWork renders every output of w (CDN media plus daemon sidecars) under
// the folder template tpl. All descriptors are validated first. Every output
// of one work lands in ONE folder: the folder is rendered once against the
// longest file name, so truncation can never split media and sidecars into
// differently shortened directories.
func (p *Policy) PlanWork(tpl string, w *models.WorkFacts, maxLen int) ([]models.Output, error) {
	if err := p.ValidateWork(w); err != nil {
		return nil, err
	}
	var outs []models.Output
	var names []string
	for _, o := range w.Outputs {
		ext, err := p.ValidateURL(o.URL, w.WorkID, o.Page)
		if err != nil {
			return nil, err
		}
		names = append(names, p.MediaFilename(w, o.Page, o.URL, ext))
		outs = append(outs, models.Output{
			Site: p.Name, WorkID: w.WorkID, Role: models.RoleMedia, Page: o.Page, URL: o.URL,
			Inferred: o.Inferred && p.Name == "zerochan", Ext: ext,
		})
	}
	for _, sc := range p.Sidecars(w) {
		names = append(names, sc.Filename)
		ext := sc.Filename[strings.LastIndexByte(sc.Filename, '.')+1:]
		outs = append(outs, models.Output{Site: p.Name, WorkID: w.WorkID, Role: sc.Role, Ext: ext})
	}
	folder, err := p.WorkFolder(tpl, w, names, maxLen)
	if err != nil {
		return nil, err
	}
	for i := range outs {
		rel, err := JoinInFolder(folder, names[i], maxLen)
		if err != nil {
			return nil, err
		}
		outs[i].RelPath = rel
	}
	return outs, nil
}

// WorkFolder renders the shared folder of a work, sized so that the longest
// of names still fits within maxLen. It returns "" when the template renders
// no folder segments.
func (p *Policy) WorkFolder(tpl string, w *models.WorkFacts, names []string, maxLen int) (string, error) {
	longest := ""
	for _, n := range names {
		if render.UTF16Len(n) > render.UTF16Len(longest) {
			longest = n
		}
	}
	if longest == "" {
		return "", fmt.Errorf("%w: no outputs", ErrInvalidWork)
	}
	rel, err := p.RenderPath(tpl, w, longest, maxLen)
	if err != nil {
		return "", err
	}
	if i := strings.LastIndexByte(rel, '/'); i >= 0 {
		return rel[:i], nil
	}
	return "", nil
}

// JoinInFolder places a file name in a rendered work folder and validates
// the result against maxLen (0 = render.DefaultMaxLen).
func JoinInFolder(folder, name string, maxLen int) (string, error) {
	if maxLen <= 0 {
		maxLen = render.DefaultMaxLen
	}
	rel := name
	if folder != "" {
		rel = folder + "/" + name
	}
	if err := render.ValidateRelPath(rel, maxLen); err != nil {
		return "", err
	}
	return rel, nil
}
