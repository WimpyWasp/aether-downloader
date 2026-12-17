//go:build windows

package fsx

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// CheckVolume requires archiveRoot to be on a local fixed NTFS or exFAT
// volume (see classifyWindowsVolume) and reports its filesystem name and
// whether it supports hard links.
func CheckVolume(path string) (VolumeInfo, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return VolumeInfo{}, err
	}
	if strings.HasPrefix(abs, `\\`) {
		return VolumeInfo{}, errors.New("UNC/network archive paths are not supported")
	}
	p, err := windows.UTF16PtrFromString(abs)
	if err != nil {
		return VolumeInfo{}, err
	}
	vol := make([]uint16, windows.MAX_PATH+1)
	if err := windows.GetVolumePathName(p, &vol[0], uint32(len(vol))); err != nil {
		return VolumeInfo{}, fmt.Errorf("GetVolumePathName: %w", err)
	}
	t := windows.GetDriveType(&vol[0])
	if t != windows.DRIVE_FIXED {
		info, err := classifyWindowsVolume(t, "", 0)
		return info, fmt.Errorf("archive volume %s: %w", windows.UTF16ToString(vol), err)
	}
	fsName := make([]uint16, windows.MAX_PATH+1)
	var flags uint32
	if err := windows.GetVolumeInformation(&vol[0], nil, 0, nil, nil, &flags, &fsName[0], uint32(len(fsName))); err != nil {
		return VolumeInfo{}, fmt.Errorf("GetVolumeInformation: %w", err)
	}
	info, err := classifyWindowsVolume(t, windows.UTF16ToString(fsName), flags)
	if err != nil {
		return info, fmt.Errorf("archive volume %s: %w", windows.UTF16ToString(vol), err)
	}
	return info, nil
}
