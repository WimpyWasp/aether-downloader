package fsx

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// openRoot opens a fresh scratch root. Set AETHER_FSX_TEST_DIR to run the
// suite on a specific volume (e.g. an exFAT drive); otherwise t.TempDir().
func openRoot(t *testing.T) (*os.Root, string) {
	t.Helper()
	dir := t.TempDir()
	if base := os.Getenv("AETHER_FSX_TEST_DIR"); base != "" {
		d, err := os.MkdirTemp(base, "fsx-test-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.RemoveAll(d) })
		dir = d
	}
	r, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	return r, dir
}

func sum(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

func TestPublishNewNonClobbering(t *testing.T) {
	r, dir := openRoot(t)
	tmp := TempPath("a/b/1.png", 7)
	if tmp != "a/b/.aether-7.part" {
		t.Fatalf("temp %q", tmp)
	}
	d, err := WriteTemp(r, tmp, []byte("first"))
	if err != nil || d.SHA256 != sum([]byte("first")) || d.Length != 5 {
		t.Fatalf("%v %+v", err, d)
	}
	if err := PublishNew(r, tmp, "a/b/1.png"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "a/b/.aether-7.part")); !os.IsNotExist(err) {
		t.Fatal("temp not removed")
	}
	// a competing publish must fail with EEXIST and leave the original bytes
	if _, err := WriteTemp(r, tmp, []byte("second")); err != nil {
		t.Fatal(err)
	}
	if err := PublishNew(r, tmp, "a/b/1.png"); !errors.Is(err, ErrExists) {
		t.Fatalf("want ErrExists, got %v", err)
	}
	got, _ := os.ReadFile(filepath.Join(dir, "a/b/1.png"))
	if string(got) != "first" {
		t.Fatalf("clobbered: %q", got)
	}
}

func TestRootConfinement(t *testing.T) {
	r, dir := openRoot(t)
	if _, err := WriteTemp(r, "../.aether-1.part", []byte("x")); err == nil {
		t.Fatal("wrote outside root with ..")
	}
	if err := PublishNew(r, "x", "../escaped.png"); err == nil {
		t.Fatal("linked outside root with ..")
	}
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(dir, "escape")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	if _, err := WriteTemp(r, "escape/.aether-1.part", []byte("x")); err == nil {
		t.Fatal("wrote through symlink escaping root")
	}
}

func TestReplaceOwnedSidecar(t *testing.T) {
	r, dir := openRoot(t)
	final := "w/1-meta.toml"
	v1 := []byte("v1")
	if _, err := WriteTemp(r, TempPath(final, 1), v1); err != nil {
		t.Fatal(err)
	}
	if err := ReplaceOwned(r, TempPath(final, 1), final, "", sum(v1)); err != nil {
		t.Fatal(err)
	}
	// daemon-owned update with matching prior digest replaces
	v2 := []byte("v2")
	WriteTemp(r, TempPath(final, 1), v2)
	if err := ReplaceOwned(r, TempPath(final, 1), final, sum(v1), sum(v2)); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, final)); string(b) != "v2" {
		t.Fatalf("got %q", b)
	}
	// user edits the file: the next daemon write must refuse
	os.WriteFile(filepath.Join(dir, final), []byte("user edit"), 0o644)
	v3 := []byte("v3")
	WriteTemp(r, TempPath(final, 1), v3)
	if err := ReplaceOwned(r, TempPath(final, 1), final, sum(v2), sum(v3)); !errors.Is(err, ErrExternalEdit) {
		t.Fatalf("want ErrExternalEdit, got %v", err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, final)); string(b) != "user edit" {
		t.Fatalf("user edit clobbered: %q", b)
	}
	// unowned (no prior digest) existing file is never replaced
	if err := ReplaceOwned(r, TempPath(final, 1), final, "", sum(v3)); !errors.Is(err, ErrExternalEdit) {
		t.Fatalf("unowned replace: %v", err)
	}
}

func TestReconcileBothSidesOfPublish(t *testing.T) {
	r, dir := openRoot(t)
	data := []byte("payload")
	want := Digest{Length: int64(len(data)), SHA256: sum(data)}

	// 1. crash after link, before temp removal / saved commit: final matches
	WriteTemp(r, TempPath("x/1.png", 1), data)
	// (a copy stands in for the link so this also runs on exFAT)
	os.WriteFile(filepath.Join(dir, "x/1.png"), data, 0o644)
	if o, err := Reconcile(r, TempPath("x/1.png", 1), "x/1.png", want); err != nil || o != Adopted {
		t.Fatalf("adopt: %v %v", o, err)
	}
	if ok, _ := Exists(r, TempPath("x/1.png", 1)); ok {
		t.Fatal("temp kept after adopt")
	}

	// 2. crash after prepared commit, before link: final absent, temp valid
	WriteTemp(r, TempPath("x/2.png", 2), data)
	if o, err := Reconcile(r, TempPath("x/2.png", 2), "x/2.png", want); err != nil || o != Published {
		t.Fatalf("publish: %v %v", o, err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "x/2.png")); string(b) != "payload" {
		t.Fatal("not published")
	}

	// 3. final present with different bytes: unknown, nothing touched
	os.WriteFile(filepath.Join(dir, "x/3.png"), []byte("someone else"), 0o644)
	WriteTemp(r, TempPath("x/3.png", 3), data)
	if o, err := Reconcile(r, TempPath("x/3.png", 3), "x/3.png", want); err != nil || o != Unknown {
		t.Fatalf("unknown: %v %v", o, err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "x/3.png")); string(b) != "someone else" {
		t.Fatal("conflicting final touched")
	}

	// 4. final absent and temp truncated: requeue, temp swept
	WriteTemp(r, TempPath("x/4.png", 4), data[:3])
	if o, err := Reconcile(r, TempPath("x/4.png", 4), "x/4.png", want); err != nil || o != Requeue {
		t.Fatalf("requeue: %v %v", o, err)
	}
	if ok, _ := Exists(r, TempPath("x/4.png", 4)); ok {
		t.Fatal("bad temp kept")
	}
}

func TestRemoveTempOnlyOwned(t *testing.T) {
	r, dir := openRoot(t)
	os.WriteFile(filepath.Join(dir, "keep.png"), []byte("x"), 0o644)
	if err := RemoveTemp(r, "keep.png"); err == nil {
		t.Fatal("removed non-temp")
	}
	if err := RemoveTemp(r, ".aether-9.part"); err != nil {
		t.Fatal("absent temp should be fine:", err)
	}
}

func TestPublishNewKeepsTempOnExists(t *testing.T) {
	r, dir := openRoot(t)
	if err := os.WriteFile(filepath.Join(dir, "taken.png"), []byte("orig"), 0o644); err != nil {
		t.Fatal(err)
	}
	tmp := TempPath("taken.png", 3)
	if _, err := WriteTemp(r, tmp, []byte("new")); err != nil {
		t.Fatal(err)
	}
	if err := PublishNew(r, tmp, "taken.png"); !errors.Is(err, ErrExists) {
		t.Fatalf("want ErrExists, got %v", err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "taken.png")); string(b) != "orig" {
		t.Fatalf("clobbered: %q", b)
	}
	if b, err := os.ReadFile(filepath.Join(dir, tmp)); err != nil || string(b) != "new" {
		t.Fatalf("temp not preserved: %q %v", b, err)
	}
}

func TestPublishNewRejectsBadNames(t *testing.T) {
	r, dir := openRoot(t)
	tmp := TempPath("a/1.png", 4)
	if _, err := WriteTemp(r, tmp, []byte("x")); err != nil {
		t.Fatal(err)
	}
	os.MkdirAll(filepath.Join(dir, "b"), 0o755)
	for _, final := range []string{
		"b/1.png",                       // different parent
		"1.png",                         // different parent (root)
		"a/c/1.png",                     // deeper
		"a/../b/1.png",                  // traversal
		"a/sub/../1.png",                // same-parent non-canonical traversal
		"a/",                            // trailing slash
		"a//1.png",                      // empty path element
		"/a/1.png",                      // leading slash
		"./a/1.png",                     // leading dot segment
		"a/1.png:evil",                  // NTFS stream
		"a/" + strings.Repeat("x", 256), // leaf too long
		"a/x\\y.png",                    // backslash in leaf
		"a/.",
		"a/..",
	} {
		if err := PublishNew(r, tmp, final); err == nil || errors.Is(err, ErrExists) {
			t.Errorf("%q: want rejection, got %v", final, err)
		}
	}
	if err := PublishNew(r, "a/sub/../.aether-4.part", "a/1.png"); err == nil || errors.Is(err, ErrExists) {
		t.Errorf("non-canonical temp: want rejection, got %v", err)
	}
	if ok, _ := Exists(r, tmp); !ok {
		t.Fatal("temp consumed by a rejected publish")
	}
	if err := PublishNew(r, tmp, "a/1.png"); err != nil {
		t.Fatalf("valid sibling publish after rejections: %v", err)
	}
}

func TestPublishNewDeepPath(t *testing.T) {
	r, dir := openRoot(t)
	deep := strings.Repeat("d123456789/", 24) + "deep.png"
	tmp := TempPath(deep, 5)
	if _, err := WriteTemp(r, tmp, []byte("deep")); err != nil {
		t.Fatal(err)
	}
	if err := PublishNew(r, tmp, deep); err != nil {
		t.Fatal(err)
	}
	if ok, _ := Exists(r, tmp); ok {
		t.Fatal("temp not removed")
	}
	if ok, _ := Exists(r, deep); !ok {
		t.Fatalf("deep final missing (%d chars below %s)", len(deep), dir)
	}
}

func TestClassifyWindowsVolume(t *testing.T) {
	const (
		removable = 2
		remote    = 4
	)
	for _, c := range []struct {
		name      string
		drive     uint32
		fs        string
		flags     uint32
		ok        bool
		hardlinks bool
	}{
		{"ntfs fixed hardlinks", driveFixed, "NTFS", fileSupportsHardLinks, true, true},
		{"ntfs fixed no flag", driveFixed, "ntfs", 0, true, false},
		{"exfat fixed", driveFixed, "exFAT", fileSupportsHardLinks, true, false},
		{"exfat fixed lower", driveFixed, "EXFAT", 0, true, false},
		{"ntfs removable", removable, "NTFS", fileSupportsHardLinks, false, false},
		{"exfat removable", removable, "exFAT", 0, false, false},
		{"ntfs remote", remote, "NTFS", fileSupportsHardLinks, false, false},
		{"fat32 fixed", driveFixed, "FAT32", 0, false, false},
		{"refs fixed", driveFixed, "ReFS", fileSupportsHardLinks, false, false},
	} {
		v, err := classifyWindowsVolume(c.drive, c.fs, c.flags)
		if (err == nil) != c.ok {
			t.Errorf("%s: ok=%v err=%v", c.name, c.ok, err)
			continue
		}
		if c.ok && v.Hardlinks != c.hardlinks {
			t.Errorf("%s: hardlinks=%v want %v", c.name, v.Hardlinks, c.hardlinks)
		}
	}
}
