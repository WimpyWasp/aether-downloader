# AetherDownloader — Local Windows Companion Daemon Verdict

- **Synthesized by:** Orchestrator (Neon)
- **Collaborators:** Claude Opus 5.5 ([Eval](06-opus-5.5-local-service.md), [Review](08-opus-5.5-service-review.md)) · GPT-6.3 Astra ([Eval](07-astra-6.3-local-service.md), [Review](09-astra-6.3-service-review.md))
- **Compared against:** [05-final-design-and-direction.md](05-final-design-and-direction.md) (Pure Tampermonkey architecture)
- **Date:** 2026-12-15 · **Revised:** 2026-12-16 — Council blocker resolutions applied (summary in [§7](#7-council-blocker-resolutions-2026-12-16); implemented in `daemon/` Milestone 1)

This document synthesizes our three-way evaluation of adding a lightweight local Windows companion service (written in Go or Rust, launched via NSSM or Windows Task Scheduler) paired with the two thin Tampermonkey userscripts.

---

## 1. Unanimous Executive Verdict

1. **For a personal Windows archive: choose Companion-First (`aetherd` in Go + two thin TypeScript userscripts).** It eliminates the highest-risk browser workarounds in [05](05-final-design-and-direction.md) — Browser API download mode, extension whitelists (`.toml`/`.json`/`.zip`/`.mp4`), `Downloads/` confinement, Chrome filename mangling, Blob RAM buffering, `chrome://downloads` flooding, 256-shard GM storage, Violentmonkey incompatibility, and browser WebCodecs codec gaps — while keeping the exact same browser UI, hover previews, and logged-in collection ergonomics.
2. **Choose Pure Tampermonkey ([05](05-final-design-and-direction.md)) ONLY if zero-install public distribution** (e.g., one-click GreasyFork install for Zerochan) is the primary goal, or if the **D0 spike** fails (e.g., browsers block loopback requests or `i.pximg.net` rejects native Go pulls).
3. **Reject Hybrid in v1.** Maintaining two download engines, two history stores, two path renderers, and two ugoira pipelines brings back the doubled test matrix we retired MV3 to escape, and risks silent duplicate writes into `Downloads/` when a daemon response is lost.
4. **Pick Go over Rust.** `CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build` cross-compiles cleanly from WSL with zero C toolchain; Go 1.25+ provides stdlib traversal-safe `os.Root`; `modernc.org/sqlite` is pure Go; and the daemon is ~2.5 kLOC of I/O-bound glue where Go's iteration speed outweighs Rust's smaller idle RAM.
5. **On-demand wake-up (`aether://wake` + idle auto-shutdown) with optional Task Scheduler always-on mode — never NSSM `LocalSystem`.** Never run under NSSM's default `LocalSystem` (Session-0 privilege escalation on any path bug, broken NTFS `CREATOR OWNER` ACLs leaving the user read-only, blind to mapped drives/NAS). By default, register a per-user `HKCU\Software\Classes\aether` URI handler (`aether://wake`, strictly zero arguments) so `aetherdw.exe` boots in ~200–500 ms only when a userscript wakes it, and cleanly exits after an idle timeout (e.g., `idleTimeout = "15m"`) once the queue drains (0 MB RAM when idle). Setting `idleTimeout = "0"` keeps the daemon running after a wake. The per-user logon Task Scheduler task (`aetherd install --autostart`, `PT0S`) is deferred to T6. If downloads ever *must* survive Windows sign-out, use a native Go `golang.org/x/sys/windows/svc` adapter (~100 LOC) under a dedicated least-privileged account rather than unmaintained NSSM 2.24.
6. **Do NOT wrap `gallery-dl`.** Keep `aetherd` strictly a **browse-driven plan executor**, never a crawler. `gallery-dl` wins for unattended CLI crawling from a URL; Aether wins for archiving the exact logged-in, filtered, hover-reviewed view in your browser without exporting cookies.

---

## 2. Responsibility Split & Session Boundary

> **Golden Rule:** *Anything requiring login cookies or Cloudflare clearance stays in the browser userscript. Anything touching the filesystem, Referer-only CDN media bytes, history, or video conversion moves to `aetherd`.* Zero cookies or credentials ever leave the browser.

| Layer | Owns | Explicitly Does NOT Own |
| --- | --- | --- |
| **Site Userscripts** (`aether-zerochan.user.js`, `aether-pixiv.user.js`) | Shadow DOM UI (D4), floating thumbnail button, hover previews (D5), key firewall, SPA routing, filter UX, same-origin Pixiv `/ajax/*` & Zerochan HTML pagination/detail pages, challenge/end-reason detection, browser-side URL repairs (`needs_browser`) | `GM_download`, GM download history, path/TOML rendering, media Blob buffering, WebCodecs |
| **Shared TS Client** (`src/core/daemon/`) | Fixed loopback transport (`GM_xmlhttpRequest` to `http://127.0.0.1:<port>/v1` with explicit JS deadline + `abort()` + settle-once guard), site-scoped pairing token, capability/version checks, idempotent job & chunk submission, 1 s visible short-poll HUD updates, `www.*` 429 cooldown in `GM_setValue`, Wake & Retry button | Generic page-to-daemon bridge, silent `Downloads/` fallback, CDN cooldowns |
| **Go Daemon** (`aetherd.exe` + `aetherdw.exe`) | Authoritative path templating & Windows path validation (`os.Root`), dry-run `/v1/plan`, allowlisted CDN pulls (`i.pximg.net` with fixed `Referer`, `static.zerochan.net`), magic-byte sniffing, two-phase non-clobbering writes, TOML (`pelletier/go-toml/v2`) & `_ugoira_frames.json` sidecars, SQLite WAL state/history, in-memory CDN 429 cooldowns, optional offline `ffmpeg` conversion | Crawling HTML/API feeds, Pixiv/Zerochan cookies, arbitrary URLs or client-supplied filesystem paths |

### What "Safe to Close Tab" Means

1. Userscript freezes source, filters, template, and options, calls `POST /v1/plan` for a daemon-rendered preview, and asks the user to confirm.
2. Userscript creates the job (`PUT /v1/jobs/{clientUUID}`, persisted locally before first send) and submits resolved works incrementally in chunks of **≤ 25 works** (and ≤ 256 KB body) via `PUT /v1/jobs/{id}/chunks/{seq}`. Only one unsealed `collection` job may exist per site (`409` + existing `jobId`; an unsealed job idle for 10 min is auto-sealed as `stale`).
3. Each chunk commits its works, payload SHA-256 digest, receipt, and collection cursor in **one SQLite transaction** (same seq + digest replays receipt; changed digest returns `409`). Already-accepted items download immediately and survive tab closure or reboot.
4. HUD displays distinct counters: **`discovered · accepted · saved · need browser`**. Only when collection finishes and the job is **sealed** (`POST /v1/jobs/{id}/actions` with `{"action":"seal","finalSeq":N}`, which requires chunks `0..N` with no gaps) does the HUD announce **"You can close this tab"** (calling out any `needs_browser` repairs). An unsealed job is never reported complete. `needs_browser` outputs stay repairable after seal (`repair` action).

---

## 3. Hardened Localhost Security & API Contract

### 3.1 Security Invariants (All Mandatory)

- **Loopback bind only:** Bind IPv4 `127.0.0.1:<port>` (never `0.0.0.0`; userscripts connect to literal `127.0.0.1`, avoiding Windows `localhost` → `::1` delays). No Windows Firewall prompt.
- **Per-script, site-scoped 256-bit tokens:** Issued locally via CLI (`aetherd token create --site zerochan|pixiv`), stored in script-private GM storage (never in URLs, page DOM, logs, or settings exports), sent via custom header **`X-Aether-Token`** using `crypto/subtle.ConstantTimeCompare`. Scope restricts **jobs, history, AND CDN fetch hosts** (the Pixiv token cannot fetch `static.zerochan.net` or read Zerochan jobs).
- **Auth on EVERY endpoint (including `/v1/ping` and `/v1/capabilities`):** Unauthenticated requests return an empty `401` with no `Server` header. Token hashes are cached in memory, so `/v1/ping` touches zero SQLite. HUD distinguishes states cleanly: connection refused → *asleep*; `503` + `Retry-After` → *starting*; `503` + `X-Aether-State: draining` → *shutting down, wake again*; `401` → *re-pair*; `200` + API mismatch → *update*.
- **Separate admin channel:** The CLI authenticates with `%LOCALAPPDATA%\Aether\admin.token` (created by the daemon, mode 0600) on `/v1/admin/{status,stop,reload-tokens}`. Site tokens are rejected on admin routes, and the admin token is rejected on site routes.
- **Anti-CSRF & Anti-DNS-Rebinding:** Zero `Access-Control-*` headers ever (`OPTIONS` → `403`); strict literal `Host: 127.0.0.1:<port>` check (else `421`); JSON `Content-Type` required for mutating calls; `GM_xmlhttpRequest` with `@connect 127.0.0.1`, `anonymous: true`, `redirect: "error"`. Record actual TM/VM `Origin` values in D0 before tightening `Origin` rejection.
- **Typed CDN Allowlist & Anti-SSRF:** Daemon constructs/validates typed CDN requests — HTTPS only, default port, exact host (`i.pximg.net` or `static.zerochan.net`), approved path family, work ID, and output kind must match; redirects disabled (`CheckRedirect` error); custom `net.Dialer.Control` blocks loopback, RFC 1918, link-local, and ULA IPs after DNS resolution.
- **Path Confinement (`os.Root`):** `archiveRoot` lives **only** in `%LOCALAPPDATA%\Aether\config.toml` (no HTTP endpoint ever). Client sends structured metadata facts, never filesystem paths. Daemon renders & validates full path (no `..`, no absolute/UNC/drive/device prefixes, **no `:`** blocking NTFS alternate data streams, no reserved Windows names, no trailing dots/spaces, length cap), verifies sniffed magic bytes match the allowed output extension, and writes exclusively through Go 1.25+ `os.Root`.

### 3.2 Converged HTTP Endpoints (`/v1`)

All mutating requests need `Content-Type: application/json`, a body ≤ 256 KB, and the `X-Aether-Token` header. Unknown JSON fields are rejected. Before cold start finishes, every route except `/v1/ping` and `/v1/admin/*` returns `503` + `Retry-After: 1`.

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /v1/ping` | site or admin | In-memory readiness probe: `200 {"ok":true,"ready":false\|true,"incarnation":"<uuid>","api":1,"rev":N}`. Zero SQLite. Resets the idle timer. Served before the DB opens |
| `GET /v1/capabilities` | site | API version, site, archive **label** (base name only), `writable`, `features[]`, `caps {ffmpeg, hardlink, push:false}`, `limits {chunkWorks:25, bodyBytes:262144}`, template defaults |
| `POST /v1/plan` | site | Dry run (≤ 25 works): rendered paths + `new` / `skip` / `elsewhere` per output. No writes |
| `PUT /v1/jobs/{clientUUID}` | site | Idempotent creation: `201` new, `200` identical replay, `409 conflict` on a different body, `409 collecting_job_exists` + `jobId` when the site already has a live unsealed `collection` job |
| `PUT /v1/jobs/{id}/chunks/{seq}` | site | ≤ 25 works. Works, outputs, payload SHA-256, receipt and cursor commit in one transaction. Same seq + same digest replays the receipt; different digest → `409 digest_mismatch`; after seal → `409 sealed` |
| `POST /v1/jobs/{id}/actions` | site | Closed set, idempotent by `opId` (same `opId` + different body → `409`): `seal` (`finalSeq`, chunks `0..finalSeq` contiguous, else `409 non_contiguous` with `missing`/`extra`), `pause`, `resume`, `cancel`, `retry_missing` (requeue `failed`/`canceled`), `repair` (`{outputId, url}`; only `needs_browser` outputs; allowed after seal) |
| `GET /v1/jobs?since=<rev>` | site | Aggregated 1 s short-poll. Answers from the in-memory revision counter (no SQLite) when nothing changed. Passive: does **not** reset the idle timer |
| `GET /v1/jobs/{id}` | site | One job with counters, `needsBrowser` list, and outputs |
| `GET/PUT /v1/settings/templates` | site | Site-scoped relative folder template (`{"folder":"…"}` or `{"reset":true}`). Never `archiveRoot` |
| `GET /v1/admin/status` · `POST /v1/admin/stop` · `POST /v1/admin/reload-tokens` | admin | Local CLI control channel. Works while starting and draining |

**Dropped from v1:** `POST /v1/collection/lease` (replaced by the one-unsealed-collection-per-site rule on job creation) and `POST /v1/cooldowns` (the daemon tracks CDN 429 cooldowns in memory; the userscript tracks `www.*` cooldowns in `GM_setValue`). `POST /v1/history/lookup` and `refresh_source` move to T3.

#### `WorkFacts` payload (chunk and plan bodies)

The client sends facts, never paths. The daemon validates every descriptor against the site policy (HTTPS, exact CDN host, default port, no query, approved path family, work ID and page must match the URL) and renders all paths itself. A descriptor for another site's CDN returns `403 url_not_allowed`.

```jsonc
// Zerochan (static.zerochan.net, /<Name>.full.<id>.<ext> or /full/<xx>/<yy>/<id>.<ext>)
{ "workId": "3912345", "title": "",
  "outputs": [{ "page": 0, "url": "https://static.zerochan.net/Hatsune.Miku.full.3912345.png", "inferred": true }],
  "zerochan": { "character": "Hatsune Miku", "tag": "Hatsune Miku", "tags": ["Hatsune Miku", "VOCALOID"], "width": 1200, "height": 1800 } }

// Pixiv (i.pximg.net, /img-original/img/…/<id>_p<n>.<ext> or /img-zip-ugoira/img/…/<id>_ugoira<W>x<H>.zip)
{ "workId": "123456789", "title": "Title",
  "outputs": [{ "page": 0, "url": "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/123456789_p0.png" },
              { "page": 1, "url": "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/123456789_p1.jpg" }],
  "pixiv": { "userId": "5", "userName": "artist", "type": "manga", "aiGenerated": false,
             "tags": ["オリジナル"], "tagsTranslated": ["original"], "description": "<caption html>",
             "width": 1000, "height": 1400, "pageCount": 2, "bookmarks": 0, "likes": 0, "views": 0,
             "createDate": "…", "uploadDate": "…",
             "ugoira": { "mime_type": "image/jpeg", "frames": [{ "file": "000000.jpg", "delay": 40 }] } } }
```

- `inferred: true` marks a Zerochan URL built by the thumbnail transform. A `404` on it becomes `needs_browser` (the HUD shows a repair item); a `404` on a non-inferred URL is `failed`.
- Pixiv sidecars are added by the daemon: `<id>-meta.toml` always, `<id>_ugoira_frames.json` when `ugoira.frames` is present.
- File names: Zerochan keeps the decoded CDN name (`Hatsune.Miku.full.3912345.png`, else `<id>.<ext>`); Pixiv uses `<id>.<ext>` for one page, `<id>_p<n>.<ext>` for many, `<id>_ugoira.zip` for ugoira.
- Templates: Zerochan `zerochan/{character}` (tokens `workId`, `character`, `tag`, `title`; skip scope `folder`); Pixiv `pixiv/{userName}-{userId}/{workId}-{title}` (tokens `workId`, `userId`, `userName`, `title`, `type`, `date` = first 10 chars of `createDate`; skip scope `work`). The site folder prefix keeps both sites apart inside one `archiveRoot`.

### 3.3 Proactive Wake-Up & Single-Instance Guarantee

- **Cold-start order (daemon):** acquire lock → bind `127.0.0.1:<port>` → serve `/v1/ping` immediately (`200 {"ok":true,"ready":false,"incarnation":"…"}`) → open SQLite, migrate, load token hashes, open `archiveRoot`, run crash recovery → start workers → `ready:true`. Mutating and data endpoints return `503` + `Retry-After: 1` until ready.
- **Client wake rules (userscript):**
  1. On page load, a **paired** script sends `GET /v1/ping`. An unpaired script skips the automatic ping. Connection refused → quiet *Sleeping* state; no protocol prompt on background tabs.
  2. On a user click or keydown (Download / Batch / Settings / Wake), if the state is *Sleeping*, the script fires `aether://wake` **synchronously inside the event handler** by clicking an `<a href="aether://wake">` in the closed ShadowRoot. There is no `await` before it, so the user activation is kept.
  3. The script then polls `GET /v1/ping` until `ready:true`, with a **10 s** total wake budget (covers the Windows ~2 s loopback SYN retry, the first-time protocol dialog and a Defender scan).
  4. Every `GM_xmlhttpRequest` has an explicit JS deadline timer, calls `abort()` on expiry, and resolves once (settle-once guard). Chrome Tampermonkey ignores `details.timeout` in fetch mode.
  5. A mid-job or stale-tab failure shows a one-click **"Daemon asleep — Wake & Retry"** button. A timer never fires `aether://wake`.
  6. `503` + `X-Aether-State: draining` means the daemon is exiting: wait for connection refused, then offer Wake & Retry.
- **Protocol registration (`aetherd install`):** `HKCU\Software\Classes\aether` gets `(Default) = "URL:Aether Wake Protocol"` and `"URL Protocol" = ""`. `shell\open\command` is a `REG_SZ` with `%LOCALAPPDATA%` already expanded to an absolute path: `"C:\Users\<you>\AppData\Local\Aether\aetherdw.exe" wake`. There is **no `"%1"`**. `aetherdw wake` ignores any extra arguments.
- **Idle shutdown:** a `RWMutex` + `draining` gate makes "nothing to do" and "start draining" one atomic step; requests arriving after that get `503` + `X-Aether-State: draining`. Only these keep the daemon awake: `queued`/`running`/`prepared` outputs, scheduled retries, active `ffmpeg` (T5), and unsealed jobs with activity in the last 10 min. `paused` jobs, `needs_browser`-only jobs, terminal jobs and passive polls (`GET /v1/jobs`) do **not**. Accepted jobs survive reboot (they are in SQLite) and resume on the next wake.
- **Single instance (existence-only Windows mutex):**
  1. `CreateMutexW(nil, 0 /* bInitialOwner = FALSE */, "Local\\AetherDownloaderDaemon")`. The handle stays open for the whole process lifetime and is closed only after HTTP shutdown and DB close. There is no thread ownership, no `ReleaseMutex`, and no `WAIT_ABANDONED` handling. The kernel closes the handle on exit or crash, so a stale lock is impossible.
  2. On `ERROR_ALREADY_EXISTS`: close the handle. If `tcpDial(127.0.0.1:<port>, 200 ms)` succeeds and `/v1/admin/status` does not report `draining` → exit `0` (already running). Otherwise sleep 100 ms and retry, for up to 5 s, so a wake that races a draining shutdown takes over instead of being lost.
  3. Non-Windows dev builds run the same loop with `flock(LOCK_EX|LOCK_NB)` on `<dataDir>/aetherd.lock`.
- **Plain loopback bind:** standard Go `net.Listen("tcp4", "127.0.0.1:<port>")`. On Windows Go sets neither `SO_REUSEADDR` nor `SO_EXCLUSIVEADDRUSE`; we do **not** add `SO_EXCLUSIVEADDRUSE`, because it makes the predecessor's `TIME_WAIT` sockets (~120 s) block a wake right after an idle shutdown. The mutex already guarantees one daemon. A short bounded bind retry (2 s) covers a predecessor that is still closing its listener; an unrelated program on the port is a visible error.

### 3.4 Extensibility & Laravel Go-Aligned Layout

Built on pure Go stdlib in v1 (no beta framework lock-in) while mirroring **official Laravel Go** (`github.com/laravel/go-framework`) conventions so adopting it later — including Inertia/Vite (`resources/`) for a local archive web UI — is a low-friction outer-shell swap:

- **Feature route groups + site policy registry:** Each site registers one policy (CDN host/path pattern, fixed headers, template tokens, sidecar format), and each new feature adds a handler package + route group in `routes/api.go` inheriting the shared security middleware stack automatically.
- **Laravel Go function signatures:** Standalone package functions under `handlers/<feature>/` using a thin local `httpx.Request`/`httpx.Response` wrapper (`func Show(r *httpx.Request) *httpx.Response`) — no PHP-style stateful controller classes. Background work uses plain structs with `Handle(ctx context.Context) error` (matching `go.laravel.com/queue`), and periodic idle/cooldown ticks register in `bootstrap/app.go`.

```text
daemon/
├── cmd/aetherd/main.go           # console CLI → console.Main (no root package main)
├── cmd/aetherdw/main.go          # windowsgui launcher → console.RunWake; debug.SetCrashOutput(logs/crash.log)
├── console/                      # run, wake, status, stop, token create|list|revoke, install, uninstall, probe, version
├── bootstrap/app.go              # cold-start wiring: lock → bind → ping → DB → recover → workers → ready; ordered shutdown
├── routes/api.go                 # func API(r *httpx.Router) mapping /v1/* → handler funcs + per-route middleware
├── handlers/{ping,capabilities,plan,jobs,templates,admin}/  # func X(r *httpx.Request) *httpx.Response, reading r.Deps
├── middleware/                   # HostCheck, NoCORS, AuthToken, IdleGate, JSONOnly
├── models/                       # plain structs (Job, Output, Placement, WorkFacts, PixivMeta, ZerochanMeta, …)
├── jobs/                         # DownloadOutput.Handle(ctx) error, bounded per-site scheduler, crash Recover
├── database/migrations/          # ordered Go migrations (0001_initial)
└── internal/                     # app (Deps, Lifecycle, Rev, Tokens), httpx, sites, fetch, fsx, render,
                                  # sidecar, store, config, lock, winreg
```

Import direction is acyclic: `cmd/*` → `console` → `bootstrap` → `routes` → `handlers/*`, `middleware`, `jobs`, `database/migrations` → `internal/*`, `models`. Handlers get everything from `r.Deps` (`*app.Deps`); there are zero package-level globals.
```

---

## 4. Storage, Crash-Safe Publishing & Windows Operations

### 4.1 SQLite Schema & Two-Phase Non-Clobbering Publish

- **DB location:** `%LOCALAPPDATA%\Aether\aether.db` (WAL mode, single writer, short transactions, schema versioned — **never** stored on SMB/NAS even if `archiveRoot` is remote).
- **Three separate identities:**
  1. **Logical:** `(site, work, revision, role, page)`
  2. **Placement:** `(output, normalized destination)`
  3. **Bytes:** `SHA-256`
- **Two-phase atomic publish (fixes SQLite/NTFS split-brain and Go `os.Rename` overwrite trap):**
  1. Reserve destination; stream CDN response to an exclusive sibling `.part` temp file while sniffing magic bytes and computing SHA-256; flush/sync and close.
  2. Commit a `prepared` SQLite row recording `(tempPath, finalPath, length, sha256)`.
  3. **Publish media without clobbering:** call `root.Link(tmp, final)` followed by `root.Remove(tmp)` — fails atomically with `EEXIST` if a competing file already exists (no TOCTOU race). If the existing file has the same digest it is adopted; otherwise the output fails with `exists_conflict`. **There is no path-based `MoveFileEx` fallback:** v1 supports only verified local NTFS archives (checked at startup with `GetDriveType` + `GetVolumeInformation`), and fails clearly on other volumes. Owned sidecars (`-meta.toml`, `_ugoira_frames.json`) replace via `root.Rename` **only** when the database holds a placement for that path and the on-disk SHA-256 equals the recorded prior digest; a user-edited sidecar is left alone and the output fails with `sidecar_modified_externally`.
  4. Commit `saved` row.
  5. **Crash recovery on startup:** Temp names are deterministic (`<dir>/.aether-<outputId>.part`) and recorded in SQLite before the first byte. `running` rows are requeued and their temp removed. `prepared` rows are reconciled against disk — adopt a final file with the matching digest, finish a verified pending publish if the final is absent, requeue if neither exists, mark **Unknown** if the final holds different bytes. Only temp paths recorded in the database are deleted (no directory globbing).
- **Duplicates & `reindex`:** Default `dupMode = "copy"` (avoids shared-edit and OneDrive surprises). Opt-in `dupMode = "hardlink"` for immutable originals on a single NTFS volume (hash-verified when revision is absent; copy fallback across volumes; sidecars always independent). Keep SQLite backups for active jobs/receipts; offer `aetherd reindex` to verify placements on disk (re-hashing files, marking edited files `present-unverified`, requiring a recoverable Zerochan ID via placement manifest or template ID).

### 4.2 Windows Packaging, Task Scheduler & WSL Deploy

- **Two binaries from one Go codebase (`python`/`pythonw` pattern):**
  - `aetherd.exe` (console subsystem): CLI for `run`, `status`, `token`, `install`, `uninstall`, `reindex`, `version`.
  - `aetherdw.exe` (`-ldflags "-s -w -H windowsgui"`): silent background process launched by Task Scheduler with no console flash.
  - Spawn external `ffmpeg`/`ffprobe` with `CREATE_NO_WINDOW`.
- **Windows registration (`aetherd install`):**
  - **Default (on-demand):** Registers per-user `HKCU\Software\Classes\aether` with `"URL Protocol" = ""` and an absolute `REG_SZ` command `"C:\Users\<you>\AppData\Local\Aether\aetherdw.exe" wake` (no `%1`, zero admin required) with `idleTimeout = "15m"` in `config.toml`. `aetherd uninstall` removes the keys.
  - **Optional always-on (`aetherd install --autostart`, deferred to T6):** Registers a limited interactive logon Task Scheduler task for `%USERDOMAIN%\%USERNAME%` with `ExecutionTimeLimit = PT0S` (removes Windows' default 72-hour kill cutoff), `AllowStartIfOnBatteries` + `DontStopIfGoingOnBatteries`, bounded auto-restart, `MultipleInstances IgnoreNew`, and `idleTimeout = "0"`.
  - JSON `slog` log under `%LOCALAPPDATA%\Aether\logs\aetherd.log`, rotated at startup only when > 10 MB, keeping 3 old files. `aetherdw` sends fatal runtime crashes to `logs\crash.log` via `debug.SetCrashOutput`.
- **WSL → Windows deploy (`make daemon-deploy`):** Build with `CGO_ENABLED=0 GOOS=windows GOARCH=amd64`, stage and verify, drain/stop running task, wait for exit, rename existing binary to `.old.exe` (fail loudly on rename error), copy new binary, start task, verify authenticated health. Run real NTFS `os.Root`/hardlink/long-path tests via WSL Windows interop (`daemon-test-win`).

### 4.3 Ugoira Conversion (Separate T5 Milestone)

- **Always commit ZIP + `_ugoira_frames.json` first in T2.**
- **Why T5 stays separate:** In Round 4 local testing with FFmpeg 6.1.1 on the 40/120/60 ms JPEG concat fixture, `showinfo` reported **0, 40, 160, 240 ms** instead of ending at **220 ms** due to `image2`'s default 1/25 s (40 ms) timebase quantization.
- **T5 recipe & gate:** Locally configured external `ffmpeg` (not bundled), `CREATE_NO_WINDOW`, bounded zip-slip-safe extraction into private temp dir, `pad=ceil(iw/2)*2:ceil(ih/2)*2` for odd dimensions (`yuv420p`), `-fps_mode vfr`, explicit timebase/framerate handling (`option framerate 1000` + `-video_track_timescale 1000` verified against `gallery-dl` reference), and **`ffprobe` release gates on both 40/120/60 ms (→ 0/40/160 ms, 220 ms total) AND odd delays (33 ms / 17 ms)**. Failed or cancelled encodes always leave ZIP + frames JSON intact.

---

## 5. D0 Spike & Revised Companion-First Roadmap

Run **D0** (replaces browser-save/WebCodecs items of T0) on real desktop Windows Chrome + Firefox before writing production code:

1. **Loopback connectivity & LNA:** `GM_xmlhttpRequest` to `http://127.0.0.1:<port>` with `@connect 127.0.0.1`, `anonymous: true`, `redirect: "error"` from both `https://www.pixiv.net` and `https://www.zerochan.net` on Chrome (testing Local Network Access allow/deny) and Firefox (TM baseline; check VM separately). Record exact `Origin` headers sent.
2. **Native Go CDN pulls:** Burst **~50 Zerochan originals** at production pace (2 concurrent, 500 ms) across formats + Pixiv mixed PNG/JPEG pages + a large ugoira ZIP with fixed `Referer`. Compare byte hashes against browser downloads.
   - **Asymmetric stop rule:** If `i.pximg.net` fails Go pull OR required browsers cannot pair/reach loopback reliably → **stop and build Pure Tampermonkey ([05](05-final-design-and-direction.md))**. If *only* `static.zerochan.net` fails Go pull while browser XHR succeeds → decide between Zerochan-only bounded push (≤ 64 MB, `caps.push`) vs [05](05-final-design-and-direction.md). Never export cookies.
3. **Windows NTFS, wake-up & single-instance:** Verify Go 1.25+ `os.Root`, `root.Link` + `root.Remove`, deep paths, `aether://wake` cold-start latency + one-time "Always allow" prompt on Chrome/Firefox, page-load authenticated `GET /v1/ping` latency, concurrent `Local\AetherDownloaderDaemon` mutex + shutdown-vs-wake handoff, idle auto-shutdown, and WSL `127.0.0.1` reachability for dev.
4. **Retained browser checks from 05:** `window.onurlchange` under `@sandbox DOM`, closed ShadowRoot + key firewall, raw update channel, and live sanitized Zerochan HTML fixtures.

| Phase | Scope | Gate |
| --- | --- | --- |
| **D0 — Spike** | Run the 4 spike checks above on Windows Chrome + Firefox | `spike-results.md`; confirm Companion-First vs fallback to `05` |
| **T1a — `aetherd` core** | Laravel Go-aligned Go module (`aetherd` + `aetherdw`), existence-only mutex, `aether://wake` + idle shutdown, authenticated `/v1/ping` + `/v1/*` API + admin channel, site policy registry, security middleware, `os.Root` two-phase writer, allowlisted fetcher, SQLite migrations/recovery, `aetherd probe`, `make daemon-deploy` | End-to-end `curl` job on Windows + single-instance/wake/CSRF/rebinding/traversal/ADS/crash-recovery tests pass |
| **T1b — Core UI + Zerochan** | Strict TS scaffold, custom `build.js`, Shadow DOM UI + floating button + key firewall, daemon client (1 s visible poll), incremental chunks + `/v1/plan` review, Zerochan port + all Zerochan bug fixes | `zerochan-v1.0.0` + `daemon-v0.1.0`; closed-tab continuation & inferred-404 repair pass |
| **T2 — Pixiv Parity + MV3 Retirement** | Pixiv locale routes, scoped bookmarks/search, mixed `/pages`, daemon TOML, ugoira ZIP+JSON; tag `mv3-final` & delete MV3 files | `pixiv-v1.0.0`; independent script upgrade verified against daemon |
| **T3 — History UX & Badges** | Listing "already downloaded" badges (`POST /v1/history/lookup`), resume-collection prompt, missing-output retry, optional NTFS hardlinks, `aetherd reindex` | Verified placement recheck + cross-browser dedup |
| **T4 — Zerochan Filters** | Browser-side listing dimensions + verified-coverage tag/favorite filters | Coverage indicators verified on live fixtures |
| **T5 — Offline FFmpeg Ugoira** | Derivative `ffmpeg` MP4/WebM/APNG/GIF from saved ZIP + `_ugoira_frames.json` | `ffprobe` exact PTS gate on 40/120/60 ms + 33/17 ms odd delays |
| **T6 — Polish** | Optional tray icon, filename templates, credential rotation, diagnostics, Violentmonkey qualification | — |

---

## 6. Locked-In Direction & Remaining Confirmation Before D0

**Locked in:**
- **Companion-First** (`aetherd` / `aetherdw` in Go + two thin TypeScript userscripts, no Hybrid v1).
- **On-demand wake-up (`aether://wake` + idle auto-shutdown)** with proactive authenticated `GET /v1/ping` on page load for paired scripts, synchronous gesture-bound wake, and a 10 s client wake budget (Task Scheduler always-on mode deferred to T6).
- **Strict single-instance** via an existence-only Windows named mutex (`Local\AetherDownloaderDaemon`, `bInitialOwner = FALSE`, held for the process lifetime) + TCP-probe handoff loop. Plain `net.Listen` bind (no `SO_EXCLUSIVEADDRUSE`).
- **Extensible, Laravel Go-aligned layout** (`bootstrap/`, `routes/`, standalone `handlers/`, `middleware/`, `models/`, `jobs/`, `database/migrations/`, `console/`, framework-agnostic `internal/`).

**Confirm before starting D0:**
1. **Site order:** Start with **Zerochan (`T1b`), then Pixiv (`T2`)**, or flip to **Pixiv first**?
2. **Zerochan multi-tag folders:** Keep independent **copies** as the default (with same-volume NTFS hardlinks opt-in)?

---

## 7. Council Blocker Resolutions (2026-12-16)

The council review of the first version of this verdict raised eight blockers. All are resolved in the sections above; this table is the index.

| # | Blocker | Resolution | Where |
| --- | --- | --- | --- |
| 1 | Mutex ownership semantics (`WaitForSingleObject` on a mutex owned by another thread, `WAIT_ABANDONED`) | Existence-only mutex: `CreateMutexW(nil, FALSE, "Local\\AetherDownloaderDaemon")`, held for the process lifetime, closed after HTTP shutdown + DB close. On `ERROR_ALREADY_EXISTS`: close handle; healthy TCP probe → exit 0; else retry every 100 ms for 5 s. Non-Windows: same loop with `flock(LOCK_EX\|LOCK_NB)` | §3.3 |
| 2 | `SO_EXCLUSIVEADDRUSE` blocks re-bind for `TIME_WAIT` (~120 s) after idle shutdown | Dropped. Plain `net.Listen("tcp4", …)` plus 2 s bounded bind retry | §3.3 |
| 3 | Cold-start ordering, wake timing and gesture rules undefined | Lock → bind → ping (`ready:false` + `incarnation`) → DB/migrate/recover → `ready:true`; `503` + `Retry-After: 1` until ready. 10 s client wake budget; JS deadline + `abort()` + settle-once on every request; synchronous `<a href="aether://wake">` click in the gesture; Wake & Retry button (never from a timer); unpaired scripts skip the page-load ping. Absolute `REG_SZ` command, `"URL Protocol" = ""`, no `%1`, extra args ignored. `RWMutex` + `draining` gate (`503` + `X-Aether-State: draining`); only runnable work blocks idle shutdown | §3.3 |
| 4 | `MoveFileEx` fallback re-opens path-based TOCTOU; sidecar overwrite unguarded | No fallback: v1 requires a verified local NTFS archive and publishes only via `os.Root.Link` + `os.Root.Remove`. Sidecar `root.Rename` requires a DB placement and a matching prior digest | §4.1 |
| 5 | API contract gaps (duplicate seal route, no repair, no payload schema, no admin channel, scope creep) | Single `POST /v1/jobs/{id}/actions` (`seal` with contiguous chunks + `finalSeq`; `repair` after seal; `pause`/`resume`/`cancel`/`retry_missing`). `WorkFacts` schemas, 25-work / 256 KB caps. Admin channel via `admin.token` + `/v1/admin/*` with in-memory token hashes. Dropped `/v1/collection/lease` (one unsealed collection per site, `409` + `jobId`, 10 min stale) and `/v1/cooldowns` (daemon in-memory CDN cooldowns; userscript `GM_setValue` for `www.*`). `--autostart` deferred to T6 | §3.2, §2 |
| 6 | Layout had a root `package main` and no stated dependency direction | `cmd/aetherd` + `cmd/aetherdw` → `console` → `bootstrap` → `routes` → `handlers/*`, `middleware`, `jobs`, `database/migrations` → `internal/*`, `models`. Handlers are `func(r *httpx.Request) *httpx.Response` reading `r.Deps`. `debug.SetCrashOutput` in `aetherdw` | §3.4 |
| 7 | Track B did not say which parts of `05` it replaces | §8 below | §8 |
| 8 | Reboot wording unclear | Accepted jobs survive reboot because they live in SQLite; in-flight outputs are reconciled by crash recovery and resume on the next wake | §3.3, §4.1 |

---

## 8. Track B Supersedes These Parts of `05`

[05-final-design-and-direction.md](05-final-design-and-direction.md) stays the source for the shared frontend (ShadowRoot UI, floating button, key firewall, routing, the 22-bug audit). Where the two conflict, Track B wins:

| Area in `05` | Track B replacement |
| --- | --- |
| Userscript headers: `@grant GM_download`, `@connect i.pximg.net` / `static.zerochan.net` | `@connect 127.0.0.1` only (plus same-origin site requests). **No `GM_download`, no CDN `@connect`** |
| D3 Blob-first Pixiv transport, Browser API download mode, extension whitelist, `conflictAction` tie-breaks | Daemon allowlisted CDN pulls with fixed `Referer`, magic-byte sniffing, `os.Root` two-phase publish |
| Settings "Setup / Test" card for TM Browser-API mode | **Pairing / Wake card**: paste site token, show daemon state (asleep / starting / ready / draining / re-pair / update), Wake button |
| D7 256-shard GM history, per-job GM recovery manifest | SQLite placements + jobs/chunk receipts in the daemon; `GET /v1/jobs?since=` for HUD state |
| `core/naming/paths.ts`, TS template renderer, TS TOML/JSON sidecar writers | Daemon `internal/render` (whole-path Windows validation), per-site `{token}` templates stored via `/v1/settings/templates`, `internal/sidecar` (`go-toml/v2` with root keys before tables) |
| D8 / T5 WebCodecs + `mediabunny` ugoira conversion | Offline external `ffmpeg` in the daemon (T5), after ZIP + `_ugoira_frames.json` are saved |
| Bounded `DownloadQueue` settled by `GM_download` `onload` | Daemon scheduler: Pixiv 1 concurrent; Zerochan 2 concurrent, ≥ 500 ms between starts; CDN 429 `Retry-After` or jittered 5/10/20 s, max 3 retries |
