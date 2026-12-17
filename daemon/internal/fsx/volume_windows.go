//go:build windows

package fsx

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

func isLinkUnsupported(err error) bool {
	return errors.Is(err, windows.ERROR_NOT_SUPPORTED) || errors.Is(err, windows.ERROR_INVALID_FUNCTION) ||
		errors.Is(err, windows.ERROR_NOT_SAME_DEVICE)
}

// CheckVolume requires archiveRoot to be on a local fixed NTFS volume: v1
// publishes media strictly via hard links (os.Root.Link) and has no
// path-based fallback. It returns the filesystem name.
func CheckVolume(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	if strings.HasPrefix(abs, `\\`) {
		return "", errors.New("UNC/network archive paths are not supported in v1")
	}
	p, err := windows.UTF16PtrFromString(abs)
	if err != nil {
		return "", err
	}
	vol := make([]uint16, windows.MAX_PATH+1)
	if err := windows.GetVolumePathName(p, &vol[0], uint32(len(vol))); err != nil {
		return "", fmt.Errorf("GetVolumePathName: %w", err)
	}
	if t := windows.GetDriveType(&vol[0]); t != windows.DRIVE_FIXED {
		return "", fmt.Errorf("archive volume %s is not a local fixed drive (type %d)", windows.UTF16ToString(vol), t)
	}
	fsName := make([]uint16, windows.MAX_PATH+1)
	if err := windows.GetVolumeInformation(&vol[0], nil, 0, nil, nil, nil, &fsName[0], uint32(len(fsName))); err != nil {
		return "", fmt.Errorf("GetVolumeInformation: %w", err)
	}
	name := windows.UTF16ToString(fsName)
	if !strings.EqualFold(name, "NTFS") {
		return name, fmt.Errorf("archive volume filesystem %s is not supported in v1 (NTFS required for non-clobbering hard-link publish)", name)
	}
	return name, nil
}
