//go:build !windows

package winreg

// Install is a no-op stub off Windows.
func Install(string) error { return ErrUnsupported }

// Installed is a stub off Windows.
func Installed() (string, error) { return "", ErrUnsupported }

// Uninstall is a stub off Windows.
func Uninstall() error { return ErrUnsupported }
