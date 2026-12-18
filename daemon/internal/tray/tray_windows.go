// Package tray owns the Windows notification icon for the GUI launcher.
package tray

import (
	_ "embed"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"

	"fyne.io/systray"
	"golang.org/x/sys/windows"

	"github.com/WimpyWasp/aether-downloader/daemon/internal/app"
	"github.com/WimpyWasp/aether-downloader/daemon/internal/config"
)

//go:embed icon.ico
var icon []byte

// Start returns immediately. Run owns a Windows message queue on one OS
// thread. Its ready callback runs separately and owns all menu updates.
func Start(d *app.Deps) func() {
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		systray.Run(func() {
			defer systray.Quit()
			select {
			case <-stop:
				return
			default:
			}
			menu(d, stop)
		}, nil)
	}()
	return func() {
		// Quit is safe only after systray has created its window. A closed
		// channel also covers shutdown before the ready callback runs.
		close(stop)
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			d.Logger.Warn("tray shutdown timed out")
		}
	}
}

func menu(d *app.Deps, stop <-chan struct{}) {
	systray.SetIcon(icon)
	status := systray.AddMenuItem("AetherDownloader", "")
	status.Disable()
	systray.AddSeparator()
	archive := systray.AddMenuItem("Open archive folder", "")
	if d.Root == nil {
		archive.Disable()
	}
	cfg := systray.AddMenuItem("Open config", "")
	logs := systray.AddMenuItem("Open logs", "")
	systray.AddSeparator()
	quit := systray.AddMenuItem("Stop", "")
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	last := -1
	for {
		if n := d.Queue.Active(); n != last {
			state := "Ready"
			if n > 0 {
				state = fmt.Sprintf("Downloading (%d)", n)
			}
			label := fmt.Sprintf("AetherDownloader %s — %s", d.Version, state)
			status.SetTitle(label)
			systray.SetTooltip(label)
			last = n
		}
		select {
		case <-stop:
			return
		case <-ticker.C:
		case <-archive.ClickedCh:
			if d.Root != nil {
				go open(d, d.Config.ArchiveRoot, false)
			}
		case <-cfg.ClickedCh:
			go open(d, config.ConfigPath(d.DataDir), true)
		case <-logs.ClickedCh:
			go open(d, config.LogDir(d.DataDir), false)
		case <-quit.ClickedCh:
			d.Life.RequestStop("tray")
			return
		}
	}
}

func open(d *app.Deps, path string, configFile bool) {
	dir, err := windows.GetWindowsDirectory()
	if err != nil {
		d.Logger.Warn("locate Windows directory", "err", err)
		return
	}
	exe := filepath.Join(dir, "explorer.exe")
	if configFile {
		if _, err := os.Stat(path); os.IsNotExist(err) {
			path = d.DataDir
		} else {
			exe = filepath.Join(dir, "System32", "notepad.exe")
		}
	}
	cmd := exec.Command(exe, path)
	if err := cmd.Start(); err != nil {
		d.Logger.Warn("open tray item", "err", err)
		return
	}
	_ = cmd.Process.Release()
}
