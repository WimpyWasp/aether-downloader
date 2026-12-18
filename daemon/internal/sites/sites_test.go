package sites

import (
	"errors"
	"strings"
	"testing"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/render"

	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

func TestZerochanURLs(t *testing.T) {
	p := Zerochan()
	ok := map[string]string{
		"https://static.zerochan.net/Hatsune.Miku.full.3912345.png":                  "png",
		"https://static.zerochan.net/Perth.%28Kantai.Collection%29.full.3912345.jpg": "jpg",
		"https://static.zerochan.net/full/12/34/3912345.webp":                        "webp",
		"https://static.zerochan.net:443/Hatsune.Miku.full.3912345.gif":              "",
		"https://static.zerochan.net/Hatsune.Miku.full.3912345.png?x=1":              "",
		"http://static.zerochan.net/Hatsune.Miku.full.3912345.png":                   "",
		"https://i.pximg.net/img-original/img/2024/01/02/03/04/05/3912345_p0.png":    "",
		"https://static.zerochan.net.evil.com/Hatsune.Miku.full.3912345.png":         "",
		"https://user@static.zerochan.net/Hatsune.Miku.full.3912345.png":             "",
		"https://static.zerochan.net/Hatsune.Miku.full.999.png":                      "",
		"https://static.zerochan.net/../Hatsune.Miku.full.3912345.png":               "",
		"https://static.zerochan.net/Hatsune.Miku.600.3912345.png":                   "",
		"https://static.zerochan.net/Hatsune.Miku.full.3912345.html":                 "",
	}
	for u, want := range ok {
		got, err := p.ValidateURL(u, "3912345", 0)
		if want == "" {
			if err == nil || !errors.Is(err, ErrURLNotAllowed) {
				t.Errorf("%s accepted (%q)", u, got)
			}
			continue
		}
		if err != nil || got != want {
			t.Errorf("%s: got %q %v want %q", u, got, err, want)
		}
	}
	w := &models.WorkFacts{WorkID: "3912345", Outputs: []models.OutputFacts{{URL: "https://static.zerochan.net/Perth.%28Kantai.Collection%29.full.3912345.jpg"}}}
	if fn := p.MediaFilename(w, 0, w.Outputs[0].URL, "jpg"); fn != "Perth.(Kantai.Collection).full.3912345.jpg" {
		t.Errorf("filename %q", fn)
	}
}

func TestPixivHashedOriginal(t *testing.T) {
	p := Pixiv()
	const base = "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/111-"
	const hash = "0123456789abcdef0123456789abcdef"
	const raw = base + hash + "_p3.jpg"
	id, page, ext, err := p.ParseURL(raw)
	if err != nil || id != "111" || page != 3 || ext != "jpg" {
		t.Fatalf("hashed original: %q %d %q %v", id, page, ext, err)
	}
	for _, u := range []string{
		base + hash[1:] + "_p3.jpg",
		base + hash + "0_p3.jpg",
		base + "z" + hash[1:] + "_p3.jpg",
		base + hash + "_p2.jpg",
		strings.Replace(raw, "111-", "112-", 1),
		raw + "?query=1",
	} {
		if _, err := p.ValidateURL(u, "111", 3); !errors.Is(err, ErrURLNotAllowed) {
			t.Errorf("accepted %s", u)
		}
	}
}

func TestPixivURLsAndCrossSite(t *testing.T) {
	p := Pixiv()
	if ext, err := p.ValidateURL("https://i.pximg.net/img-original/img/2024/01/02/03/04/05/111_p3.png", "111", 3); err != nil || ext != "png" {
		t.Fatalf("page url: %q %v", ext, err)
	}
	if ext, err := p.ValidateURL("https://i.pximg.net/img-zip-ugoira/img/2024/01/02/03/04/05/111_ugoira1920x1080.zip", "111", 0); err != nil || ext != "zip" {
		t.Fatalf("ugoira: %q %v", ext, err)
	}
	for _, u := range []string{
		"https://i.pximg.net/img-original/img/2024/01/02/03/04/05/111_p3.png", // wrong page below
		"https://static.zerochan.net/Hatsune.Miku.full.111.png",
		"https://i.pximg.net/c/600x600/img-master/img/2024/01/02/03/04/05/111_p0_master1200.jpg",
	} {
		if _, err := p.ValidateURL(u, "111", 0); err == nil {
			t.Errorf("%s accepted", u)
		}
	}
	// zerochan policy rejects pixiv CDN
	if _, err := Zerochan().ValidateURL("https://i.pximg.net/img-original/img/2024/01/02/03/04/05/111_p0.png", "111", 0); err == nil {
		t.Error("zerochan accepted pixiv CDN")
	}
	w := &models.WorkFacts{WorkID: "111", Pixiv: &models.PixivMeta{UserID: "5", Type: "manga", PageCount: 2}}
	if fn := p.MediaFilename(w, 1, "", "jpg"); fn != "111_p1.jpg" {
		t.Errorf("multi page name %q", fn)
	}
	w.Pixiv.PageCount = 1
	w.Outputs = []models.OutputFacts{{}}
	if fn := p.MediaFilename(w, 0, "", "png"); fn != "111.png" {
		t.Errorf("single page name %q", fn)
	}
	if err := p.ValidateWork(&models.WorkFacts{WorkID: "111", Outputs: w.Outputs}); err == nil {
		t.Error("pixiv work without facts accepted")
	}
}

func TestPolicyPolish(t *testing.T) {
	z := Zerochan()
	for _, u := range []string{
		"https://static.zerochan.net/Kuroko,.Tetsuya.full.3912345.png",
		"https://static.zerochan.net/Tom.&.Jerry.full.3912345.jpg",
		"https://static.zerochan.net/.full.3912345.webp",
	} {
		if _, err := z.ValidateURL(u, "3912345", 0); err != nil {
			t.Errorf("%s rejected: %v", u, err)
		}
	}
	nameless := &models.WorkFacts{WorkID: "3912345"}
	if fn := z.MediaFilename(nameless, 0, "https://static.zerochan.net/.full.3912345.webp", "webp"); fn != "3912345.webp" {
		t.Errorf("nameless filename %q", fn)
	}
	if _, err := z.ValidateURL("https://static.zerochan.net/a/b.full.3912345.png", "3912345", 0); err == nil {
		t.Error("slash in name accepted")
	}
	if z.DefaultTemplate != "zerochan/{character}" || Pixiv().DefaultTemplate != "pixiv/{userName}-{userId}/{workId}-{title}" {
		t.Error("default templates must be prefixed with the site folder")
	}
	p := Pixiv()
	if err := p.ValidateTemplate("pixiv/{date}/{workId}"); err != nil {
		t.Fatalf("date token: %v", err)
	}
	w := &models.WorkFacts{WorkID: "111", Pixiv: &models.PixivMeta{UserID: "5", Type: "illustration", CreateDate: "2024-01-02T03:04:05+09:00"}}
	if v := p.Vars(w); v["date"] != "2024-01-02" {
		t.Errorf("date var %q", v["date"])
	}
	w.Pixiv.CreateDate = "2024"
	if v := p.Vars(w); v["date"] != "" {
		t.Errorf("short date var %q", v["date"])
	}
}

const ugoiraURL = "https://i.pximg.net/img-zip-ugoira/img/2024/01/02/03/04/05/111_ugoira1920x1080.zip"
const pageURL = "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/111_p0.png"

func TestPixivUgoiraPolicy(t *testing.T) {
	p := Pixiv()
	frames := &models.UgoiraFrames{MimeType: "image/jpeg", Frames: []models.UgoiraFrame{{File: "000000.jpg", Delay: 40}}}
	work := func(typ string, u *models.UgoiraFrames, urls ...string) *models.WorkFacts {
		w := &models.WorkFacts{WorkID: "111", Pixiv: &models.PixivMeta{UserID: "5", Type: typ, Ugoira: u}}
		for i, x := range urls {
			w.Outputs = append(w.Outputs, models.OutputFacts{Page: i, URL: x})
		}
		return w
	}
	if err := p.ValidateWork(work("ugoira", frames, ugoiraURL)); err != nil {
		t.Fatalf("valid ugoira rejected: %v", err)
	}
	bad := map[string]*models.WorkFacts{
		"ugoira without frames":    work("ugoira", nil, ugoiraURL),
		"ugoira with empty frames": work("ugoira", &models.UgoiraFrames{MimeType: "image/jpeg"}, ugoiraURL),
		"ugoira with image page":   work("ugoira", frames, pageURL),
		"ugoira zip plus page":     work("ugoira", frames, ugoiraURL, "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/111_p1.png"),
		"illustration with zip":    work("illustration", nil, ugoiraURL),
		"illustration with frames": work("illustration", frames, pageURL),
	}
	for name, w := range bad {
		if err := p.ValidateWork(w); !errors.Is(err, ErrInvalidWork) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestPlanWorkSharesOneFolder(t *testing.T) {
	p := Pixiv()
	frames := &models.UgoiraFrames{MimeType: "image/jpeg", Frames: []models.UgoiraFrame{{File: "000000.jpg", Delay: 40}}}
	// A title long enough that truncation must kick in; the sidecar names
	// (111_ugoira_frames.json) are longer than the media name (111_ugoira.zip).
	w := &models.WorkFacts{WorkID: "111", Title: strings.Repeat("T", 300),
		Outputs: []models.OutputFacts{{URL: ugoiraURL}},
		Pixiv:   &models.PixivMeta{UserID: "5", UserName: "artist", Type: "ugoira", Ugoira: frames}}
	for _, maxLen := range []int{60, 61, 62, 63, 80, 200} {
		outs, err := p.PlanWork(p.DefaultTemplate, w, maxLen)
		if err != nil || len(outs) != 3 {
			t.Fatalf("maxLen %d: %v %d", maxLen, err, len(outs))
		}
		dir := func(s string) string { return s[:strings.LastIndexByte(s, '/')] }
		for _, o := range outs {
			if dir(o.RelPath) != dir(outs[0].RelPath) {
				t.Fatalf("maxLen %d: split folders %q vs %q", maxLen, o.RelPath, outs[0].RelPath)
			}
			if n := render.UTF16Len(o.RelPath); n > maxLen {
				t.Fatalf("maxLen %d: %q is %d long", maxLen, o.RelPath, n)
			}
		}
	}
}

// Refusal details never echo the raw URL: a parse failure says only
// "invalid url" (url.Error would embed it), and other refusals keep
// scheme://host/path plus which parts were dropped.
func TestURLRefusalDetailIsSanitized(t *testing.T) {
	p, _ := Default().Get("pixiv")
	_, err := p.ValidateURL("https://i.pximg.net/a b%zz?tok=SECRET", "1", 0)
	if err == nil || strings.Contains(err.Error(), "SECRET") || !strings.Contains(err.Error(), "invalid url") {
		t.Fatalf("parse failure detail: %v", err)
	}
	_, err = p.ValidateURL("https://me:pw@evil.example/x.png?tok=SECRET#frag", "1", 0)
	if err == nil || strings.Contains(err.Error(), "SECRET") || strings.Contains(err.Error(), "pw") ||
		!strings.Contains(err.Error(), "https://evil.example/x.png (has userinfo, query, fragment)") {
		t.Fatalf("host refusal detail: %v", err)
	}
	_, err = p.ValidateURL("https://i.pximg.net/img-original/img/2024/01/02/03/04/05/200_p1.png", "201", 0)
	if err == nil || !strings.Contains(err.Error(), "want 201, got 200") {
		t.Fatalf("work id mismatch detail: %v", err)
	}
	_, err = p.ValidateURL("https://i.pximg.net/img-original/img/2024/01/02/03/04/05/200_p1.png", "200", 0)
	if err == nil || !strings.Contains(err.Error(), "page mismatch") || !strings.Contains(err.Error(), "want 0, got 1") {
		t.Fatalf("page mismatch detail: %v", err)
	}
}
