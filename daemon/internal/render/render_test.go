package render

import (
	"errors"
	"strings"
	"testing"
)

func TestValidateRelPathRejects(t *testing.T) {
	bad := map[string]string{
		"traversal":         "a/../b.png",
		"dot":               "a/./b.png",
		"leading traversal": "../b.png",
		"ads":               "a/b.png:evil",
		"ads stream":        "a/b.png::$DATA",
		"drive":             "C:/x/b.png",
		"unc":               `\\server\share\b.png`,
		"device":            `\\?\C:\b.png`,
		"device dot":        `\\.\pipe\x`,
		"backslash":         `a\b.png`,
		"absolute":          "/etc/passwd",
		"reserved CON":      "CON/b.png",
		"reserved nul ext":  "a/nul.txt",
		"reserved COM1":     "a/COM1.tar.gz",
		"reserved lpt9":     "lpt9",
		"reserved super":    "COM¹.png",
		"reserved space":    "AUX /b.png",
		"trailing dot":      "a./b.png",
		"trailing space":    "a /b.png",
		"control":           "a\x01/b.png",
		"empty seg":         "a//b.png",
		"temp prefix":       "a/.aether-1.part",
		"star":              "a/*.png",
	}
	for name, p := range bad {
		if err := ValidateRelPath(p, 0); err == nil {
			t.Errorf("%s: %q accepted", name, p)
		}
	}
	for _, p := range []string{"Hatsune Miku/1.png", "a.b/CONSOLE.png", "x/COM10.png", "日本語/作品.jpg"} {
		if err := ValidateRelPath(p, 0); err != nil {
			t.Errorf("%q rejected: %v", p, err)
		}
	}
}

func TestSanitizeSegment(t *testing.T) {
	cases := map[string]string{
		"a/b":            "a_b",
		`a\b`:            "a_b",
		"..":             "_",
		".":              "_",
		"con":            "_con",
		"NUL.txt":        "_NUL.txt",
		"name. . ":       "name",
		"x:y":            "x_y",
		"tab\there":      "tab here",
		"ctl\x00\x1fz":   "ctlz",
		"  spaced  out ": "spaced out",
		".aether-3.part": "_aether-3.part",
		"":               "",
	}
	for in, want := range cases {
		if got := SanitizeSegment(in); got != want {
			t.Errorf("SanitizeSegment(%q) = %q, want %q", in, got, want)
		}
	}
	long := strings.Repeat("あ", 300)
	if got := SanitizeSegment(long); len([]rune(got)) != SegmentMaxLen {
		t.Errorf("long segment not capped: %d", len([]rune(got)))
	}
}

func TestValidateTemplate(t *testing.T) {
	allowed := []string{"userName", "userId", "workId", "title", "character"}
	for _, tpl := range []string{"{userName}-{userId}/{workId}-{title}", "{character}", "Pixiv/{userName}"} {
		if err := ValidateTemplate(tpl, allowed); err != nil {
			t.Errorf("%q: %v", tpl, err)
		}
	}
	for _, tpl := range []string{"../{title}", "/abs/{title}", "C:/{title}", `\\srv\{title}`, "CON/{title}", "{title}:x", "{nope}", "{title", "a/./b", ""} {
		if err := ValidateTemplate(tpl, allowed); !errors.Is(err, ErrInvalidTemplate) {
			t.Errorf("%q accepted (err=%v)", tpl, err)
		}
	}
}

func TestRenderSanitisesTokenValues(t *testing.T) {
	p, err := Render(Spec{
		Template: "{userName}-{userId}/{workId}-{title}",
		Vars:     map[string]string{"userName": "../../evil", "userId": "42", "workId": "123", "title": "CON"},
		Filename: "123_p0.png",
	})
	if err != nil {
		t.Fatal(err)
	}
	if p != ".._.._evil-42/123-_CON/123_p0.png" {
		t.Fatalf("got %q", p)
	}
	p, err = Render(Spec{Template: "{title}", Vars: map[string]string{"title": "con"}, Filename: "1.png"})
	if err != nil || p != "_con/1.png" {
		t.Fatalf("reserved title: %q %v", p, err)
	}
	p, err = Render(Spec{Template: "{character}", Vars: map[string]string{"character": ""}, Filename: "1.png"})
	if err != nil || p != "1.png" {
		t.Fatalf("empty collapse: %q %v", p, err)
	}
}

func TestRenderTruncatesTitleKeepingWorkIDAndExt(t *testing.T) {
	title := strings.Repeat("Long title ", 40)
	p, err := Render(Spec{
		Template:    "{userName}-{userId}/{workId}-{title}",
		Vars:        map[string]string{"userName": "artist", "userId": "42", "workId": "987654321", "title": title},
		Filename:    "987654321_p12.jpeg",
		Truncatable: []string{"title", "userName"},
		MaxLen:      80,
	})
	if err != nil {
		t.Fatal(err)
	}
	if UTF16Len(p) > 80 {
		t.Fatalf("too long: %d %q", UTF16Len(p), p)
	}
	if !strings.HasPrefix(p, "artist-42/987654321-Long title") || !strings.HasSuffix(p, "/987654321_p12.jpeg") {
		t.Fatalf("unexpected: %q", p)
	}
	// impossible budget fails clearly
	if _, err := Render(Spec{Template: "{workId}", Vars: map[string]string{"workId": "1"}, Filename: "1.png", Truncatable: []string{"title"}, MaxLen: 3}); !errors.Is(err, ErrTooLong) {
		t.Fatalf("want ErrTooLong, got %v", err)
	}
}

func TestRenderRejectsBadFilename(t *testing.T) {
	for _, fn := range []string{"a/b.png", "b.png:x", "CON.png", ""} {
		if _, err := Render(Spec{Template: "{title}", Vars: map[string]string{"title": "x"}, Filename: fn}); err == nil {
			t.Errorf("filename %q accepted", fn)
		}
	}
}

func TestSegmentLengthIsUTF16(t *testing.T) {
	// 200 CJK runes = 600 UTF-8 bytes but only 200 UTF-16 units: valid on NTFS.
	if err := ValidateRelPath(strings.Repeat("作", 200)+"/1.png", 0); err != nil {
		t.Fatalf("CJK segment rejected by byte length: %v", err)
	}
	// 128 astral runes = 256 UTF-16 units: over NTFS's 255-unit component cap.
	if err := ValidateRelPath(strings.Repeat("😀", 128)+"/1.png", 0); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("256-unit segment accepted: %v", err)
	}
}
