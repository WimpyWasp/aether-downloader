//go:build !windows

package lock

import (
	"errors"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

type flockLock struct{ f *os.File }

// TryAcquire takes an exclusive non-blocking flock on path.
func TryAcquire(_ string, path string) (Lock, error) {
	if path == "" {
		return nil, errors.New("lock: no lock file path")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, unix.EWOULDBLOCK) {
			return nil, ErrHeld
		}
		return nil, err
	}
	return &flockLock{f: f}, nil
}

// Release drops the lock. The file is intentionally left in place: deleting
// it would let two processes lock two different inodes.
func (l *flockLock) Release() error {
	_ = unix.Flock(int(l.f.Fd()), unix.LOCK_UN)
	return l.f.Close()
}
