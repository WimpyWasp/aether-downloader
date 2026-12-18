// Command aetherdw is the windowsgui (no console) launcher used by the
// aether:// protocol handler. It only knows how to wake the daemon; any
// arguments are ignored. Fatal runtime crashes are written to the log
// directory since there is no console to print them.
package main

import (
	"os"
	"path/filepath"
	"runtime/debug"

	"github.com/WimpyWasp/aether-downloader/daemon/console"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/config"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/tray"
)

func main() {
	if dir, err := config.DataDir(); err == nil {
		if err := os.MkdirAll(config.LogDir(dir), 0o700); err == nil {
			if f, err := os.OpenFile(filepath.Join(config.LogDir(dir), "crash.log"), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600); err == nil {
				_ = debug.SetCrashOutput(f, debug.CrashOptions{})
			}
		}
	}
	var args []string
	if len(os.Args) > 1 {
		args = os.Args[2:] // os.Args[1] is "wake"; anything else is ignored
	}
	os.Exit(console.RunWake(args, tray.Start))
}
