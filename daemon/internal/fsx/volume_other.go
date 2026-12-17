//go:build !windows

package fsx

import (
	"errors"
	"syscall"
)

func isLinkUnsupported(err error) bool {
	return errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.ENOTSUP) ||
		errors.Is(err, syscall.EOPNOTSUPP) || errors.Is(err, syscall.EXDEV) || errors.Is(err, syscall.ENOSYS)
}

// CheckVolume verifies the archive volume is supported. Non-Windows builds are
// development-only and accept any local directory; link support is still
// enforced at publish time.
func CheckVolume(path string) (string, error) {
	if len(path) >= 2 && path[0] == '/' && path[1] == '/' {
		return "", errors.New("network paths are not supported")
	}
	return "local", nil
}
