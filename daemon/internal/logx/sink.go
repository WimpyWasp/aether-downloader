package logx

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// SinkOptions configure one segmented log.
type SinkOptions struct {
	Dir    string
	Prefix string // files are <Prefix>-YYYYMMDD-HHMMSS[-N].log (UTC start time)
	// MaxAge deletes segments last written before now-MaxAge (0 = keep).
	MaxAge time.Duration
	// MaxBytes caps the total size of all segments, the active one included
	// (0 = no cap). The oldest segments are deleted first.
	MaxBytes int64
	// SegmentBytes rolls the active segment once it would grow past this
	// size. Segments also roll at each UTC day boundary.
	SegmentBytes int64
	// Legacy file names (in Dir) pruned by age only, e.g. the pre-1.1.1
	// aetherd.log and its .1-.3 backups.
	Legacy []string
	Now    func() time.Time
}

type segment struct {
	name string
	size int64
	mod  time.Time
}

// Sink is an append-only, size- and age-bounded log made of segment files.
// A segment is never renamed: rolling closes the active file and creates a
// new one, so no other process holding a file open can make a roll fail.
type Sink struct {
	o      SinkOptions
	mu     sync.Mutex
	f      *os.File
	active segment
	day    string
	segs   []segment // closed segments, oldest first
	total  int64     // bytes in segs + active
	lastGC time.Time
	closed bool
}

// OpenSink opens (creating) the log directory, prunes old segments and
// starts a new active segment.
func OpenSink(o SinkOptions) (*Sink, error) {
	if o.Now == nil {
		o.Now = time.Now
	}
	if err := os.MkdirAll(o.Dir, 0o700); err != nil {
		return nil, err
	}
	s := &Sink{o: o}
	if err := s.scan(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.rollLocked(); err != nil {
		return nil, err
	}
	return s, nil
}

var segmentSuffix = regexp.MustCompile(`^[0-9]{8}-[0-9]{6}(-[0-9]+)?[.]log$`)

func (s *Sink) isSegment(name string) bool {
	suffix, ok := strings.CutPrefix(name, s.o.Prefix+"-")
	return ok && segmentSuffix.MatchString(suffix)
}

func (s *Sink) scan() error {
	ents, err := os.ReadDir(s.o.Dir)
	if err != nil {
		return err
	}
	for _, e := range ents {
		if e.IsDir() || !s.isSegment(e.Name()) {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		s.segs = append(s.segs, segment{name: e.Name(), size: info.Size(), mod: info.ModTime()})
		s.total += info.Size()
	}
	sort.Slice(s.segs, func(i, j int) bool { return s.segs[i].name < s.segs[j].name })
	return nil
}

// rollLocked closes the active segment (if any) and opens a new one.
func (s *Sink) rollLocked() error {
	now := s.o.Now().UTC()
	if s.f != nil {
		_ = s.f.Close()
		s.f = nil
		s.segs = append(s.segs, s.active)
	}
	base := fmt.Sprintf("%s-%s", s.o.Prefix, now.Format("20060102-150405"))
	name := base + ".log"
	var f *os.File
	var err error
	for i := 1; ; i++ {
		f, err = os.OpenFile(filepath.Join(s.o.Dir, name), os.O_WRONLY|os.O_CREATE|os.O_EXCL|os.O_APPEND, 0o600)
		if err == nil || !os.IsExist(err) || i > 1000 {
			break
		}
		name = fmt.Sprintf("%s-%d.log", base, i)
	}
	if err != nil {
		return err
	}
	s.f = f
	s.active = segment{name: name, mod: now}
	s.day = now.Format("20060102")
	s.pruneLocked(now)
	return nil
}

// pruneLocked deletes closed segments older than MaxAge, then the oldest
// closed segments until the total (active included) fits MaxBytes.
func (s *Sink) pruneLocked(now time.Time) {
	s.lastGC = now
	keep := s.segs[:0]
	for _, g := range s.segs {
		if s.o.MaxAge > 0 && now.Sub(g.mod) > s.o.MaxAge && s.remove(g.name) {
			s.total -= g.size
			continue
		}
		keep = append(keep, g)
	}
	s.segs = keep
	for s.o.MaxBytes > 0 && s.total > s.o.MaxBytes && len(s.segs) > 0 {
		g := s.segs[0]
		if !s.remove(g.name) {
			break
		}
		s.total -= g.size
		s.segs = s.segs[1:]
	}
	if s.o.MaxAge > 0 {
		for _, name := range s.o.Legacy {
			p := filepath.Join(s.o.Dir, name)
			if st, err := os.Stat(p); err == nil && now.Sub(st.ModTime()) > s.o.MaxAge {
				_ = os.Remove(p)
			}
		}
	}
}

func (s *Sink) remove(name string) bool {
	err := os.Remove(filepath.Join(s.o.Dir, name))
	return err == nil || os.IsNotExist(err)
}

// Write appends p, rolling and pruning as needed. It never returns a short
// write error to the logger for a failed roll: the line is then dropped.
func (s *Sink) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return len(p), nil
	}
	now := s.o.Now().UTC()
	if s.f == nil || now.Format("20060102") != s.day ||
		(s.o.SegmentBytes > 0 && s.active.size > 0 && s.active.size+int64(len(p)) > s.o.SegmentBytes) {
		if err := s.rollLocked(); err != nil {
			return 0, err
		}
	}
	n, err := s.f.Write(p)
	s.active.size += int64(n)
	s.active.mod = now
	s.total += int64(n)
	if (s.o.MaxBytes > 0 && s.total > s.o.MaxBytes) || now.Sub(s.lastGC) > time.Hour {
		s.pruneLocked(now)
	}
	return n, err
}

// Prune applies the retention rules now (the janitor calls it hourly so an
// idle daemon still drops expired segments).
func (s *Sink) Prune() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	now := s.o.Now().UTC()
	if s.f != nil && now.Format("20060102") != s.day && s.active.size > 0 {
		_ = s.rollLocked() // rolls and prunes
		return
	}
	s.pruneLocked(now)
}

// Total returns the bytes currently held by all segments.
func (s *Sink) Total() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.total
}

// ActivePath returns the active segment's path.
func (s *Sink) ActivePath() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return filepath.Join(s.o.Dir, s.active.name)
}

// Close closes the active segment. An empty active segment is removed.
func (s *Sink) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	if s.f == nil {
		return nil
	}
	err := s.f.Close()
	if s.active.size == 0 {
		_ = os.Remove(filepath.Join(s.o.Dir, s.active.name))
	}
	s.f = nil
	return err
}
