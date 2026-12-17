// Package config loads the daemon's TOML configuration and resolves its data
// directory. archiveRoot lives only here: no HTTP endpoint can read or set it.
package config

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/pelletier/go-toml/v2"
)

// Defaults.
const (
	DefaultPort        = 17841
	DefaultIdleTimeout = "15m"
	DefaultDupMode     = "copy"
	DefaultMaxPathLen  = 200
)

// Config is config.toml.
type Config struct {
	ArchiveRoot string `toml:"archiveRoot"`
	Port        int    `toml:"port"`
	IdleTimeout string `toml:"idleTimeout"`
	DupMode     string `toml:"dupMode"`
	MaxPathLen  int    `toml:"maxPathLen"`
	FFmpeg      string `toml:"ffmpeg,omitempty"`

	idle time.Duration
}

// Default returns a config with defaults applied.
func Default() *Config {
	c := &Config{Port: DefaultPort, IdleTimeout: DefaultIdleTimeout, DupMode: DefaultDupMode, MaxPathLen: DefaultMaxPathLen}
	_ = c.normalize()
	return c
}

// Idle returns the parsed idle timeout; 0 disables idle shutdown.
func (c *Config) Idle() time.Duration { return c.idle }

func (c *Config) normalize() error {
	if c.Port == 0 {
		c.Port = DefaultPort
	}
	if c.Port < 1024 || c.Port > 65535 {
		return fmt.Errorf("config: port %d out of range 1024-65535", c.Port)
	}
	if c.IdleTimeout == "" {
		c.IdleTimeout = DefaultIdleTimeout
	}
	if c.IdleTimeout == "0" {
		c.idle = 0
	} else {
		d, err := time.ParseDuration(c.IdleTimeout)
		if err != nil || d < 0 {
			return fmt.Errorf("config: idleTimeout %q: want a duration like \"15m\" or \"0\"", c.IdleTimeout)
		}
		c.idle = d
	}
	if c.DupMode == "" {
		c.DupMode = DefaultDupMode
	}
	if c.DupMode != "copy" && c.DupMode != "hardlink" {
		return fmt.Errorf("config: dupMode %q: want \"copy\" or \"hardlink\"", c.DupMode)
	}
	if c.MaxPathLen == 0 {
		c.MaxPathLen = DefaultMaxPathLen
	}
	if c.MaxPathLen < 40 || c.MaxPathLen > 1000 {
		return fmt.Errorf("config: maxPathLen %d out of range 40-1000", c.MaxPathLen)
	}
	if c.ArchiveRoot != "" {
		if err := ValidateArchiveRoot(c.ArchiveRoot); err != nil {
			return err
		}
	}
	return nil
}

// ValidateArchiveRoot enforces a local absolute directory path. Network
// shares are refused; on Windows the volume must also be a local fixed NTFS
// or exFAT drive (checked by fsx.CheckVolume when the archive opens).
func ValidateArchiveRoot(p string) error {
	if strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, "//") {
		return fmt.Errorf("config: archiveRoot %q: network (UNC) paths are not supported", p)
	}
	if !filepath.IsAbs(p) {
		return fmt.Errorf("config: archiveRoot %q must be an absolute path", p)
	}
	return nil
}

// DataDir resolves the per-user data directory:
// $AETHER_DATA_DIR, else %LOCALAPPDATA%\Aether on Windows, else
// $XDG_DATA_HOME/aether or ~/.local/share/aether.
func DataDir() (string, error) {
	if d := os.Getenv("AETHER_DATA_DIR"); d != "" {
		return filepath.Abs(d)
	}
	if runtime.GOOS == "windows" {
		if d := os.Getenv("LOCALAPPDATA"); d != "" {
			return filepath.Join(d, "Aether"), nil
		}
		return "", errors.New("LOCALAPPDATA is not set")
	}
	if d := os.Getenv("XDG_DATA_HOME"); d != "" {
		return filepath.Join(d, "aether"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".local", "share", "aether"), nil
}

// Path helpers.
func ConfigPath(dataDir string) string     { return filepath.Join(dataDir, "config.toml") }
func DBPath(dataDir string) string         { return filepath.Join(dataDir, "aether.db") }
func AdminTokenPath(dataDir string) string { return filepath.Join(dataDir, "admin.token") }
func LogDir(dataDir string) string         { return filepath.Join(dataDir, "logs") }
func LockPath(dataDir string) string       { return filepath.Join(dataDir, "aetherd.lock") }

// Load reads config.toml (defaults if absent).
func Load(dataDir string) (*Config, error) {
	c := Default()
	b, err := os.ReadFile(ConfigPath(dataDir))
	if errors.Is(err, fs.ErrNotExist) {
		return c, nil
	}
	if err != nil {
		return nil, err
	}
	*c = Config{}
	dec := toml.NewDecoder(strings.NewReader(string(b)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(c); err != nil {
		return nil, fmt.Errorf("config: %s: %w", ConfigPath(dataDir), err)
	}
	if err := c.normalize(); err != nil {
		return nil, err
	}
	return c, nil
}

// Save writes config.toml atomically.
func Save(dataDir string, c *Config) error {
	if err := c.normalize(); err != nil {
		return err
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	b, err := toml.Marshal(c)
	if err != nil {
		return err
	}
	tmp := ConfigPath(dataDir) + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, ConfigPath(dataDir))
}

// RotateLog rotates path at startup when it exceeds maxBytes, keeping keep
// old files (path.1 newest ... path.keep oldest).
func RotateLog(path string, maxBytes int64, keep int) error {
	st, err := os.Stat(path)
	if err != nil || st.Size() <= maxBytes {
		return nil
	}
	_ = os.Remove(fmt.Sprintf("%s.%d", path, keep))
	for i := keep - 1; i >= 1; i-- {
		_ = os.Rename(fmt.Sprintf("%s.%d", path, i), fmt.Sprintf("%s.%d", path, i+1))
	}
	return os.Rename(path, path+".1")
}

// OpenLog rotates (>10 MB, keep 3) and opens the daemon log for appending.
func OpenLog(dataDir string) (*os.File, error) {
	dir := LogDir(dataDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	p := filepath.Join(dir, "aetherd.log")
	if err := RotateLog(p, 10<<20, 3); err != nil {
		return nil, err
	}
	return os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
}
