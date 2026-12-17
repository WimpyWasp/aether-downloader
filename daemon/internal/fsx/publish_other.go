//go:build !windows

package fsx

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"syscall"
)

// publishNoReplace hard-links temp to final (link(2) fails with EEXIST rather
// than replacing an existing name), then removes temp. Non-Windows builds are
// development-only.
func publishNoReplace(root *os.Root, tempRel, finalRel string) error {
	if _, _, _, err := checkPublishNames(tempRel, finalRel); err != nil {
		return err
	}
	if err := root.Link(native(tempRel), native(finalRel)); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return ErrExists
		}
		if isLinkUnsupported(err) {
			return fmt.Errorf("%w: %v", ErrLinkUnsupported, err)
		}
		return err
	}
	if err := root.Remove(native(tempRel)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

func isLinkUnsupported(err error) bool {
	return errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.ENOTSUP) ||
		errors.Is(err, syscall.EOPNOTSUPP) || errors.Is(err, syscall.EXDEV) || errors.Is(err, syscall.ENOSYS)
}
