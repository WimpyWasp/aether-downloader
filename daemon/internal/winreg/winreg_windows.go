//go:build windows

package winreg

import (
	"errors"
	"fmt"
	"path/filepath"

	"golang.org/x/sys/windows/registry"
)

// Install writes the protocol keys pointing at absExe.
func Install(absExe string) error {
	if !filepath.IsAbs(absExe) {
		return fmt.Errorf("winreg: %q is not absolute", absExe)
	}
	k, _, err := registry.CreateKey(registry.CURRENT_USER, KeyPath, registry.SET_VALUE|registry.CREATE_SUB_KEY)
	if err != nil {
		return err
	}
	defer k.Close()
	if err := k.SetStringValue("", "URL:Aether Wake Protocol"); err != nil {
		return err
	}
	if err := k.SetStringValue("URL Protocol", ""); err != nil {
		return err
	}
	c, _, err := registry.CreateKey(registry.CURRENT_USER, KeyPath+`\shell\open\command`, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer c.Close()
	return c.SetStringValue("", Command(absExe))
}

// Installed returns the registered command, if any.
func Installed() (string, error) {
	k, err := registry.OpenKey(registry.CURRENT_USER, KeyPath+`\shell\open\command`, registry.QUERY_VALUE)
	if err != nil {
		return "", err
	}
	defer k.Close()
	v, _, err := k.GetStringValue("")
	return v, err
}

// Uninstall removes the protocol keys (leaf first).
func Uninstall() error {
	for _, p := range []string{`\shell\open\command`, `\shell\open`, `\shell`, ``} {
		if err := registry.DeleteKey(registry.CURRENT_USER, KeyPath+p); err != nil && !errors.Is(err, registry.ErrNotExist) {
			return fmt.Errorf("winreg: delete %s: %w", KeyPath+p, err)
		}
	}
	return nil
}
