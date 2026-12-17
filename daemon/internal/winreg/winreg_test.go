package winreg

import (
	"strings"
	"testing"
)

func TestCommandHasNoArgsPassthrough(t *testing.T) {
	c := Command(`C:\Users\me\AppData\Local\Aether\aetherdw.exe`)
	if c != `"C:\Users\me\AppData\Local\Aether\aetherdw.exe" wake` {
		t.Fatalf("got %s", c)
	}
	if strings.Contains(c, "%1") || strings.Contains(c, "%LOCALAPPDATA%") {
		t.Fatal("command must be absolute with no URL passthrough")
	}
}
