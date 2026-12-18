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

// verboseLog is omitted unless set, so a config written by this version
// still loads in an older daemon that rejects unknown keys.
func TestVerboseLogOmittedUnlessSet(t *testing.T) {
	dir := t.TempDir()
	c := Default()
	if err := Save(dir, c); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(ConfigPath(dir))
	if strings.Contains(string(b), "verboseLog") {
		t.Fatalf("verboseLog written while off:\n%s", b)
	}
	c.VerboseLog = true
	if err := Save(dir, c); err != nil {
		t.Fatal(err)
	}
	got, err := Load(dir)
	if err != nil || !got.VerboseLog {
		t.Fatalf("verboseLog not loaded: %v %+v", err, got)
	}
}
