package logx

import (
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

func segments(t *testing.T, dir, prefix string) (names []string, total int64) {
	t.Helper()
	ents, _ := os.ReadDir(dir)
	for _, e := range ents {
		if strings.HasPrefix(e.Name(), prefix+"-") {
			// Windows directory entries may cache the open segment’s size.
			info, err := os.Stat(filepath.Join(dir, e.Name()))
			if err != nil {
				t.Fatal(err)
			}
			names = append(names, e.Name())
			total += info.Size()
		}
	}
	sort.Strings(names)
	return names, total
}

func TestSanitize(t *testing.T) {
	for in, want := range map[string]string{
		`Get "https://u:pw@i.pximg.net/a/b.png?token=SECRET#frag": dial tcp`: `Get "https://i.pximg.net/a/b.png": dial tcp`,
		`open C:\Users\Alice\Archive\x.png: denied`:                          `open C:\Users\<user>\Archive\x.png: denied`,
		`stat /home/alice/arch/x`:                                            `stat /home/<user>/arch/x`,
		`see https://x.test/p.`:                                              `see https://x.test/p.`,
	} {
		if got := Sanitize(in, 0); got != want {
			t.Errorf("Sanitize(%q) = %q, want %q", in, got, want)
		}
	}
	if got := Sanitize(strings.Repeat("é", 500), 300); len([]rune(got)) != 300 {
		t.Errorf("truncate: %d runes", len([]rune(got)))
	}
}

// The verbose log keeps at most MaxBytes in total, the active segment
// included, while the daemon keeps writing (no restart needed).
func TestVerboseSizeCapWhileRunning(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	s, err := OpenSink(SinkOptions{Dir: dir, Prefix: "verbose", MaxAge: 30 * 24 * time.Hour, MaxBytes: 10_000, SegmentBytes: 2_000, Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	line := []byte(strings.Repeat("x", 99) + "\n")
	for i := 0; i < 1000; i++ {
		now = now.Add(time.Second)
		if _, err := s.Write(line); err != nil {
			t.Fatal(err)
		}
		if _, total := segments(t, dir, "verbose"); total > 10_000 {
			t.Fatalf("after %d lines: %d bytes on disk > 10000", i+1, total)
		}
	}
	names, total := segments(t, dir, "verbose")
	if total < 8_000 || len(names) < 4 {
		t.Errorf("kept too little: %d bytes in %v", total, names)
	}
	if s.Total() != total {
		t.Errorf("tracked total %d != on disk %d", s.Total(), total)
	}
}

// Age retention: segments last written more than 30 days ago go, both at
// open and from the running janitor; newer ones and the active one stay.
func TestAgeRetention(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "errors-20260101-000000.log")
	recent := filepath.Join(dir, "errors-20261201-000000.log")
	legacy := filepath.Join(dir, "aetherd.log.2")
	for _, p := range []string{old, recent, legacy} {
		os.WriteFile(p, []byte("{}\n"), 0o600)
	}
	now := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	os.Chtimes(old, now.Add(-31*24*time.Hour), now.Add(-31*24*time.Hour))
	os.Chtimes(legacy, now.Add(-40*24*time.Hour), now.Add(-40*24*time.Hour))
	os.Chtimes(recent, now.Add(-17*24*time.Hour), now.Add(-17*24*time.Hour))
	clock := func() time.Time { return now }
	s, err := OpenSink(SinkOptions{Dir: dir, Prefix: "errors", MaxAge: 30 * 24 * time.Hour, Legacy: []string{"aetherd.log.2"}, Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for _, p := range []string{old, legacy} {
		if _, err := os.Stat(p); err == nil {
			t.Errorf("%s survived", filepath.Base(p))
		}
	}
	if _, err := os.Stat(recent); err != nil {
		t.Error("recent segment pruned")
	}
	s.Write([]byte("{}\n"))
	now = now.Add(14 * 24 * time.Hour) // recent is now 31 days old
	s.Prune()
	if _, err := os.Stat(recent); err == nil {
		t.Error("janitor kept a segment past MaxAge")
	}
	if _, err := os.Stat(s.ActivePath()); err != nil {
		t.Error("active segment removed")
	}
}

// Default logs: the error log takes only WARN+, verbose (when on) takes
// INFO+, and every value is sanitized.
func TestLevelsAndSanitizedFiles(t *testing.T) {
	for _, verbose := range []bool{false, true} {
		dir := t.TempDir()
		l, err := Open(Options{Dir: dir, Verbose: verbose})
		if err != nil {
			t.Fatal(err)
		}
		l.Logger.Info("output saved", "workId", "1")
		l.Logger.Warn("output failed", "err", errors.New(`Get "https://i.pximg.net/x.png?tok=SECRET"`), "path", `C:\Users\Bob\a`)
		l.Close()
		l.Logger.Warn("after close") // dropped, no panic
		read := func(prefix string) string {
			names, _ := segments(t, dir, prefix)
			var b strings.Builder
			for _, n := range names {
				x, _ := os.ReadFile(filepath.Join(dir, n))
				b.Write(x)
			}
			return b.String()
		}
		errs := read("errors")
		if strings.Contains(errs, "output saved") || !strings.Contains(errs, "output failed") {
			t.Errorf("verbose=%v: error log levels wrong:\n%s", verbose, errs)
		}
		if strings.Contains(errs, "SECRET") || strings.Contains(errs, "Bob") || !strings.Contains(errs, `https://i.pximg.net/x.png`) {
			t.Errorf("not sanitized:\n%s", errs)
		}
		v := read("verbose")
		if verbose != (strings.Contains(v, "output saved") && strings.Contains(v, "output failed")) {
			t.Errorf("verbose=%v: verbose log:\n%s", verbose, v)
		}
	}
}

func TestVerboseRetentionAfterDisabling(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	old := now.Add(-VerboseMaxAge - time.Hour)
	expired := filepath.Join(dir, "verbose-20250102-123456-1.log")
	unrelated := filepath.Join(dir, "verbose-notes.log")
	for _, path := range []string{expired, unrelated} {
		if err := os.WriteFile(path, []byte("old"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
	}
	l, err := Open(Options{Dir: dir, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if _, err := os.Stat(expired); !os.IsNotExist(err) {
		t.Errorf("expired verbose file still present: %v", err)
	}
	if _, err := os.Stat(unrelated); err != nil {
		t.Error(err)
	}
	if l.Verbose != nil {
		t.Error("verbose output enabled")
	}
}
