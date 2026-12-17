package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLoadDefaultsAndValidation(t *testing.T) {
	dir := t.TempDir()
	c, err := Load(dir)
	if err != nil || c.Port != DefaultPort || c.Idle() != 15*time.Minute || c.DupMode != "copy" {
		t.Fatalf("%v %+v", err, c)
	}
	write := func(s string) { os.WriteFile(ConfigPath(dir), []byte(s), 0o600) }
	write("idleTimeout = \"0\"\narchiveRoot = '" + filepath.Join(dir, "a") + "'\n")
	if c, err := Load(dir); err != nil || c.Idle() != 0 {
		t.Fatalf("idle 0: %v", err)
	}
	for _, bad := range []string{"port = 80", "dupMode = 'move'", "archiveRoot = 'relative/x'", `archiveRoot = '\\srv\share'`, "nope = 1", "idleTimeout = 'soon'"} {
		write(bad)
		if _, err := Load(dir); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestRotateLog(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "x.log")
	for i := 0; i < 5; i++ {
		os.WriteFile(p, []byte(strings.Repeat("x", 20)), 0o600)
		if err := RotateLog(p, 10, 3); err != nil {
			t.Fatal(err)
		}
	}
	for _, n := range []string{"x.log.1", "x.log.2", "x.log.3"} {
		if _, err := os.Stat(filepath.Join(dir, n)); err != nil {
			t.Errorf("%s missing", n)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "x.log.4")); err == nil {
		t.Error("kept more than 3")
	}
}
