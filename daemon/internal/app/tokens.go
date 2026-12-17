package app

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"sync"
	"sync/atomic"

	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

// Principal is an authenticated caller.
type Principal struct {
	Admin   bool
	Site    string
	TokenID int64
}

type tokenEntry struct {
	hash [32]byte
	p    Principal
}

// Tokens is the in-memory token cache. Only SHA-256 hashes are held, so
// /v1/ping and auth never touch SQLite.
type Tokens struct {
	mu      sync.RWMutex
	admin   *tokenEntry
	entries []tokenEntry
	loaded  atomic.Bool
}

// NewToken returns a fresh 256-bit token.
func NewToken() string {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return "aet_" + base64.RawURLEncoding.EncodeToString(b[:])
}

// HashToken returns the hex SHA-256 of a raw token.
func HashToken(raw string) string {
	h := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(h[:])
}

// SetAdmin installs the admin token.
func (t *Tokens) SetAdmin(raw string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.admin = &tokenEntry{hash: sha256.Sum256([]byte(raw)), p: Principal{Admin: true}}
}

// SetSiteTokens replaces the site token set from stored hashes.
func (t *Tokens) SetSiteTokens(list []models.Token) {
	entries := make([]tokenEntry, 0, len(list))
	for _, tk := range list {
		if tk.RevokedAt != nil {
			continue
		}
		raw, err := hex.DecodeString(tk.Hash)
		if err != nil || len(raw) != 32 {
			continue
		}
		var e tokenEntry
		copy(e.hash[:], raw)
		e.p = Principal{Site: tk.Site, TokenID: tk.ID}
		entries = append(entries, e)
	}
	t.mu.Lock()
	t.entries = entries
	t.mu.Unlock()
	t.loaded.Store(true)
}

// SiteTokensLoaded reports whether the site token set has been loaded.
func (t *Tokens) SiteTokensLoaded() bool { return t.loaded.Load() }

// Lookup authenticates raw. Every candidate is compared in constant time with
// no early exit.
func (t *Tokens) Lookup(raw string) (Principal, bool) {
	if raw == "" || len(raw) > 256 {
		return Principal{}, false
	}
	h := sha256.Sum256([]byte(raw))
	t.mu.RLock()
	defer t.mu.RUnlock()
	var found Principal
	ok := 0
	if t.admin != nil && subtle.ConstantTimeCompare(h[:], t.admin.hash[:]) == 1 {
		found, ok = t.admin.p, 1
	}
	for i := range t.entries {
		if subtle.ConstantTimeCompare(h[:], t.entries[i].hash[:]) == 1 {
			found, ok = t.entries[i].p, 1
		}
	}
	return found, ok == 1
}
