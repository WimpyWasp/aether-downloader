// Package fsx is the only code that writes into the archive. Every operation
// goes through an *os.Root, so a rendered path can never escape archiveRoot
// (symlinks, "..", absolute paths are all refused by the kernel-side walk).
//
// Media is published in two phases: bytes stream into an exclusive sibling
// temp file, the caller commits a "prepared" row, then PublishNew moves the
// temp to its final name without ever replacing an existing file. On Windows
// this is a handle-relative NT rename with ReplaceIfExists = 0 (works on NTFS
// and exFAT, no hard links needed); other platforms hard-link temp to final
// (EEXIST instead of overwrite) and remove temp. Either way a file that
// appeared in the meantime is never clobbered. Owned sidecars are
// replaced with Rename only after the on-disk digest matches the digest the
// daemon recorded when it last wrote the file.
package fsx

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/render"
)

var (
	// ErrExists means the final name is already taken by another file.
	ErrExists = errors.New("destination exists")
	// ErrLinkUnsupported means the non-Windows hard-link publish path hit a
	// filesystem that cannot hard-link. It fails clearly instead of falling
	// back to a path-based rename. Windows publishes via a no-replace rename
	// and never returns it.
	ErrLinkUnsupported = errors.New("archive volume does not support hard links")
	// ErrExternalEdit means a sidecar on disk no longer matches the digest the
	// daemon recorded, so it was changed by someone else.
	ErrExternalEdit = errors.New("sidecar changed outside the daemon")
)

// Digest identifies file bytes.
type Digest struct {
	Length int64
	SHA256 string
}

// TempPath returns the daemon-owned temp name for an output: a hidden sibling
// of the final file keyed by output ID, so it is deterministic and recorded
// in the database before the first byte is written.
func TempPath(finalRel string, outputID int64) string {
	dir := path.Dir(finalRel)
	name := render.TempPrefix + strconv.FormatInt(outputID, 10) + ".part"
	if dir == "." {
		return name
	}
	return dir + "/" + name
}

func native(rel string) string { return filepath.FromSlash(rel) }

// Writer streams bytes into an exclusive temp file while hashing them.
type Writer struct {
	root *os.Root
	rel  string
	f    *os.File
	h    hash.Hash
	n    int64
}

// CreateTemp creates parent directories and the exclusive temp file. A stale
// temp with the same (daemon-owned) name is removed first.
func CreateTemp(root *os.Root, tempRel string) (*Writer, error) {
	if dir := path.Dir(tempRel); dir != "." {
		if err := root.MkdirAll(native(dir), 0o755); err != nil {
			return nil, err
		}
	}
	_ = root.Remove(native(tempRel))
	f, err := root.OpenFile(native(tempRel), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return nil, err
	}
	return &Writer{root: root, rel: tempRel, f: f, h: sha256.New()}, nil
}

// Write implements io.Writer.
func (w *Writer) Write(p []byte) (int, error) {
	n, err := w.f.Write(p)
	w.h.Write(p[:n])
	w.n += int64(n)
	return n, err
}

// Commit flushes, syncs and closes the temp file and returns its digest.
func (w *Writer) Commit() (Digest, error) {
	if err := w.f.Sync(); err != nil {
		w.Abort()
		return Digest{}, err
	}
	if err := w.f.Close(); err != nil {
		_ = w.root.Remove(native(w.rel))
		return Digest{}, err
	}
	return Digest{Length: w.n, SHA256: hex.EncodeToString(w.h.Sum(nil))}, nil
}

// Abort closes and removes the temp file.
func (w *Writer) Abort() {
	_ = w.f.Close()
	_ = w.root.Remove(native(w.rel))
}

// WriteTemp writes data to a fresh temp file and commits it.
func WriteTemp(root *os.Root, tempRel string, data []byte) (Digest, error) {
	w, err := CreateTemp(root, tempRel)
	if err != nil {
		return Digest{}, err
	}
	if _, err := w.Write(data); err != nil {
		w.Abort()
		return Digest{}, err
	}
	return w.Commit()
}

// HashFile digests a file under root.
func HashFile(root *os.Root, rel string) (Digest, error) {
	f, err := root.Open(native(rel))
	if err != nil {
		return Digest{}, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return Digest{}, err
	}
	if !st.Mode().IsRegular() {
		return Digest{}, fmt.Errorf("%s: not a regular file", rel)
	}
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return Digest{}, err
	}
	return Digest{Length: n, SHA256: hex.EncodeToString(h.Sum(nil))}, nil
}

// Exists reports whether rel exists (without following a final symlink).
func Exists(root *os.Root, rel string) (bool, error) {
	_, err := root.Lstat(native(rel))
	if err == nil {
		return true, nil
	}
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	return false, err
}

// PublishNew moves temp to its sibling final name without ever replacing an
// existing final. On ErrExists the temp is left for the caller to decide.
// temp and final must share a parent directory.
func PublishNew(root *os.Root, tempRel, finalRel string) error {
	return publishNoReplace(root, tempRel, finalRel)
}

// leafOK reports whether name is a single, plain path component: non-empty,
// not "." or "..", free of separators, ':' (NTFS streams) and NUL, and at
// most 255 UTF-16 code units.
func leafOK(name string) bool {
	if name == "" || name == "." || name == ".." {
		return false
	}
	if strings.ContainsAny(name, "/\\:\x00") {
		return false
	}
	return len(utf16.Encode([]rune(name))) <= 255
}

// checkPublishNames requires temp and final to be valid leaves in the same
// slash-separated parent directory, and returns that directory and both leaves.
func checkPublishNames(tempRel, finalRel string) (dir, tb, fb string, err error) {
	if !fs.ValidPath(tempRel) || !fs.ValidPath(finalRel) {
		return "", "", "", &os.LinkError{Op: "rename-noreplace", Old: tempRel, New: finalRel, Err: fs.ErrInvalid}
	}
	dir = path.Dir(tempRel)
	if path.Dir(finalRel) != dir {
		return "", "", "", &os.LinkError{Op: "rename-noreplace", Old: tempRel, New: finalRel, Err: errors.New("temp and final must be siblings")}
	}
	tb, fb = path.Base(tempRel), path.Base(finalRel)
	if !leafOK(tb) || !leafOK(fb) || strings.ContainsAny(dir, "\\:\x00") {
		return "", "", "", &os.LinkError{Op: "rename-noreplace", Old: tempRel, New: finalRel, Err: fs.ErrInvalid}
	}
	return dir, tb, fb, nil
}

// VolumeInfo describes the archive volume.
type VolumeInfo struct {
	Filesystem string // e.g. "NTFS", "exFAT"; "local" on non-Windows dev builds
	Hardlinks  bool   // volume supports hard links (dupMode = "hardlink")
}

// Windows volume constants, duplicated here so classifyWindowsVolume stays
// platform-neutral and testable on every OS.
const (
	driveFixed            = 3          // DRIVE_FIXED
	fileSupportsHardLinks = 0x00400000 // FILE_SUPPORTS_HARD_LINKS
)

// classifyWindowsVolume accepts only local fixed NTFS or exFAT volumes.
// Removable, remote, FAT32 and ReFS volumes are rejected. Hard links are
// reported only for NTFS volumes that advertise FILE_SUPPORTS_HARD_LINKS.
func classifyWindowsVolume(driveType uint32, fsName string, flags uint32) (VolumeInfo, error) {
	if driveType != driveFixed {
		return VolumeInfo{}, fmt.Errorf("not a local fixed drive (type %d)", driveType)
	}
	switch {
	case strings.EqualFold(fsName, "NTFS"):
		return VolumeInfo{Filesystem: "NTFS", Hardlinks: flags&fileSupportsHardLinks != 0}, nil
	case strings.EqualFold(fsName, "exFAT"):
		return VolumeInfo{Filesystem: "exFAT"}, nil
	}
	return VolumeInfo{Filesystem: fsName}, fmt.Errorf("filesystem %s is not supported (local fixed NTFS or exFAT required)", fsName)
}

// ReplaceOwned publishes a sidecar. If final is absent it is published like
// media. If present, it is replaced only when its digest equals priorSHA (the
// digest the daemon recorded); otherwise ErrExternalEdit. When final already
// holds exactly the new bytes, temp is dropped and nothing changes.
func ReplaceOwned(root *os.Root, tempRel, finalRel, priorSHA, newSHA string) error {
	cur, err := HashFile(root, finalRel)
	if errors.Is(err, fs.ErrNotExist) {
		err = PublishNew(root, tempRel, finalRel)
		if errors.Is(err, ErrExists) { // lost a race: re-evaluate once
			return ReplaceOwned(root, tempRel, finalRel, priorSHA, newSHA)
		}
		return err
	}
	if err != nil {
		return err
	}
	if cur.SHA256 == newSHA {
		_ = root.Remove(native(tempRel))
		return nil
	}
	if priorSHA == "" || cur.SHA256 != priorSHA {
		return ErrExternalEdit
	}
	return root.Rename(native(tempRel), native(finalRel))
}

// Outcome of reconciling one prepared output after a crash.
type Outcome int

const (
	// Adopted: final already holds the expected bytes; temp removed.
	Adopted Outcome = iota
	// Published: final was absent and the verified temp was published into place.
	Published
	// Requeue: neither final nor a valid temp exists; download again.
	Requeue
	// Unknown: final exists with different bytes; needs a human.
	Unknown
)

func (o Outcome) String() string {
	return [...]string{"adopted", "published", "requeue", "unknown"}[o]
}

// Reconcile decides the fate of a prepared output (temp + final + expected
// digest) on startup. It never deletes or overwrites a final file.
func Reconcile(root *os.Root, tempRel, finalRel string, want Digest) (Outcome, error) {
	cur, err := HashFile(root, finalRel)
	switch {
	case err == nil:
		if cur == want {
			_ = root.Remove(native(tempRel))
			return Adopted, nil
		}
		return Unknown, nil
	case !errors.Is(err, fs.ErrNotExist):
		return Unknown, err
	}
	tmp, err := HashFile(root, tempRel)
	if err != nil || tmp != want {
		_ = root.Remove(native(tempRel))
		return Requeue, nil
	}
	if err := PublishNew(root, tempRel, finalRel); err != nil {
		if errors.Is(err, ErrExists) {
			return Reconcile(root, tempRel, finalRel, want)
		}
		return Unknown, err
	}
	return Published, nil
}

// RemoveTemp deletes a daemon-owned temp file, ignoring absence. Only names
// with the reserved temp prefix are accepted.
func RemoveTemp(root *os.Root, tempRel string) error {
	if !isTempName(path.Base(tempRel)) {
		return fmt.Errorf("refusing to remove non-temp %q", tempRel)
	}
	err := root.Remove(native(tempRel))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

func isTempName(name string) bool {
	return len(name) > len(render.TempPrefix)+5 && name[:len(render.TempPrefix)] == render.TempPrefix && path.Ext(name) == ".part"
}

// CopyFrom streams src (under root) into a new temp writer; used for
// dupMode=copy when the same work already exists in another folder.
func CopyFrom(root *os.Root, srcRel, tempRel string) (Digest, error) {
	src, err := root.Open(native(srcRel))
	if err != nil {
		return Digest{}, err
	}
	defer src.Close()
	w, err := CreateTemp(root, tempRel)
	if err != nil {
		return Digest{}, err
	}
	if _, err := io.Copy(w, src); err != nil {
		w.Abort()
		return Digest{}, err
	}
	return w.Commit()
}
