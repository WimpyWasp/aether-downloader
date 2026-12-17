//go:build !windows

package fsx

import "errors"

// CheckVolume verifies the archive volume is supported. Non-Windows builds are
// development-only and accept any local directory; link support is still
// enforced at publish time.
func CheckVolume(path string) (VolumeInfo, error) {
	if len(path) >= 2 && path[0] == '/' && path[1] == '/' {
		return VolumeInfo{}, errors.New("network paths are not supported")
	}
	return VolumeInfo{Filesystem: "local", Hardlinks: true}, nil
}
