# AetherDownloader

Archiver for **Pixiv** and **Zerochan** pairing two lightweight **Tampermonkey userscripts** (`aether-pixiv`, `aether-zerochan`) with a single-instance local **Go + SQLite companion daemon** (`aetherd` / `aetherdw`).

> **Repository transition note:** The legacy Manifest V3 extension (`src/content/`, `src/background/`, `src/popup/`, `build.js`) remains in the tree alongside the companion + userscript architecture while Track B milestones are completed.

## Architecture

AetherDownloader splits browser-authenticated scraping from filesystem and download management:

- **Userscripts (`src/core/`, `src/sites/`):** Run inside a single closed Shadow DOM root with inline CSS. They handle page UI, site cookies/Cloudflare sessions, metadata extraction, batch crawling, hover previews, and submission over loopback (`@connect 127.0.0.1` only).
- **Companion Daemon (`daemon/`):** Single-instance Go service (`aetherd` CLI + `aetherdw` GUI wake wrapper on Windows) that handles allowlisted CDN transfers (`i.pximg.net`, `static.zerochan.net`), Windows-safe folder templating, atomic non-clobbering file writes via `os.Root`, TOML/JSON sidecar generation, cross-browser SQLite download history, and idle auto-shutdown with gesture-bound `aether://wake` startup.

### Security Model (`aetherd`)
- **Loopback-only HTTP server** (`127.0.0.1`) with strict `Host` validation and `NoCORS` middleware (rejects `OPTIONS` preflight requests with `403` and emits no `Access-Control-*` headers).
- **Scoped authentication:** per-site tokens sent via `X-Aether-Token` (SHA-256 hashed in SQLite) for `pixiv` and `zerochan`, plus a separate local `admin.token` for CLI `/v1/admin/*` commands.
- **Locked archive root:** `archiveRoot` can only be set in `config.toml` (never over HTTP). On Windows it must be a **local fixed NTFS or exFAT drive** (no UNC/SMB network shares, no removable USB drives, no FAT32/ReFS). Duplicate multi-folder placements currently always use `copy` (`dupMode = "hardlink"` is accepted in config and reported in `/v1/capabilities` on NTFS, while `aetherd status` reports `dupModeEffective = "copy"`). exFAT is not journaled: shut down cleanly and do not keep sidecar files open in other programs while the daemon updates them.
- **Unprivileged install:** `install` writes only under `HKCU` (no administrator elevation required), and `aetherd` binds loopback-only `127.0.0.1` (no Windows Firewall prompt).
- **Strict transfer & filesystem bounds:** CDN host/path/extension allowlists, UTF-16 path length budgets, Windows reserved-name neutralization, and `os.Root` containment with non-clobbering atomic publishing.

## Features

### Pixiv (`aether-pixiv.user.js`)
- Downloads original-quality **illustrations**, **multi-page manga**, and **ugoira** (`<workId>_ugoira.zip` + `<workId>_ugoira_frames.json`).
- Writes `<workId>-meta.toml` metadata sidecars alongside media files.
- Batch archives artist profiles, user tag pages, bookmarks, and tag searches with a batch review modal and pause/resume/cancel HUD.
- Multi-page hover preview with bounded last-viewed-page memory.

### Zerochan (`aether-zerochan.user.js`)
- Full-resolution downloads from thumbnail grids and detail pages.
- Automatic detail-page fallback (`needsBrowser` repair) when inferred CDN URLs fail, plus manual HUD repair retry.
- Multi-page tag and listing batch crawling with folder-scoped deduplication and `dupMode` configuration (currently copies duplicate placements across folders; `dupModeEffective` reports `"copy"`).
- Hover preview on listing grids with explicit full-resolution zoom.

### Keyboard Shortcuts
| Key / Input | Action |
| --- | --- |
| `D` | Download hovered or focused thumbnail |
| `ArrowLeft` / `ArrowRight` / `Space` / Mouse Wheel | Navigate pages in multi-page hover previews |
| `Z` | Upgrade Zerochan hover preview to full resolution |
| `Escape` | Close hover preview or dismiss thumbnail button focus |

## Quick Start

Follow these four steps in order: **1. Daemon -> 2. Build & Install Userscripts -> 3. Create Tokens & Pair -> 4. Verify End-to-End**.

To install a release without building, use [Install & update from a release](#install--update-from-a-release-recommended) in place of Steps 1–2, then continue at Step 3.

### Install & update from a release (recommended)

Each release tag `vX.Y.Z` ships the userscripts and the daemon with the same version.

**Daemon:** download `aetherd.exe`, `aetherdw.exe` and `SHA256SUMS` from the [latest GitHub Release](https://github.com/WimpyWasp/aether-downloader/releases/latest). In PowerShell, from the download folder:

```powershell
# Each hash must equal the matching line in SHA256SUMS.
Get-FileHash -Algorithm SHA256 .\aetherd.exe, .\aetherdw.exe | Format-Table Hash, Path
Get-Content .\SHA256SUMS

$dest = "$env:LOCALAPPDATA\Aether"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
if (Test-Path "$dest\aetherd.exe") { & "$dest\aetherd.exe" stop }
Copy-Item .\aetherd.exe, .\aetherdw.exe $dest -Force

$cli = "$dest\aetherd.exe"
& $cli version
& $cli install --archive "$env:USERPROFILE\ArtArchive"   # first install only; omit --archive on updates
& $cli probe
```

To update the daemon, download the new release and repeat these commands. The dock shows **Daemon outdated** (a link to the latest release) when the installed daemon is older than the scripts need.

**Userscripts:** enable userscripts in your browser (see Step 2), then open each link. Tampermonkey shows its install page: click **Install**.

- Pixiv: <https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/aether-pixiv.user.js>
- Zerochan: <https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/aether-zerochan.user.js>

Tampermonkey updates these scripts automatically from the same branch (to check now: Tampermonkey toolbar menu -> **Check for userscript updates**). Your pairing token and settings stay in Tampermonkey storage across updates.

> **Copies pasted from a 1.0.0 build:** these already carry `@updateURL` / `@downloadURL` and update by themselves. Reinstall from the links above only if your copy has no `@updateURL` / `@downloadURL` lines, or if updates are disabled for it (script **Settings** -> **Updates** -> **Check for updates** unchecked). Install over the existing script (same name and namespace), so the token and settings stay.

### Prerequisites
- **Windows 10/11** with a **local fixed NTFS or exFAT drive** for the archive folder
- **Go `1.27+`** (or Go `1.21+`, which automatically downloads the Go `1.27` toolchain declared in `daemon/go.mod`)
- **Node.js `22.18+` or `24 LTS`** (`23.x` / `25.x` unsupported by Vitest; Node `22.18+` is required for native TypeScript imports in `build-userscripts.js`) & **npm**
- **Tampermonkey** on Chrome/Edge/Brave or Firefox

### Step 1 — Build & Install the Companion Daemon (choose ONE path)

#### Option A — Native Windows (PowerShell 5.1+ / Windows Terminal, no WSL or `make`)

Run from the repository root:

```powershell
$dest = "$env:LOCALAPPDATA\Aether"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Push-Location daemon
$env:CGO_ENABLED = "0"
go build -trimpath -o "$dest\aetherd.exe" ./cmd/aetherd
go build -trimpath -ldflags "-H windowsgui" -o "$dest\aetherdw.exe" ./cmd/aetherdw
Pop-Location

$cli = "$dest\aetherd.exe"
& $cli version
& $cli install --archive "$env:USERPROFILE\ArtArchive"
& $cli probe
```

Notes:
- Uses `Push-Location` / `Pop-Location` because PowerShell 5.1 rejects `&&`.
- Builds both `aetherd.exe` and `aetherdw.exe` into `%LOCALAPPDATA%\Aether`.
- Replace `$env:USERPROFILE\ArtArchive` with any local fixed NTFS or exFAT folder if desired (never include a trailing backslash inside quotes).
- `$cli` is a session variable; in a new terminal, re-create it with `$cli = "$env:LOCALAPPDATA\Aether\aetherd.exe"` (or optionally add `%LOCALAPPDATA%\Aether` to your User `PATH`).

#### Option B — WSL + Windows (builds in WSL, deploys to Windows)

Requires WSL2 with Windows interop enabled, GNU `make`, Linux Go, and Linux Node/npm. Run from the repository root:

```bash
make daemon-deploy

CMD_EXE="$(command -v cmd.exe 2>/dev/null || echo /mnt/c/Windows/System32/cmd.exe)"
WIN_LOCALAPPDATA="$("$CMD_EXE" /C 'echo %LOCALAPPDATA%' 2>/dev/null | tr -d '\r')"
AETHERD="$(wslpath -u "$WIN_LOCALAPPDATA")/Aether/aetherd.exe"

"$AETHERD" version
"$AETHERD" install --archive 'C:\ArtArchive'
"$AETHERD" probe
```

Important:
1. `make daemon-deploy` runs `install` without `--archive`, so you must run `install --archive ...` afterward to set your archive directory.
2. Always pass a single-quoted **Windows path** (`'C:\ArtArchive'`, `'D:\ArtArchive'`) — never `/mnt/c/...` or `/mnt/d/...`, and no trailing backslash inside quotes.
3. Always run the deployed Windows `aetherd.exe` (`"$AETHERD"`), never a Linux-built `aetherd` binary (Linux binaries store config/tokens in `~/.local/share/aether`, while Windows `aetherdw.exe` reads `%LOCALAPPDATA%\Aether`).

### Step 2 — Build & Install the Userscripts

Build the userscripts from the repository root:

- **Native Windows PowerShell** (uses `npm.cmd` to avoid `npm.ps1` execution-policy errors):
  ```powershell
  npm.cmd ci
  npm.cmd run build:userscripts
  ```
- **WSL**:
  ```bash
  npm ci && npm run build:userscripts
  wslpath -w "$PWD/dist-userscripts"
  ```

Outputs in `dist-userscripts/`: install **`aether-pixiv.user.js`** and **`aether-zerochan.user.js`** (skip `.meta.js` files and `aether-d0-probe.user.js`).

Enable userscripts in your browser:
- **Chrome / Edge / Brave (MV3 required):** Open `chrome://extensions`, open **Tampermonkey -> Details**, and enable **Allow User Scripts** (Chrome 138+; older Chromium/Edge builds require **Developer mode** at the top-right of `chrome://extensions`). Reload any already-open Pixiv/Zerochan tabs afterward.
- **Firefox:** Install Tampermonkey from Mozilla Add-ons and enable it (no Developer mode toggle needed).

Install the local scripts (works on both Chrome and Firefox without extra file-URL settings):
1. Open the Tampermonkey **Dashboard** and click **`+`** (Create a new script).
2. Open `dist-userscripts/aether-pixiv.user.js` in a text editor (from WSL you can access the path printed by `wslpath -w`, e.g. `\\wsl$\...`), copy the entire file, replace the starter template, and press `Ctrl+S`.
3. Repeat for `dist-userscripts/aether-zerochan.user.js`.
4. Do **not** double-click `.user.js` in Windows Explorer (Windows Script Host will throw a syntax error). Optional alternative: Tampermonkey Dashboard -> **Utilities -> Import from file** (or enable **Allow access to file URLs** on Chrome to drag-and-drop).

> **Note:** `@updateURL` / `@downloadURL` point to the `userscripts` branch, which the release workflow updates on each tag. Tampermonkey can replace a local build with the next release. `npm run dev:userscripts` only rebuilds files on disk — re-paste or re-import after rebuilding.

### Step 3 — Create Tokens & Pair in Browser

Create scoped site tokens **after** installing the userscripts (each token is printed once; copy only the raw token string, never `admin.token`):

- **PowerShell:**
  ```powershell
  & $cli token create --site pixiv --label chrome
  & $cli token create --site zerochan --label chrome
  ```
- **WSL:**
  ```bash
  "$AETHERD" token create --site pixiv --label chrome
  "$AETHERD" token create --site zerochan --label chrome
  ```

Open `https://www.pixiv.net/` (for Pixiv) and `https://www.zerochan.net/` (for Zerochan). On each site tab:
1. Click the daemon status pill at the bottom of the page (or the Tampermonkey toolbar icon -> **Pair / wake daemon**).
2. Click **Set Token…** first and paste that site's token.
3. Click **Wake** (it stays disabled until a token is set).
4. Approve the one-time browser prompt to open `aetherdw.exe` (check **Always allow**), and allow Chrome's Local Network Access prompt for `127.0.0.1` if prompted. Note the 10-second wake budget: if answering the first prompt or a first-run Defender scan takes longer, click **Wake** once more.
5. Confirm the Pairing card shows **Daemon: Ready** and **Token: Verified**.

### Step 4 — Verify End-to-End

1. Run `& $cli status` (or `"$AETHERD" status`) and confirm `state ready`, `writable true`, and your expected `archiveRoot` and `dataDir`.
2. **Pixiv check:** Open an artwork page and click **Download artwork** (or hover a thumbnail and press `D`) -> the HUD shows the saved count and the media + `<workId>-meta.toml` appear under `<archiveRoot>\pixiv\...`.
3. **Zerochan check:** Open an image detail page and click **Download original** (or hover a thumbnail and press `D`) -> the file appears under `<archiveRoot>\zerochan\...`.
4. **Wake test (optional):** Run `& $cli stop` (or `"$AETHERD" stop`), reload the site tab, and click **Wake** (or trigger a download) to confirm `aether://wake` restarts the daemon automatically.

### Windows system tray

When a browser wake starts `aetherdw.exe`, the AetherDownloader icon appears once the daemon is ready. Check the hidden icons next to the clock if you don't see it. Right-click the icon to see the version and active download count.

- **Open archive folder** opens the configured archive in Explorer. It is disabled if the archive was unavailable at startup.
- **Open config** opens `config.toml` in Notepad, or the data folder if the file is missing.
- **Open logs** opens the [log folder](#logs).
- **Stop** drains the daemon and removes the icon. A later browser wake can start it again.

Refreshing the status leaves the idle timer alone. The icon disappears on idle shutdown. Only the first launcher owns the daemon. If you started it with `aetherd run` or `aetherd wake`, stop it and use **Wake** in the browser to get the tray icon.

## Daemon CLI Reference

```text
aetherd run                                  Run in the foreground
aetherd wake                                 Wake or run without a tray icon
aetherd status                               Show running daemon status
aetherd stop                                 Drain and stop the daemon
aetherd install [--archive DIR] [--port N] [--idle 15m] [--verbose-log on|off]
aetherd uninstall                            Remove the aether:// registration
aetherd token create --site S [--label L]    Create a site token (printed once)
aetherd token list                           List active and revoked tokens
aetherd token revoke <id>                    Revoke a site token
aetherd probe [--archive DIR] [--live-cdn --pixiv-url U --zerochan-url U]
aetherd version                              Print version
```

- Running `aetherd.exe wake` directly in a console blocks until stopped or idle when it starts the daemon. In PowerShell, use `Start-Process 'aether://wake'` to launch the tray version.
- By default, configuration, SQLite history (`aether.db`), tokens, and logs live in `%LOCALAPPDATA%\Aether` on Windows, `$XDG_DATA_HOME/aether` or `~/.local/share/aether` on Linux/macOS, or `$AETHER_DATA_DIR` when set.

## Configuration (`config.toml`)

```toml
archiveRoot = "C:\\ArtArchive"
port = 17841
idleTimeout = "15m"
dupMode = "copy"
maxPathLen = 200
# ffmpeg = "C:\\ffmpeg\\bin\\ffmpeg.exe"
# verboseLog = true
```

| Field | Default | Notes |
| --- | --- | --- |
| `archiveRoot` | *(required for saving)* | Absolute path on a local fixed NTFS or exFAT drive (Windows); network/UNC shares, removable drives, FAT32 and ReFS rejected |
| `port` | `17841` | Loopback port (`1024`–`65535`) |
| `idleTimeout` | `"15m"` | Go duration string before idle shutdown (`"0"` disables auto-exit) |
| `dupMode` | `"copy"` | `"copy"` or `"hardlink"` accepted in config; duplicate multi-folder placement currently copies files (`dupModeEffective: "copy"` in `status`), and `/v1/capabilities` reports hardlink support on NTFS only |
| `maxPathLen` | `200` | Relative path cap in UTF-16 code units (`40`–`1000`) |
| `ffmpeg` | *(optional)* | Path to `ffmpeg` executable |
| `verboseLog` | `false` | Also write `logs/verbose-*.log` (see [Logs](#logs)). Set with `install --verbose-log on` |

**Configuration reload behavior:** `config.toml` is loaded only on daemon startup. After editing `config.toml` or re-running `install --archive/--port/--idle`, run `stop` so the next wake applies changes (if `port` changes, also update **Daemon port** in each userscript's **Settings**). Site tokens (`token create` / `token revoke`) hot-reload live.

### Folder Templates

Templates are edited in the userscript Settings modal and validated/rendered by the daemon:

- **Pixiv** default: `pixiv/{userName}-{userId}/{workId}-{title}`
  - Available tokens: `{workId}`, `{userId}`, `{userName}`, `{title}`, `{type}`, `{date}`
- **Zerochan** default: `zerochan/{character}`
  - Available tokens: `{workId}`, `{character}`, `{tag}`, `{title}`

## Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| `"aetherd is not installed or failed to start"` | `aetherdw.exe` is missing in `%LOCALAPPDATA%\Aether` (re-run Step 1 and `aetherd.exe install`), or answering the first `aether://` prompt / Windows Defender scan exceeded the 10 s wake budget (click **Wake** again). |
| `"rejected the token"` / `401` | Wrong site's token, pasted `admin.token`, or minted the token with a Linux `aetherd` binary instead of Windows `aetherd.exe`. Re-create the token with Windows `aetherd.exe` and paste it via **Set Token…**. |
| `"not writable"` / `archive_unavailable` | `archiveRoot` is unset, the daemon wasn't stopped after `install --archive`, or the drive is not a local fixed NTFS or exFAT volume. Run `stop`, verify `install --archive` points to a local fixed NTFS or exFAT folder, and wake again. |
| Userscript not running / missing in Tampermonkey menu | Chrome **Allow User Scripts** (or Developer Mode) is not enabled under `chrome://extensions`, or the Pixiv/Zerochan tab wasn't reloaded after enabling it. |

| A click on an artwork "does nothing" | Open the userscript **Settings → Activity log**: every download click has one line with its result (`saved`, `skipped` = already archived, `failed` + reason, `waiting` for the daemon, `missed` = the thumbnail changed under the pointer). Then check `logs\errors-*.log` for the daemon side. |

For foreground diagnostics, run `& $cli run` in a terminal (it prints every log line), and see [Logs](#logs).

### Logs

The daemon writes its log files to `%LOCALAPPDATA%\Aether\logs\` (or `<data directory>/logs`):

| File | When | Content | Kept |
| --- | --- | --- | --- |
| `errors-*.log` | Always | Failures and refusals only: failed / `needs_browser` downloads (with the CDN HTTP status), requests that the daemon refused from a paired script (status, code, work id, detail), startup failures. Refusals of requests without a valid token (any web page can send those) are counted and written at most once per minute, with no request data. | 30 days (20 MB safety cap) |
| `verbose-*.log` | `verboseLog = true` | Everything in the error log, plus saved files, scheduled retries, start/stop lines and one summary line per finished job. | 30 days or 10 MB in total, whichever comes first |
| `crash.log` | `aetherdw.exe` crash | Go runtime crash output | Not rotated |

- Files are JSON lines. URLs lose their user name, query and fragment, and the Windows user folder name is replaced by `<user>`. Tokens are never logged.
- A new file starts at each daemon start and each UTC day (verbose: also every 2 MB). Old files are deleted while the daemon runs.
- Only the running daemon opens the log files. A wake that finds the daemon already running does not touch them.
- A startup failure before the daemon could take its single-instance lock (for example a second wake while the first one is still shutting down) is not written to a file. Run `aetherd run` to see it.
- Files from versions before 1.1.1 (`aetherd.log`, `.1`–`.3`) are deleted after 30 days.

### Userscript activity log

Each userscript keeps its last 200 download clicks in Tampermonkey storage (**Settings → Activity log**, with **Copy** and **Clear**). The log holds the work id, the job id, the result and a short reason. It holds no token, titles, tags or page addresses.

- A click when the daemon has gone idle wakes it in the same click. The script knows when the daemon will idle-exit from the `X-Aether-Idle-Remaining` response header (an older daemon: 15 minutes after the last activity).
- If the daemon cannot be reached, download clicks wait (up to 20, each for at most 10 minutes) and run when it is ready again: click **Wake & Retry** in the panel, or wake it from another tab. Waiting clicks are dropped, with a notice, when you re-pair or close the panel.

## Development & Testing (Linux / WSL)

```bash
# Daemon: go vet, -race unit & e2e tests, and Windows cross-vet
make daemon-test

# Daemon: run native Windows filesystem / mutex / render test binaries via WSL
make daemon-test-win

# Userscripts: strict TypeScript check + Vitest suite (including two-way @grant AST gate)
make userscripts-test

# Legacy MV3 extension build & zip/xpi packaging
npm run build
npm run package    # or: make build
```

## Repository Structure

```text
.
├── daemon/                  # Go + SQLite companion daemon (cmd/aetherd, cmd/aetherdw, handlers, routes, internal)
├── src/
│   ├── core/                # Shared TypeScript shell, Shadow DOM UI, daemon client, wake & polling
│   ├── sites/               # Site descriptors & collectors (pixiv, zerochan, d0-probe)
│   ├── content/             # Legacy MV3 content scripts
│   ├── background/          # Legacy MV3 service worker
│   └── popup/               # Legacy MV3 popup UI
├── test/                    # Vitest suites, bundle @grant AST checks, and mock daemon/GM harnesses
├── docs/tampermonkey-design/# Companion & userscript architecture specification and roadmap
├── build-userscripts.js     # Vite 6 IIFE userscript builder + @grant gate
├── build.js                 # Legacy MV3 extension builder
└── Makefile                 # Daemon cross-compile, deploy, test, and extension targets
```

## Design Documents

- Architecture & redesign hub: [docs/tampermonkey-design/README.md](docs/tampermonkey-design/README.md)
- Companion daemon verdict, API contract & roadmap: [docs/tampermonkey-design/10-local-service-verdict.md](docs/tampermonkey-design/10-local-service-verdict.md)
- Legacy MV3 notes & site research: [ROADMAP.md](ROADMAP.md), [RESEARCH.md](RESEARCH.md)
