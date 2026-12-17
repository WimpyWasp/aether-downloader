// Package sidecar renders the daemon-owned metadata files that sit next to
// media: Pixiv "-meta.toml" and "_ugoira_frames.json".
package sidecar

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/pelletier/go-toml/v2"

	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

// PixivMeta is the -meta.toml document. Root keys are declared before the
// first table field, so go-toml emits them above [creator]. That ordering is
// what keeps tags/description at the document root (MV3 bug #2 put them
// inside [dates]).
type PixivMeta struct {
	ID             string     `toml:"id"`
	URL            string     `toml:"url"`
	Title          string     `toml:"title"`
	Type           string     `toml:"type"`
	AIGenerated    bool       `toml:"ai_generated"`
	Tags           []string   `toml:"tags"`
	TagsTranslated []string   `toml:"tags_translated"`
	Description    string     `toml:"description"`
	Creator        Creator    `toml:"creator"`
	Dimensions     Dimensions `toml:"dimensions"`
	Stats          Stats      `toml:"stats"`
	Dates          Dates      `toml:"dates"`
}

// Creator is [creator].
type Creator struct {
	Name string `toml:"name"`
	ID   string `toml:"id"`
}

// Dimensions is [dimensions].
type Dimensions struct {
	Width     int `toml:"width"`
	Height    int `toml:"height"`
	PageCount int `toml:"page_count"`
}

// Stats is [stats].
type Stats struct {
	Bookmarks int `toml:"bookmarks"`
	Likes     int `toml:"likes"`
	Views     int `toml:"views"`
}

// Dates is [dates].
type Dates struct {
	Created  string `toml:"created"`
	Uploaded string `toml:"uploaded"`
}

var (
	brRe  = regexp.MustCompile(`(?i)<br\s*/?>`)
	tagRe = regexp.MustCompile(`<[^>]+>`)
)

// StripHTML turns Pixiv caption HTML into plain text.
func StripHTML(s string) string {
	s = brRe.ReplaceAllString(s, "\n")
	s = tagRe.ReplaceAllString(s, "")
	r := strings.NewReplacer("&amp;", "&", "&lt;", "<", "&gt;", ">", "&quot;", `"`, "&#39;", "'", "&#039;", "'")
	return strings.TrimSpace(r.Replace(s))
}

// PixivTOML renders the -meta.toml bytes for a Pixiv work.
func PixivTOML(w *models.WorkFacts) ([]byte, error) {
	m := w.Pixiv
	if m == nil {
		return nil, errors.New("sidecar: missing pixiv facts")
	}
	pages := m.PageCount
	if pages == 0 {
		pages = len(w.Outputs)
	}
	doc := PixivMeta{
		ID:             w.WorkID,
		URL:            "https://www.pixiv.net/artworks/" + w.WorkID,
		Title:          w.Title,
		Type:           m.Type,
		AIGenerated:    m.AIGenerated,
		Tags:           nonNil(m.Tags),
		TagsTranslated: nonNil(m.TagsTranslated),
		Description:    StripHTML(m.Description),
		Creator:        Creator{Name: m.UserName, ID: m.UserID},
		Dimensions:     Dimensions{Width: m.Width, Height: m.Height, PageCount: pages},
		Stats:          Stats{Bookmarks: m.Bookmarks, Likes: m.Likes, Views: m.Views},
		Dates:          Dates{Created: m.CreateDate, Uploaded: m.UploadDate},
	}
	var buf bytes.Buffer
	enc := toml.NewEncoder(&buf)
	enc.SetIndentTables(false)
	if err := enc.Encode(doc); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// UgoiraFramesJSON renders _ugoira_frames.json (same shape as MV3 wrote).
func UgoiraFramesJSON(w *models.WorkFacts) ([]byte, error) {
	if w.Pixiv == nil || w.Pixiv.Ugoira == nil {
		return nil, errors.New("sidecar: missing ugoira frames")
	}
	b, err := json.MarshalIndent(w.Pixiv.Ugoira, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}

// Render returns the bytes of the sidecar with the given role.
func Render(role string, w *models.WorkFacts) ([]byte, error) {
	switch role {
	case models.RoleMeta:
		return PixivTOML(w)
	case models.RoleFrames:
		return UgoiraFramesJSON(w)
	}
	return nil, errors.New("sidecar: unknown role " + role)
}
