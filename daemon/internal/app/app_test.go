package app

import (
	"testing"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/models"
)

func TestTokens(t *testing.T) {
	var tk Tokens
	admin, z := NewToken(), NewToken()
	tk.SetAdmin(admin)
	if tk.SiteTokensLoaded() {
		t.Fatal("loaded too early")
	}
	tk.SetSiteTokens([]models.Token{{ID: 1, Site: "zerochan", Hash: HashToken(z)}, {ID: 2, Site: "pixiv", Hash: HashToken("revoked"), RevokedAt: new(int64)}})
	if p, ok := tk.Lookup(admin); !ok || !p.Admin {
		t.Fatal("admin")
	}
	if p, ok := tk.Lookup(z); !ok || p.Admin || p.Site != "zerochan" {
		t.Fatal("site")
	}
	for _, bad := range []string{"", "revoked", z + "x"} {
		if _, ok := tk.Lookup(bad); ok {
			t.Fatalf("%q accepted", bad)
		}
	}
}

func TestLifecycleIdle(t *testing.T) {
	now := time.Unix(1000, 0)
	l := NewLifecycle(time.Minute)
	l.Now = func() time.Time { return now }
	l.Touch()
	busy := false
	isBusy := func() bool { return busy }
	if l.IdleCheck(isBusy) {
		t.Fatal("drained before timeout")
	}
	now = now.Add(2 * time.Minute)
	leave, ok := l.Enter(false) // passive poll in flight blocks the check but not the timer
	if !ok || l.IdleCheck(isBusy) {
		t.Fatal("drained with request in flight")
	}
	leave()
	busy = true
	if l.IdleCheck(isBusy) {
		t.Fatal("drained while busy")
	}
	busy = false
	now = now.Add(2 * time.Minute)
	if !l.IdleCheck(isBusy) {
		t.Fatal("did not drain when idle")
	}
	if _, ok := l.Enter(true); ok {
		t.Fatal("admitted while draining")
	}
	select {
	case <-l.Done():
	default:
		t.Fatal("stop not signalled")
	}
	if d, r := l.Draining(); !d || r != "idle" {
		t.Fatal(r)
	}
	if NewLifecycle(0).IdleCheck(func() bool { return false }) {
		t.Fatal("idleTimeout 0 must never drain")
	}
}

func TestRev(t *testing.T) {
	var r Rev
	r.Init(10)
	r.Init(5)
	if r.Next() != 11 || r.Current() != 11 {
		t.Fatal(r.Current())
	}
	if len(NewUUID()) != 36 {
		t.Fatal("uuid")
	}
}
