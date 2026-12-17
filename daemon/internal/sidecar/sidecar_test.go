package sidecar

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/pelletier/go-toml/v2"

	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

func work() *models.WorkFacts {
	return &models.WorkFacts{
		WorkID:  "111",
		Title:   `Title "quoted" \ back`,
		Outputs: []models.OutputFacts{{Page: 0}, {Page: 1}},
		Pixiv: &models.PixivMeta{
			UserID: "5", UserName: "artist", Type: "manga", AIGenerated: true,
			Tags: []string{"オリジナル", "girl"}, TagsTranslated: []string{"original", "girl"},
			Description: "line1<br />line2 &amp; <a href=\"x\">link</a>",
			Width:       100, Height: 200, Bookmarks: 3, Likes: 4, Views: 5,
			CreateDate: "2024-01-01T00:00:00+00:00", UploadDate: "2024-01-02T00:00:00+00:00",
			Ugoira: &models.UgoiraFrames{MimeType: "image/jpeg", Frames: []models.UgoiraFrame{{File: "000000.jpg", Delay: 40}, {File: "000001.jpg", Delay: 120}}},
		},
	}
}

func TestPixivTOMLRootKeysRoundTrip(t *testing.T) {
	b, err := PixivTOML(work())
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	// root keys precede the first table header
	firstTable := strings.Index(s, "\n[")
	for _, k := range []string{"\ntags = ", "\ntags_translated = ", "\ndescription = "} {
		i := strings.Index(s, k)
		if i < 0 || i > firstTable {
			t.Fatalf("%q not before first table in:\n%s", k, s)
		}
	}
	var generic map[string]any
	if err := toml.Unmarshal(b, &generic); err != nil {
		t.Fatal(err)
	}
	tags, ok := generic["tags"].([]any)
	if !ok || len(tags) != 2 || tags[0] != "オリジナル" {
		t.Fatalf("root tags: %#v", generic["tags"])
	}
	if _, ok := generic["tags_translated"].([]any); !ok {
		t.Fatalf("root tags_translated missing")
	}
	if generic["description"] != "line1\nline2 & link" {
		t.Fatalf("root description: %#v", generic["description"])
	}
	dates := generic["dates"].(map[string]any)
	for _, k := range []string{"tags", "tags_translated", "description"} {
		if _, bad := dates[k]; bad {
			t.Fatalf("%s leaked under [dates]", k)
		}
	}
	if generic["title"] != `Title "quoted" \ back` || generic["ai_generated"] != true {
		t.Fatalf("scalars: %#v", generic)
	}
	var typed PixivMeta
	if err := toml.Unmarshal(b, &typed); err != nil {
		t.Fatal(err)
	}
	if typed.Creator.ID != "5" || typed.Dimensions.PageCount != 2 || typed.Dates.Uploaded == "" {
		t.Fatalf("typed: %+v", typed)
	}
}

func TestUgoiraFramesJSON(t *testing.T) {
	b, err := UgoiraFramesJSON(work())
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		MimeType string `json:"mime_type"`
		Frames   []struct {
			File  string `json:"file"`
			Delay int    `json:"delay"`
		} `json:"frames"`
	}
	if err := json.Unmarshal(b, &got); err != nil || got.MimeType != "image/jpeg" || len(got.Frames) != 2 || got.Frames[1].Delay != 120 {
		t.Fatalf("%v %+v", err, got)
	}
}
