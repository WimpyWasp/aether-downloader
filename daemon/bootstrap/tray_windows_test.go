package bootstrap_test

import (
	"os"
	"testing"
	"time"

	"github.com/WimpyWasp/aether-downloader/daemon/bootstrap"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/fetch"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/tray"
)

// Run once per process in an interactive Windows session. The tray library
// owns a process-global message loop and can only be initialized once.
func TestTrayIdleExit(t *testing.T) {
	if os.Getenv("AETHER_TEST_TRAY") != "1" {
		t.Skip("set AETHER_TEST_TRAY=1 on an interactive desktop")
	}
	h := startWith(t, "3s", fetch.Options{}, "", "", func(o *bootstrap.Options) { o.OnReady = tray.Start })
	select {
	case err := <-h.done:
		h.stopped = true
		h.cancel()
		if err != nil {
			t.Fatal(err)
		}
		if _, reason := h.a.Deps.Life.Draining(); reason != "idle" {
			t.Fatalf("shutdown: %s", reason)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("tray blocked idle shutdown")
	}
}
