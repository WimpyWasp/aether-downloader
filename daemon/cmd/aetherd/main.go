// Command aetherd is the console CLI for the AetherDownloader daemon.
package main

import (
	"os"

	"github.com/WimpyWasp/aether-downloader/daemon/console"
)

func main() {
	os.Exit(console.Main(os.Args[1:], os.Stdout, os.Stderr))
}
