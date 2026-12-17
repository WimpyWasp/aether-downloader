.PHONY: build copy clean daemon-build daemon-test daemon-test-win daemon-deploy userscripts-build userscripts-test

OUT_DIR := dist
FF_DIR := dist/firefox
CH_DIR := dist/chrome
XPI_NAME := aether-downloader.xpi
CHROME_ZIP := aether-downloader-chrome.zip
ARTIFACTS_DIR := artifacts

# Windows paths via WSL interop (works even if cmd.exe is not in $PATH)
CMD_EXE := $(firstword $(shell command -v cmd.exe 2>/dev/null) $(wildcard /mnt/c/Windows/System32/cmd.exe))
WIN_USERPROFILE := $(if $(CMD_EXE),$(shell "$(CMD_EXE)" /C "echo %USERPROFILE%" 2>/dev/null | tr -d '\r'),)
WIN_LOCALAPPDATA := $(if $(CMD_EXE),$(shell "$(CMD_EXE)" /C "echo %LOCALAPPDATA%" 2>/dev/null | tr -d '\r'),)
WIN_USERPROFILE_WSL := $(if $(WIN_USERPROFILE),$(shell wslpath -u "$(WIN_USERPROFILE)" 2>/dev/null),)
WIN_LOCALAPPDATA_WSL := $(if $(WIN_LOCALAPPDATA),$(shell wslpath -u "$(WIN_LOCALAPPDATA)" 2>/dev/null),)
WIN_DEST := $(if $(WIN_USERPROFILE_WSL),$(WIN_USERPROFILE_WSL)/Downloads/browser-extensions,)
WIN_AETHER := $(if $(WIN_LOCALAPPDATA_WSL),$(WIN_LOCALAPPDATA_WSL)/Aether,)

node_modules: package.json
	npm install
	@touch node_modules

build: node_modules
	npm run build
	npx web-ext build -s $(FF_DIR) -a $(ARTIFACTS_DIR) --overwrite-dest --filename $(XPI_NAME)
	npx web-ext build -s $(CH_DIR) -a $(ARTIFACTS_DIR) --overwrite-dest --filename $(CHROME_ZIP)
	@echo ""
	@echo "Built: $(ARTIFACTS_DIR)/$(XPI_NAME) (Firefox)"
	@echo "Built: $(ARTIFACTS_DIR)/$(CHROME_ZIP) (Chrome)"

copy: build
	@test -n "$(WIN_DEST)" || { echo "error: could not resolve Windows %USERPROFILE% (run from WSL with Windows interop enabled)"; exit 1; }
	@mkdir -p "$(WIN_DEST)"
	cp $(ARTIFACTS_DIR)/$(XPI_NAME) "$(WIN_DEST)/$(XPI_NAME)"
	cp $(ARTIFACTS_DIR)/$(CHROME_ZIP) "$(WIN_DEST)/$(CHROME_ZIP)"
	@echo "Copied to: $(WIN_DEST)/"

clean:
	rm -rf $(OUT_DIR) $(ARTIFACTS_DIR) dist-userscripts node_modules

# ─── Userscripts (Track B: Zerochan + Pixiv + D0 probe) ──────────
userscripts-build: node_modules
	npm run build:userscripts

userscripts-test: node_modules
	npm run typecheck
	npm test

# ─── aetherd (Go companion daemon) ──────────────────────────────
DAEMON_DIR := daemon
DAEMON_OUT := dist-daemon
DAEMON_VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
DAEMON_LDFLAGS := -s -w -X github.com/WimpyWasp/aether-downloader/daemon/console.Version=$(DAEMON_VERSION)

daemon-build:
	cd $(DAEMON_DIR) && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "$(DAEMON_LDFLAGS)" -o ../$(DAEMON_OUT)/aetherd.exe ./cmd/aetherd
	cd $(DAEMON_DIR) && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "$(DAEMON_LDFLAGS) -H windowsgui" -o ../$(DAEMON_OUT)/aetherdw.exe ./cmd/aetherdw
	@echo "Built: $(DAEMON_OUT)/aetherd.exe $(DAEMON_OUT)/aetherdw.exe ($(DAEMON_VERSION))"

daemon-test:
	cd $(DAEMON_DIR) && go vet ./... && go test -race -count=1 ./...
	cd $(DAEMON_DIR) && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go vet ./...

# Run the unit tests as a native Windows binary via WSL interop (real NTFS,
# CreateMutexW, os.Root on Windows). Test temp dirs land in %TEMP%; set
# AETHER_FSX_TEST_DIR (Windows env, e.g. via WSLENV) to run fsx on exFAT.
daemon-test-win:
	@test -n "$(WIN_AETHER)" || { echo "error: could not resolve Windows %LOCALAPPDATA% (run from WSL with Windows interop enabled)"; exit 1; }
	cd $(DAEMON_DIR) && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go test -c -o ../$(DAEMON_OUT)/fsx.test.exe ./internal/fsx
	cd $(DAEMON_DIR) && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go test -c -o ../$(DAEMON_OUT)/lock.test.exe ./internal/lock
	cd $(DAEMON_DIR) && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go test -c -o ../$(DAEMON_OUT)/render.test.exe ./internal/render
	@mkdir -p "$(WIN_AETHER)/test"
	cp $(DAEMON_OUT)/*.test.exe "$(WIN_AETHER)/test/"
	cd "$(WIN_AETHER)/test" && for t in fsx lock render; do timeout 180 ./$$t.test.exe -test.v -test.timeout 120s </dev/null || exit 1; done

# Drain the running daemon, swap binaries (keeping .old.exe), verify.
daemon-deploy: daemon-build
	@test -n "$(WIN_AETHER)" || { echo "error: could not resolve Windows %LOCALAPPDATA% (run from WSL with Windows interop enabled)"; exit 1; }
	@mkdir -p "$(WIN_AETHER)"
	@if [ -f "$(WIN_AETHER)/aetherd.exe" ]; then "$(WIN_AETHER)/aetherd.exe" stop || true; fi
	@for b in aetherd aetherdw; do \
		if [ -f "$(WIN_AETHER)/$$b.exe" ]; then \
			mv -f "$(WIN_AETHER)/$$b.exe" "$(WIN_AETHER)/$$b.old.exe" || { echo "rename $$b.exe failed (still running?)"; exit 1; }; \
		fi; \
		cp $(DAEMON_OUT)/$$b.exe "$(WIN_AETHER)/$$b.exe"; \
	done
	"$(WIN_AETHER)/aetherd.exe" version
	"$(WIN_AETHER)/aetherd.exe" install
	@echo ""
	@echo "Deployed to: $(WIN_AETHER)"
	@echo "First-time setup (choose a local fixed NTFS or exFAT folder):"
	@printf '%s\n' "  \"$(WIN_AETHER)/aetherd.exe\" install --archive 'C:\ArtArchive'"
