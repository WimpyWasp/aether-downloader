//go:build !windows

package tray

import "github.com/WimpyWasp/aether-downloader/daemon/internal/app"

func Start(*app.Deps) func() { return nil }
