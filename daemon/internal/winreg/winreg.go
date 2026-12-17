// Package winreg registers the per-user aether:// wake protocol.
//
// HKCU\Software\Classes\aether
//
//	(Default)      = "URL:Aether Wake Protocol"
//	URL Protocol   = ""
//	shell\open\command\(Default) = "\"C:\Users\me\AppData\Local\Aether\aetherdw.exe\" wake"
//
// The command is an absolute REG_SZ (no %LOCALAPPDATA% expansion needed) and
// deliberately has no "%1": any web page can open aether:// URLs, so nothing
// from the URL ever reaches the daemon. `wake` itself ignores extra args.
package winreg

import (
	"errors"
	"fmt"
)

// ErrUnsupported is returned off Windows.
var ErrUnsupported = errors.New("aether:// protocol registration is only supported on Windows")

// KeyPath is the protocol key under HKEY_CURRENT_USER.
const KeyPath = `Software\Classes\aether`

// Command returns the shell\open\command value for an absolute exe path.
func Command(absExe string) string { return fmt.Sprintf(`"%s" wake`, absExe) }
