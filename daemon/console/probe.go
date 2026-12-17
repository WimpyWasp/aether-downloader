package console

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/config"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fetch"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fsx"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/lock"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/render"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/sites"
)

type prober struct {
	out   io.Writer
	fails int
}

func (p *prober) check(name string, err error, detail string) {
	if err != nil {
		p.fails++
		fmt.Fprintf(p.out, "FAIL  %-34s %v\n", name, err)
		return
	}
	fmt.Fprintf(p.out, "PASS  %-34s %s\n", name, detail)
}

func (p *prober) info(name, detail string) { fmt.Fprintf(p.out, "INFO  %-34s %s\n", name, detail) }

// cmdProbe runs the local D0 checks: archive volume + os.Root link/remove
// semantics, path validation (ADS, reserved names), single-instance lock and
// re-wake, and optionally real CDN pulls (--live-cdn).
func cmdProbe(args []string, stdout io.Writer) int {
	fs := flag.NewFlagSet("probe", flag.ContinueOnError)
	archive := fs.String("archive", "", "directory to test (default: archiveRoot from config, else data dir)")
	live := fs.Bool("live-cdn", false, "also pull real CDN URLs")
	pixivURL := fs.String("pixiv-url", "", "an i.pximg.net img-original or ugoira zip URL")
	zerochanURL := fs.String("zerochan-url", "", "a static.zerochan.net full-size URL")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	p := &prober{out: stdout}
	dataDir, err := config.DataDir()
	p.check("data dir", err, dataDir)
	if err != nil {
		return 1
	}
	dir := *archive
	if dir == "" {
		if cfg, err := config.Load(dataDir); err == nil && cfg.ArchiveRoot != "" {
			dir = cfg.ArchiveRoot
		} else {
			dir = dataDir
		}
	}
	probeFS(p, dir)
	probePaths(p)
	probeLock(p)
	if *live {
		probeCDN(p, dataDir, *pixivURL, *zerochanURL)
	}
	fmt.Fprintf(stdout, "\n%d failure(s)\n", p.fails)
	if p.fails > 0 {
		return 1
	}
	return 0
}

func probeFS(p *prober, dir string) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		p.check("archive dir", err, "")
		return
	}
	fsName, err := fsx.CheckVolume(dir)
	p.check("archive volume (Windows: local NTFS)", err, fsName+" @ "+dir)
	sub := filepath.Join(dir, ".aether-probe-"+strconv.Itoa(os.Getpid()))
	if err := os.MkdirAll(sub, 0o755); err != nil {
		p.check("probe dir", err, "")
		return
	}
	defer os.RemoveAll(sub)
	root, err := os.OpenRoot(sub)
	p.check("os.OpenRoot", err, sub)
	if err != nil {
		return
	}
	defer root.Close()

	tmp := fsx.TempPath("a/b/1.png", 1)
	_, err = fsx.WriteTemp(root, tmp, []byte("first"))
	p.check("root.MkdirAll + exclusive temp", err, tmp)
	err = fsx.PublishNew(root, tmp, "a/b/1.png")
	p.check("root.Link + root.Remove publish", err, "a/b/1.png")
	fsx.WriteTemp(root, tmp, []byte("second"))
	err = fsx.PublishNew(root, tmp, "a/b/1.png")
	if errors.Is(err, fsx.ErrExists) {
		p.check("non-clobbering collision (EEXIST)", nil, "existing file kept")
	} else {
		p.check("non-clobbering collision (EEXIST)", fmt.Errorf("want ErrExists, got %v", err), "")
	}
	b, _ := root.ReadFile(filepath.FromSlash("a/b/1.png"))
	if string(b) != "first" {
		p.check("collision kept original bytes", fmt.Errorf("got %q", b), "")
	}
	_ = fsx.RemoveTemp(root, tmp)

	fsx.WriteTemp(root, tmp, []byte("v1"))
	h1 := sha256.Sum256([]byte("v1"))
	h2 := sha256.Sum256([]byte("v2"))
	_ = fsx.ReplaceOwned(root, tmp, "a/b/1-meta.toml", "", hex.EncodeToString(h1[:]))
	fsx.WriteTemp(root, tmp, []byte("v2"))
	err = fsx.ReplaceOwned(root, tmp, "a/b/1-meta.toml", hex.EncodeToString(h1[:]), hex.EncodeToString(h2[:]))
	p.check("owned sidecar root.Rename replace", err, "digest-verified")

	deep := strings.Repeat("d123456789/", 24) + "deep.png"
	_, err = fsx.WriteTemp(root, fsx.TempPath(deep, 2), []byte("x"))
	if err == nil {
		err = fsx.PublishNew(root, fsx.TempPath(deep, 2), deep)
	}
	p.check("deep path (>260 total)", err, fmt.Sprintf("%d chars below archive", len(deep)))

	if f, err := root.Create("ads.txt:stream"); err == nil {
		f.Close()
		p.info("raw ADS create", "OS accepted ':' (NTFS stream or plain name) — render validator must block it")
	} else {
		p.info("raw ADS create", "OS rejected: "+err.Error())
	}
	if f, err := root.Create("NUL.png"); err == nil {
		f.Close()
		p.info("raw reserved-name create", "OS accepted NUL.png — render validator must block it")
	} else {
		p.info("raw reserved-name create", "OS rejected: "+err.Error())
	}
}

func probePaths(p *prober) {
	for _, bad := range []string{"a/b.png:evil", "a/b.png::$DATA", "CON/x.png", "a/nul.txt", "a/COM1.jpg", "a./b.png", "a /b.png", "../x.png", `C:\x.png`, `\\srv\share\x.png`} {
		if render.ValidateRelPath(bad, 0) == nil {
			p.check("path validator rejects "+bad, errors.New("accepted"), "")
			return
		}
	}
	p.check("path validator (ADS/reserved/UNC/..)", nil, "10/10 rejected")
}

func probeLock(p *prober) {
	name := `Local\AetherDownloaderProbe-` + strconv.Itoa(os.Getpid())
	path := filepath.Join(os.TempDir(), "aether-probe-"+strconv.Itoa(os.Getpid())+".lock")
	defer os.Remove(path)
	a, err := lock.TryAcquire(name, path)
	p.check("single-instance lock acquire", err, name)
	if err != nil {
		return
	}
	_, err = lock.TryAcquire(name, path)
	if errors.Is(err, lock.ErrHeld) {
		p.check("second instance refused", nil, "ErrHeld")
	} else {
		p.check("second instance refused", fmt.Errorf("got %v", err), "")
	}
	go func() { time.Sleep(200 * time.Millisecond); a.Release() }()
	start := time.Now()
	b, running, err := lock.Acquire(context.Background(), lock.Options{Name: name, Path: path, Healthy: func() bool { return false }})
	if err == nil && !running {
		b.Release()
		p.check("re-wake handoff after release", nil, time.Since(start).Round(time.Millisecond).String())
	} else {
		p.check("re-wake handoff after release", fmt.Errorf("%v running=%v", err, running), "")
	}
}

func probeCDN(p *prober, dataDir, pixivURL, zerochanURL string) {
	reg := sites.Default()
	c := fetch.New(fetch.Options{})
	tmpDir, err := os.MkdirTemp(dataDir, "probe-cdn-")
	if err != nil {
		p.check("cdn temp dir", err, "")
		return
	}
	defer os.RemoveAll(tmpDir)
	for _, t := range []struct{ site, url string }{{"pixiv", pixivURL}, {"zerochan", zerochanURL}} {
		if t.url == "" {
			p.info("live "+t.site, "skipped (no --"+t.site+"-url)")
			continue
		}
		pol, _ := reg.Get(t.site)
		_, _, ext, err := pol.ParseURL(t.url)
		if err != nil {
			p.check("live "+t.site+" url", err, "")
			continue
		}
		f, err := os.CreateTemp(tmpDir, "pull-*")
		if err != nil {
			p.check("live "+t.site, err, "")
			continue
		}
		h := sha256.New()
		start := time.Now()
		n, err := c.Fetch(context.Background(), fetch.Request{URL: t.url, Referer: pol.Referer, Ext: ext, MaxBytes: pol.MaxBytes}, io.MultiWriter(f, h))
		f.Close()
		p.check("live "+t.site+" pull", err, fmt.Sprintf("%d bytes in %s sha256=%s", n, time.Since(start).Round(time.Millisecond), hex.EncodeToString(h.Sum(nil))))
	}
}
