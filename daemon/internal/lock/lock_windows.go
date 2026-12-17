//go:build windows

package lock

import (
	"errors"

	"golang.org/x/sys/windows"
)

type mutexLock struct{ h windows.Handle }

// TryAcquire creates the named mutex with bInitialOwner=FALSE. The mutex is
// used purely as an existence marker: if it already exists another instance
// is alive (or still draining), so the handle is closed and ErrHeld returned.
func TryAcquire(name string, _ string) (Lock, error) {
	p, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateMutex(nil, false, p)
	if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		if h != 0 {
			windows.CloseHandle(h)
		}
		return nil, ErrHeld
	}
	if err != nil {
		return nil, err
	}
	return &mutexLock{h: h}, nil
}

// Release closes the handle (no ReleaseMutex: the mutex is never owned).
func (l *mutexLock) Release() error { return windows.CloseHandle(l.h) }
