# AetherDownloader

Archiver for **Pixiv** and **Zerochan** pairing two lightweight **Tampermonkey userscripts** (`aether-pixiv`, `aether-zerochan`) with a single-instance local **Go + SQLite companion daemon** (`aetherd` / `aetherdw`).

> **Repository transition note:** The legacy Manifest V3 extension (`src/content/`, `src/background/`, `src/popup/`, `build.js`) remains in the tree alongside the companion + userscript architecture while Track B milestones are completed.

## Architecture

AetherDownloader splits browser-authenticated scraping from filesystem and download management:

- **Userscripts (`src/core/`, `src/sites/`):** Run inside a single closed Shadow DOM root with inline CSS. They handle page UI, site cookies/Cloudflare sessions, metadata extraction, batch crawling, hover previews, and submission over loopback (`@connect 127.0.0.1` only).
- **Companion Daemon (`daemon/`):** Single-instance Go service (`aetherd` CLI + `aetherdw` GUI wake wrapper on Windows) that handles allowlisted CDN transfers (`i.pximg.net`, `static.zerochan.net`), Windows-safe folder templating, atomic non-clobbering file writes via `os.Root`, TOML/JSON sidecar generation, cross-browser SQLite download history, and idle auto-shutdown with gesture-bound `aether://wake` startup.

## Features

### Pixiv (`aether-pixiv.user.js`)
- Downloads original-quality **illustrations**, **multi-page manga**, and **ugoira** (`<workId>_ugoira.zip` + `<workId>_ugoira_frames.json`).
- Writes `<workId>-meta.toml` metadata sidecars alongside media files.
- Batch archives artist profiles, user tag pages, bookmarks, and tag searches with a batch review modal and pause/resume/cancel HUD.
- Multi-page hover preview with bounded last-viewed-page memory.

### Zerochan (`aether-zerochan.user.js`)
- Full-resolution downloads from thumbnail grids and detail pages.
- Automatic detail-page fallback (`needsBrowser` repair) when inferred CDN URLs fail, plus manual HUD repair retry.
- Multi-page tag and listing batch crawling with folder-scoped deduplication and configurable duplicate handling (`copy` by default, or opt-in NTFS `hardlink` via `dupMode`).
- Hover preview on listing grids with explicit full-resolution zoom.

### Keyboard Shortcuts
| Key / Input | Action |
| --- | --- |
| `D` | Download hovered or focused thumbnail |
| `ArrowLeft` / `ArrowRight` / `Space` / Mouse Wheel | Navigate pages in multi-page hover previews |
| `Z` | Upgrade Zerochan hover preview to full resolution |
| `Escape` | Close hover preview or dismiss thumbnail button focus |

### Security Model (`aetherd`)
- **Loopback-only HTTP server** (`127.0.0.1`) with strict `Host` validation and `NoCORS` middleware (refuses preflight requests and web `Origin` headers).
- **Scoped authentication:** per-site bearer tokens (SHA-256 hashed in SQLite) for `pixiv` and `zerochan`, plus a separate local `admin.token` for daemon lifecycle CLI commands.
- **Locked archive root:** `archiveRoot` can only be set in `config.toml` (never over HTTP); network/UNC paths are rejected.
- **Strict transfer & filesystem bounds:** CDN host/path/extension allowlists, UTF-16 path length budgets, Windows reserved-name neutralization, and `os.Root` containment with non-clobbering atomic publishing.

## Quick Start

### Prerequisites
- **Go** `1.27+`
- **Node.js** & **npm**
- **Tampermonkey** (Chrome or Firefox)

### 1. Build the Companion Daemon
Cross-compile Windows binaries (`dist-daemon/aetherd.exe` and `dist-daemon/aetherdw.exe`):

```bash
make daemon-build
```

To deploy directly to `%LOCALAPPDATA%\Aether` from WSL:

```bash
make daemon-deploy
```

For a native build on your current OS:

```bash
cd daemon && go build -o ../dist-daemon/aetherd ./cmd/aetherd
```

### 2. Configure & Pair
Initialize `config.toml`, set your archive directory, and register the `aether://` wake handler (Windows):

```bash
aetherd install --archive "D:\ArtArchive"
```

Create scoped site tokens and paste them into each userscript's **Pairing** card (accessible from the Tampermonkey menu or HUD):

```bash
aetherd token create --site pixiv --label chrome
aetherd token create --site zerochan --label chrome
```

By default, configuration, SQLite history (`aether.db`), tokens, and logs live in `%LOCALAPPDATA%\Aether` on Windows, `$XDG_DATA_HOME/aether` or `~/.local/share/aether` on Linux/macOS, or `$AETHER_DATA_DIR` when set.

### 3. Build & Install Userscripts
```bash
npm ci
npm run build:userscripts
```

Outputs in `dist-userscripts/`:
- `aether-pixiv.user.js` (+ `aether-pixiv.meta.js`)
- `aether-zerochan.user.js` (+ `aether-zerochan.meta.js`)
- `aether-d0-probe.user.js` (local D0 loopback/wake diagnostic helper; not published on the update channel)

Install `aether-pixiv.user.js` and `aether-zerochan.user.js` in Tampermonkey. For active development, run `npm run dev:userscripts` to rebuild automatically on edits to `src/core/` or `src/sites/`.

### Daemon CLI Reference
```text
aetherd run                                  Run in the foreground
aetherd wake                                 Start in the background if not running
aetherd status                               Show running daemon status
aetherd stop                                 Drain and stop the daemon
aetherd install [--archive DIR] [--port N] [--idle 15m]
aetherd uninstall                            Remove the aether:// registration
aetherd token create --site S [--label L]    Create a site token (printed once)
aetherd token list                           List active and revoked tokens
aetherd token revoke <id>                    Revoke a site token
aetherd probe [--archive DIR] [--live-cdn --pixiv-url U --zerochan-url U]
aetherd version                              Print version
```

## Configuration (`config.toml`)

```toml
archiveRoot = "D:\\ArtArchive"
port = 17841
idleTimeout = "15m"
dupMode = "copy"
maxPathLen = 200
# ffmpeg = "C:\\ffmpeg\\bin\\ffmpeg.exe"
```

| Field | Default | Notes |
| --- | --- | --- |
| `archiveRoot` | *(required for saving)* | Absolute local directory path; UNC network shares rejected |
| `port` | `17841` | Loopback port (`1024`–`65535`) |
| `idleTimeout` | `"15m"` | Go duration string before idle shutdown (`"0"` disables auto-exit) |
| `dupMode` | `"copy"` | `"copy"` or `"hardlink"` (Zerochan multi-folder placements) |
| `maxPathLen` | `200` | Relative path cap in UTF-16 code units (`40`–`1000`) |
| `ffmpeg` | *(optional)* | Path to `ffmpeg` executable |

### Folder Templates

Templates are edited in the userscript Settings modal and validated/rendered by the daemon:

- **Pixiv** default: `pixiv/{userName}-{userId}/{workId}-{title}`
  - Available tokens: `{workId}`, `{userId}`, `{userName}`, `{title}`, `{type}`, `{date}`
- **Zerochan** default: `zerochan/{character}`
  - Available tokens: `{workId}`, `{character}`, `{tag}`, `{title}`

## Development & Testing

```bash
# Daemon: go vet, -race unit & e2e tests, and Windows cross-vet
make daemon-test

# Daemon: run native Windows NTFS / mutex / render test binaries via WSL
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
