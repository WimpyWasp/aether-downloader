//go:build windows

package fsx

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestFileRenameInformationLayout(t *testing.T) {
	if runtime.GOARCH != "amd64" && runtime.GOARCH != "arm64" {
		t.Skip("layout asserted for 64-bit only")
	}
	var info fileRenameInformation
	if o := unsafe.Offsetof(info.ReplaceIfExists); o != 0 {
		t.Errorf("ReplaceIfExists offset %d", o)
	}
	if o := unsafe.Offsetof(info.RootDirectory); o != 8 {
		t.Errorf("RootDirectory offset %d", o)
	}
	if o := unsafe.Offsetof(info.FileNameLength); o != 16 {
		t.Errorf("FileNameLength offset %d", o)
	}
	if o := unsafe.Offsetof(info.FileName); o != 20 {
		t.Errorf("FileName offset %d", o)
	}
	if s := unsafe.Sizeof(info); s != 544 {
		t.Errorf("size %d", s)
	}
}

func TestWindowsPublishFreshAndCollisions(t *testing.T) {
	r, dir := openRoot(t)
	tmp := TempPath("a/1.png", 1)
	if _, err := WriteTemp(r, tmp, []byte("first")); err != nil {
		t.Fatal(err)
	}
	if err := PublishNew(r, tmp, "a/1.png"); err != nil {
		t.Fatal(err)
	}
	if ok, _ := Exists(r, tmp); ok {
		t.Fatal("temp not removed")
	}
	for _, final := range []string{"a/1.png", "a/1.PNG"} {
		if _, err := WriteTemp(r, tmp, []byte("second")); err != nil {
			t.Fatal(err)
		}
		if err := PublishNew(r, tmp, final); !errors.Is(err, ErrExists) {
			t.Fatalf("%s: want ErrExists, got %v", final, err)
		}
		if b, _ := os.ReadFile(filepath.Join(dir, "a", "1.png")); string(b) != "first" {
			t.Fatalf("%s: clobbered: %q", final, b)
		}
		if b, _ := os.ReadFile(filepath.Join(dir, filepath.FromSlash(tmp))); string(b) != "second" {
			t.Fatalf("%s: temp not preserved: %q", final, b)
		}
	}
	// the on-disk name keeps its original case
	ents, _ := os.ReadDir(filepath.Join(dir, "a"))
	for _, e := range ents {
		if strings.EqualFold(e.Name(), "1.png") && e.Name() != "1.png" {
			t.Fatalf("name case changed to %q", e.Name())
		}
	}
}

func TestWindowsPublishRootLevel(t *testing.T) {
	r, dir := openRoot(t)
	tmp := TempPath("top.png", 2)
	if tmp != ".aether-2.part" {
		t.Fatalf("temp %q", tmp)
	}
	if _, err := WriteTemp(r, tmp, []byte("top")); err != nil {
		t.Fatal(err)
	}
	if err := PublishNew(r, tmp, "top.png"); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "top.png")); string(b) != "top" {
		t.Fatalf("got %q", b)
	}
}

func TestWindowsPublishDeepOver260(t *testing.T) {
	r, dir := openRoot(t)
	deep := strings.Repeat("d123456789/", 24) + "deep.png"
	if n := len(dir) + 1 + len(deep); n <= 260 {
		t.Fatalf("path only %d chars", n)
	}
	tmp := TempPath(deep, 3)
	if _, err := WriteTemp(r, tmp, []byte("deep")); err != nil {
		t.Fatal(err)
	}
	if err := PublishNew(r, tmp, deep); err != nil {
		t.Fatal(err)
	}
	if b, err := r.ReadFile(filepath.FromSlash(deep)); err != nil || string(b) != "deep" {
		t.Fatalf("%q %v", b, err)
	}
}

func TestWindowsPublishConcurrentRace(t *testing.T) {
	r, dir := openRoot(t)
	const n = 16
	for i := 0; i < n; i++ {
		if _, err := WriteTemp(r, TempPath("race/x.png", int64(i)), []byte(strconv.Itoa(i))); err != nil {
			t.Fatal(err)
		}
	}
	var wg sync.WaitGroup
	errs := make([]error, n)
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			errs[i] = PublishNew(r, TempPath("race/x.png", int64(i)), "race/x.png")
		}(i)
	}
	close(start)
	wg.Wait()
	winner := -1
	for i, err := range errs {
		switch {
		case err == nil:
			if winner >= 0 {
				t.Fatalf("two winners: %d and %d", winner, i)
			}
			winner = i
		case !errors.Is(err, ErrExists):
			t.Fatalf("publisher %d: %v", i, err)
		}
	}
	if winner < 0 {
		t.Fatal("no publisher won")
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "race", "x.png")); string(b) != strconv.Itoa(winner) {
		t.Fatalf("final %q, winner %d", b, winner)
	}
	for i := 0; i < n; i++ {
		ok, _ := Exists(r, TempPath("race/x.png", int64(i)))
		if ok == (i == winner) {
			t.Fatalf("publisher %d: temp present=%v", i, ok)
		}
	}
}

func TestWindowsPublishRejects(t *testing.T) {
	r, dir := openRoot(t)
	tmp := TempPath("a/1.png", 4)
	if _, err := WriteTemp(r, tmp, []byte("x")); err != nil {
		t.Fatal(err)
	}
	for _, final := range []string{`a/x\y.png`, "a/1.png:ads", "a/1.png::$DATA", "../1.png", "a/../1.png", `a\..\..\1.png`} {
		if err := PublishNew(r, tmp, final); err == nil || errors.Is(err, ErrExists) {
			t.Errorf("%q: want rejection, got %v", final, err)
		}
	}
	if err := PublishNew(r, tmp, tmp); !errors.Is(err, ErrExists) {
		t.Errorf("same name: want ErrExists, got %v", err)
	}
	if err := PublishNew(r, tmp, "a/.AETHER-4.PART"); !errors.Is(err, ErrExists) {
		t.Errorf("same name other case: want ErrExists, got %v", err)
	}
	if ok, _ := Exists(r, tmp); !ok {
		t.Fatal("temp consumed by a rejected publish")
	}
	ents, _ := os.ReadDir(filepath.Join(dir, "a"))
	if len(ents) != 1 {
		t.Fatalf("unexpected entries: %v", ents)
	}
}

func TestWindowsPublishRejectsReparseSource(t *testing.T) {
	r, dir := openRoot(t)
	target := filepath.Join(dir, "target.png")
	if err := os.WriteFile(target, []byte("t"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(dir, ".aether-9.part")); err != nil {
		t.Skip("symlink creation unavailable (unprivileged):", err)
	}
	if err := PublishNew(r, ".aether-9.part", "linked.png"); err == nil || errors.Is(err, ErrExists) {
		t.Fatalf("want reparse rejection, got %v", err)
	}
	if ok, _ := Exists(r, "linked.png"); ok {
		t.Fatal("reparse point was published")
	}
}

func TestWindowsCheckVolumeTempDir(t *testing.T) {
	_, dir := openRoot(t)
	v, err := CheckVolume(dir)
	if err != nil {
		t.Fatal(err)
	}
	if v.Filesystem != "NTFS" && v.Filesystem != "exFAT" {
		t.Fatalf("filesystem %q", v.Filesystem)
	}
	t.Logf("temp volume: %+v", v)
}

func TestWindowsIsExistErr(t *testing.T) {
	for _, c := range []struct {
		name string
		err  error
		want bool
	}{
		{"collision status", ntErr(windows.STATUS_OBJECT_NAME_COLLISION), true},
		{"already exists", windows.ERROR_ALREADY_EXISTS, true},
		{"file exists", windows.ERROR_FILE_EXISTS, true},
		{"fs.ErrExist", fs.ErrExist, true},
		{"wrapped ErrExist", fmt.Errorf("wrap: %w", fs.ErrExist), true},
		{"access denied status", ntErr(windows.STATUS_ACCESS_DENIED), false},
		{"access denied", windows.ERROR_ACCESS_DENIED, false},
		{"sharing violation", windows.ERROR_SHARING_VIOLATION, false},
	} {
		if got := isExistErr(c.err); got != c.want {
			t.Errorf("%s (%v): isExistErr=%v want %v", c.name, c.err, got, c.want)
		}
	}
}
