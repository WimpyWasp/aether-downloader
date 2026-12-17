//go:build windows

package fsx

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// fileRenameInformation mirrors FILE_RENAME_INFORMATION with a fixed-size
// name buffer (the kernel reads FileNameLength bytes of FileName). On 64-bit
// Windows the field offsets are 0, 8, 16, 20 and the size is 544 bytes.
type fileRenameInformation struct {
	ReplaceIfExists byte
	RootDirectory   windows.Handle
	FileNameLength  uint32 // bytes, excluding trailing NUL
	FileName        [windows.MAX_PATH]uint16
}

// publishNoReplace renames tempRel to its sibling finalRel through a
// handle-relative NtSetInformationFile(FileRenameInformation) call with
// ReplaceIfExists = 0. The kernel refuses to overwrite an existing final
// (STATUS_OBJECT_NAME_COLLISION), so no file is ever clobbered. Both names are
// resolved relative to a parent directory handle opened through root, so the
// operation stays confined to the archive. Works on NTFS and exFAT; no hard
// link support is needed.
func publishNoReplace(root *os.Root, tempRel, finalRel string) error {
	dir, tb, fb, err := checkPublishNames(tempRel, finalRel)
	if err != nil {
		return err
	}
	if strings.EqualFold(tb, fb) {
		return ErrExists
	}

	d, err := root.Open(native(dir))
	if err != nil {
		return &os.LinkError{Op: "rename-noreplace", Old: tempRel, New: finalRel, Err: err}
	}
	defer d.Close()
	st, err := d.Stat()
	if err != nil {
		return &os.LinkError{Op: "rename-noreplace", Old: tempRel, New: finalRel, Err: err}
	}
	if !st.IsDir() {
		return &os.LinkError{Op: "rename-noreplace", Old: tempRel, New: finalRel, Err: errors.New("parent is not a directory")}
	}
	rc, err := d.SyscallConn()
	if err != nil {
		return &os.LinkError{Op: "rename-noreplace", Old: tempRel, New: finalRel, Err: err}
	}
	var inner error
	if cerr := rc.Control(func(fd uintptr) { inner = renameRelative(windows.Handle(fd), tb, fb) }); cerr != nil {
		return &os.LinkError{Op: "rename-noreplace", Old: tempRel, New: finalRel, Err: cerr}
	}
	if inner == nil {
		return nil
	}
	if isExistErr(inner) {
		return ErrExists
	}
	return &os.LinkError{Op: "rename-noreplace", Old: tempRel, New: finalRel, Err: inner}
}

// renameRelative opens tb under parent (never following a reparse point) and
// renames it to fb in the same directory without replacing an existing file.
func renameRelative(parent windows.Handle, tb, fb string) error {
	name, err := windows.NewNTUnicodeString(tb)
	if err != nil {
		return err
	}
	var oa windows.OBJECT_ATTRIBUTES
	oa.Length = uint32(unsafe.Sizeof(oa))
	oa.RootDirectory = parent
	oa.ObjectName = name
	oa.Attributes = windows.OBJ_CASE_INSENSITIVE

	var h windows.Handle
	var iosb windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(&h,
		windows.DELETE|windows.SYNCHRONIZE|windows.FILE_READ_ATTRIBUTES,
		&oa, &iosb, nil, 0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		windows.FILE_OPEN,
		windows.FILE_NON_DIRECTORY_FILE|windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT,
		0, 0)
	if err != nil {
		return ntErr(err)
	}
	defer windows.CloseHandle(h)

	var bi windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &bi); err != nil {
		return err
	}
	if bi.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("source %q is a reparse point", tb)
	}

	n16, err := windows.UTF16FromString(fb)
	if err != nil {
		return err
	}
	info := fileRenameInformation{ReplaceIfExists: 0, RootDirectory: parent}
	if len(n16) > len(info.FileName) {
		return windows.ERROR_FILENAME_EXCED_RANGE
	}
	copy(info.FileName[:], n16)
	info.FileNameLength = uint32((len(n16) - 1) * 2)

	iosb = windows.IO_STATUS_BLOCK{}
	err = windows.NtSetInformationFile(h, &iosb, (*byte)(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)), windows.FileRenameInformation)
	if err != nil {
		return ntErr(err)
	}
	return nil
}

// ntErr keeps STATUS_OBJECT_NAME_COLLISION recognisable and converts any
// other NTSTATUS into its Win32 errno.
func ntErr(err error) error {
	var st windows.NTStatus
	if errors.As(err, &st) {
		if st == windows.STATUS_OBJECT_NAME_COLLISION {
			return st
		}
		return st.Errno()
	}
	return err
}

// isExistErr matches only "name already taken" errors. Access-denied and
// sharing violations are deliberately not treated as collisions.
func isExistErr(err error) bool {
	var st windows.NTStatus
	if errors.As(err, &st) && st == windows.STATUS_OBJECT_NAME_COLLISION {
		return true
	}
	return errors.Is(err, fs.ErrExist) || errors.Is(err, windows.ERROR_ALREADY_EXISTS) || errors.Is(err, windows.ERROR_FILE_EXISTS)
}
