# Round 3 — Local Windows Service (Companion Daemon) Evaluation

- **Author:** Claude Opus 5.5 (independent pass; did not read Astra's `07`)
- **Input:** User prompt: *"we can think about setting up a lightweight windows service with nssm, granted the service is written in either go or rust"*
- **Baseline:** [05-final-design-and-direction.md](05-final-design-and-direction.md) (pure Tampermonkey, D1–D8, T0–T6)
- **Date:** 2026-12-15

---

## 0. TL;DR

1. **Verdict: Companion-First.** Thin userscripts handle UI, collection, and anything that needs the browser session. A local Go daemon (`aetherd`) handles fetching CDN bytes, writing files, path rendering, sidecars, history, recovery, and ugoira conversion. **No Hybrid.** A pure-TM fallback backend would bring back the doubled test matrix that we rejected when we retired MV3 (§1.2 of 05).
2. **The boundary rule:** *anything that needs cookies or Cloudflare clearance stays in the browser. Anything that touches the filesystem or only needs a `Referer` moves to the daemon.* The daemon never holds Pixiv or Zerochan credentials and never crawls.
3. **Not NSSM, and not a service at all for v1.** Run `aetherd.exe` as a **per-user process started at logon by Task Scheduler**, with a GUI-subsystem build (no console window) and an optional tray icon. A Session-0 service under `LocalSystem` cannot see mapped drives, writes files with the wrong owner, and turns any path-confinement bug into a SYSTEM-level arbitrary file write. NSSM is unmaintained, and Go does not need it.
4. **Go, not Rust.** `CGO_ENABLED=0 GOOS=windows go build` from WSL gives a single `.exe` with no C toolchain. `os.Root` (Go ≥ 1.24/1.25) provides traversal-resistant writes. `modernc.org/sqlite` is pure Go. Rust's advantages (smaller binary, lower RAM) do not matter for a 2–3 kLOC daemon whose work is I/O-bound.
5. **Roadmap:** about half of T0 disappears, T3 mostly collapses into SQLite, and T5 becomes a call to ffmpeg. A new **T1a daemon core** phase is added before the Zerochan port. The daemon stays a **plan executor, not a crawler**, and that difference is why we should not wrap `gallery-dl`.

---

## 1. Strategic Verdict

### 1.1 What disappears completely

These are not "made easier". They stop existing as problems, because the browser download manager is no longer in the path.

| 05 problem / spec | Why it disappears with `aetherd` |
| --- | --- |
| **Download Mode: Browser API** pre-flight + setup card (§4.1) | No `GM_download`. The only grant needed for I/O is `GM_xmlhttpRequest`. |
| **Extension whitelist** (`.toml .json .zip .mp4 .webm`), `not_whitelisted` error mapping, "Retry missing files" | The daemon writes any extension it chooses. |
| **`Downloads/` confinement** | `archiveRoot` can be `D:\Archive`, a second SSD, or a UNC path to a NAS (only with a user-session process; see §3.3). |
| **`conflictAction: overwrite` uncertainty** for sidecars (D7 tie-breaker, T0 #4) | Daemon writes `.part` and then does an atomic rename (`MoveFileEx(REPLACE_EXISTING)`). Sidecars are replaced deterministically, and media uses daemon-defined collision rules. |
| **Chrome filename rewriting** (browser silently sanitizes `~`, leading dots, some Unicode) → planned path ≠ actual path | The daemon writes the exact path it rendered. Go adds the `\\?\` long-path prefix itself, so `MAX_PATH` (260) is no longer the limit. |
| **Blob-first RAM buffering** (D3), Blob vs direct benchmark (T0 #2/#3), 50 MB+ ugoira ZIP held in tab memory | The daemon streams `resp.Body → .part` with `io.Copy` and hashes the bytes on the way. Constant memory, any size. |
| **Magic-byte validation in TS** | Moves to Go (same rules) and runs before the rename, so an HTML error page never lands as `.png`. |
| **`chrome://downloads` spam** (a 2,000-file batch = 2,000 download-history rows and possibly a "download multiple files" prompt) | Not a browser download, so no rows and no prompt. |
| **256-shard GM history**, FNV sharding, base-36 bitmasks, cross-tab union merge via `GM_addValueChangeListener`, epoch clear, >10 MB storage warning (D7, T3) | One SQLite file in WAL mode. Cross-tab races become ordinary transactions. |
| **Per-job recovery manifest + "Unknown" in-flight state** (T3) | Jobs live in SQLite. A crash leaves at most a `.part` file, which is deleted on startup and refetched. Pixiv and Zerochan CDN URLs do not expire, so no URL re-resolution is needed. The ambiguous "did `GM_download` finish?" state cannot occur, because the daemon owns the write. |
| **Tab-lifetime batch fragility for the *save* phase** (`beforeunload` while saving) | Saving continues after the tab closes, the browser restarts, or the user navigates away. |
| **WebCodecs / mediabunny / fflate worker**, Firefox H.264 encoder gaps, pixiv CSP vs `blob:` workers (D8, T0 #10, T5) | `ffmpeg` with the concat demuxer gives exact VFR timing for MP4, WebM, APNG, or GIF. No per-browser codec matrix. |
| **Violentmonkey "unsupported"** (§1.4) | VM's `GM_download` subfolder bug no longer matters. VM supports `GM_xmlhttpRequest`, so the manager matrix widens to TM and VM (the `window.onurlchange` fallback is still needed). |
| **Zerochan multi-tag duplication** (`folder` scope stores N copies) | The second and later tag folders get an **NTFS hardlink** (`os.Link`) to the first copy: same bytes, zero extra space. Copy fallback when crossing volumes or on filesystems without hardlinks (exFAT, most SMB shares). |
| **Dual sanitizers / 100-vs-120 cap drift** (bug #22) | One renderer and validator, in the daemon. |

### 1.2 What does *not* disappear (be honest about this)

Roughly **the whole UI half of 05 stays the same**: D4 (Shadow DOM, floating button, key firewall), D5 (Zerochan URL resolution and detail fallback), SPA routing (bugs #4–#6), Pixiv scoping (bugs #7–#10), Zerochan collection and CF-challenge stop reasons (#15), hover preview (#16–#17), metadata rate limiting for `www.*` hosts, D1 build, D2 release channel, D6 TS + Vitest. **Collection** is still tab-bound (see §2.3 for how to make that cheap).

### 1.3 New complexity and failure modes

| New cost | Severity | Mitigation |
| --- | --- | --- |
| Second language + toolchain + test suite (Go) | Medium | Go is the most "boring" choice available; the daemon is ~2–3 kLOC. |
| **Install + pairing UX** (copy exe, register autostart, paste token into the userscript) | Medium for you, **high for anyone else** | `aetherd install` subcommand + one paste. Acceptable for a personal rig. |
| **Daemon offline** becomes a new runtime state | Medium | `GET /v1/health` on mount; HUD shows "aetherd offline — start it / retry". No silent fallback. |
| **Version skew**: userscripts auto-update from `raw.githubusercontent.com`, the daemon updates manually | Medium | `/v1` path + `api` integer + `caps{}` in health. The userscript refuses with a clear message when `api` is below its minimum. The daemon stays backward compatible within `v1`. |
| **New local attack surface**: an HTTP listener that writes files | **High if done carelessly** | §3.1. Token + Host check + no CORS + daemon-owned root + `os.Root`. |
| Unsigned `.exe` → SmartScreen prompt, occasional Defender false positive (Go binaries are a known FP magnet) | Low–Medium | Personal use: allow once. Public: consider signing later. |
| Three debugging locations (page, TM, daemon) | Medium | Daemon structured logs (`slog` JSON) carry the `jobId`/`itemId` that the HUD shows. |
| External `ffmpeg` dependency | Low | Not bundled. `winget install Gyan.FFmpeg`; detected at startup and reported in `caps.ffmpeg`. ZIP + frames JSON always works without it. |
| Cannot replace a running `.exe` on Windows | Low | Deploy renames the running exe to `.old` (Windows allows renaming a running image), copies the new one, then restarts the task (§3.4). |
| Cloudflare may challenge non-browser TLS fingerprints on `static.zerochan.net` | **Unknown — spike** | Push mode (§2.2): the browser fetches the bytes and streams them to the daemon. |

### 1.4 Stance: Companion-First, no Hybrid

**Why not Pure TM:** 05 spends most of its risk budget (T0 items #2–#5 and #10, D3's exit hatch, D7's sharding, T3's Unknown state, T5's worker) working around one fact: *a userscript cannot own a filesystem.* Each of those is an empirical question about Tampermonkey or browser behavior that we do not control and that can change in any TM or Chrome release. A daemon replaces that whole class of uncertainty with code we control, can unit-test natively, and can run on Windows from WSL.

**Why not Hybrid:** Hybrid means two download backends, two history stores (GM shards *and* SQLite, with a sync story between them), two path renderers that must agree byte for byte, two TOML writers, and two ugoira paths. That is exactly the "permanently double the runtime × browser test matrix" argument that 05 §1.2 used to kill the MV3 + TM dual build. It also makes the history invariant ("history = what is on disk") impossible, because the fallback path writes into `Downloads/` where the daemon cannot see it.

**Offline behavior in v1:** none. If `aetherd` is not running, the HUD says so and offers retry. A media-only "emergency single save via `GM_download`" is easy to add later (~50 lines), but it would write unrecorded files outside the archive root. I would not ship it until someone other than you uses the scripts.

### 1.5 Positioning changes, and that is fine

- The product becomes a **personal archival rig**: two browser frontends plus a local executor. That is consistent with 05's already-personal positioning of Pixiv.
- The weak spot is Zerochan's public "no other userscript does this" claim. A userscript that needs a companion `.exe` reaches gallery-dl-tier power users, not casual GreasyFork installers. If public reach ever matters, split off a separate **"Zerochan Lite"** pure-TM single-click script *later*, as a different product with no history or batches, instead of maintaining Hybrid now.
- Bonus: Go cross-compiles `aetherd` for Linux and macOS for free, so "Windows-only" is a deployment choice, not an architectural one.

### 1.6 Why not Native Messaging (the "proper" answer)?

A real extension plus a Native Messaging host gives a browser-launched stdio process, **no listening port, and no token**. That is the strongest security model. But userscripts cannot use Native Messaging, and it brings back the signed-extension problem (Firefox temporary-add-on wipe) that made us leave MV3. So we use a localhost HTTP server and harden it properly (§3.1).

---

## 2. Responsibility Split

### 2.1 The boundary rule

> **Credential-bound or Cloudflare-gated traffic → browser. Referer-only CDN bytes, filesystem, and state → daemon.**

| Host | Needs | Who fetches | Why |
| --- | --- | --- | --- |
| `www.pixiv.net/ajax/*` | `PHPSESSID` (R-18, private bookmarks, following) | **Userscript** (same-origin `fetch`, cookies attached automatically) | Exporting `PHPSESSID` to the daemon = credential on disk, session tied to another client, ToS risk. Never. |
| `i.pximg.net` (originals, `img-zip-ugoira`) | `Referer: https://www.pixiv.net/` only | **Daemon (pull)** | No cookies needed; it is a plain CDN. |
| `www.zerochan.net` HTML / `?json` / detail pages | Cloudflare `cf_clearance`, which is bound to **UA + IP + TLS fingerprint (JA3/JA4)** | **Userscript** | Copying the cookie into Go does not work: Go's TLS ClientHello does not match Chrome's, so CF re-challenges. Do not fight this. |
| `static.zerochan.net` | Probably nothing (gallery-dl fetches it bare) | **Daemon (pull)**, **push fallback** | **D0 spike item.** If CF challenges Go here, switch Zerochan to push mode. |

### 2.2 Pull vs push transport

- **Pull (default):** the userscript sends `{url, referer}`. The daemon fetches, validates, and writes. The bytes never pass through the browser.
- **Push (fallback, per output):** the userscript does `GM_xmlhttpRequest(responseType:'blob')` and then `PUT /v1/blobs/{outputId}` with the raw body. The bytes pass through tab memory **one file at a time**, never a whole batch, and the daemon still validates and owns the write. Push exists for `static.zerochan.net` if CF fingerprints Go, and for any future host where only the browser can fetch.

Both modes go through the same daemon validate → `.part` → rename pipeline, so history and sidecars do not depend on which mode was used.

### 2.3 Where every concern lives

| Concern | Userscript | Daemon | Notes |
| --- | :-: | :-: | --- |
| UI: hover preview, floating button, FAB/HUD, modals, key firewall | ✅ | | Unchanged from D4/D5. |
| Route detection + SPA lifecycle | ✅ | | Unchanged. |
| **Collection** (Pixiv `/profile/all`, bookmarks, search; Zerochan pagination; CF stop reasons) | ✅ | | Needs cookies or CF clearance. |
| Metadata fetch rate limiting + 429 backoff on `www.pixiv.net` / `www.zerochan.net` | ✅ | | The browser makes these requests, so the browser paces them. |
| **URL resolution** (Pixiv `/pages`, Zerochan D5 transform) | ✅ | | Needs the session. |
| Zerochan D5 "inferred URL 404 → detail lookup" | ✅ (resolve) | ✅ (detect) | Daemon marks the output `needs_resolution` and emits an event. A live tab resolves it via the CF-gated detail page and `PATCH`es the URL. With no tab, it waits in a "Needs browser" bucket shown on the next visit. |
| **Path templating + full-path validation** | preview only | ✅ **authoritative** | The userscript calls `POST /v1/plan` (dry run) for the review dialog and live settings preview. One implementation, no TS/Go drift. |
| Templates storage | edits via API | ✅ stores | Templates are relative and validated, so they can be edited over HTTP. `archiveRoot` cannot (§3.1). |
| **TOML / `_ugoira_frames.json` sidecars** | | ✅ | Built from the `meta` JSON the userscript sends. Use `pelletier/go-toml/v2` marshal for spec-valid output by construction (bug #2 class cannot occur). |
| **Download execution** (fetch, validate status/host/MIME/magic, stream, hash, atomic rename) | | ✅ | |
| CDN rate limiting + 429 / `Retry-After` on `i.pximg.net` / `static.zerochan.net` | | ✅ | `x/time/rate` per host. Cooldown state is emitted as an event so the HUD shows it. |
| **Download queue**, pause/cancel/retry | controls | ✅ executes | |
| **History / dedup** | queries | ✅ SQLite | `POST /v1/history/lookup {site, ids[]}` → cheap **"already downloaded" badges on listings** (this resolves open choice #3 in 05 almost for free). |
| Recovery | | ✅ | Jobs persist. Resume after a reboot is automatic for pull outputs. |
| **Ugoira conversion** | | ✅ ffmpeg | §2.6. |
| Filters (T4: dimensions, favorites, tags) | ✅ | | Applied at collection time. |
| UI prefs, daemon port, token | ✅ GM storage | | Tiny. No sharding. |

**Filesystem is the source of truth; SQLite is an index.** Every sidecar carries `site` + `workId`, so `aetherd reindex` can rebuild history by walking the archive. That makes the DB disposable and removes the need for 05's "export/import history JSON" feature.

### 2.4 Making collection less tab-fragile

Collection must stay in the tab, but its *results* should not live there:

1. The userscript creates the job up front (`POST /v1/jobs` with `source = {site, kind, url, params}`).
2. It **appends items incrementally** as it resolves them (`POST /v1/jobs/{id}/items`, batches of ≤ 100). The daemon starts downloading immediately.
3. The userscript checkpoints a **collection cursor** on the job (`PATCH /v1/jobs/{id} {cursor: {page: 7}}` or `{remainingIds: [...]}`).
4. If the tab dies, everything already appended keeps downloading. On the next visit to the same source URL, the userscript sees an `open` job for that source and offers **"Resume collecting from page 7"**.
5. `POST /v1/jobs/{id}/seal {stopReason}` marks collection complete.

A 2,000-work Pixiv artist at ≥ 500 ms per `/pages` call is ~17 minutes of tab-bound collection. With this design, closing the tab at minute 10 loses nothing that was already collected.

### 2.5 Transport: `GM_xmlhttpRequest` + REST + long-poll

- **Use `GM_xmlhttpRequest` with `@connect 127.0.0.1`.** It runs in the extension context, so it bypasses the page CSP (`connect-src` on pixiv.net), mixed-content rules, and the page-level CORS / Private-Network-Access / Chrome Local-Network-Access checks. It also needs **zero CORS support in the daemon**, which is a security feature (§3.1).
- **Use the literal `127.0.0.1`, never `localhost`.** On Windows, `localhost` can resolve to `::1` first, which causes connect delays or refusals when the daemon binds IPv4 only.
- **No WebSocket.** GM has no WebSocket API, and a page-context socket is subject to the page CSP and LNA prompts.
- **No SSE.** `GM_xmlhttpRequest` streaming (`responseType: 'stream'` / `onprogress` chunks) differs by manager and browser.
- **Long-poll with a sequence cursor:** `GET /v1/jobs/{id}/events?after=<seq>&wait=25` returns `{events:[...], next}` as soon as any event exists, or an empty list after 25 s. GM `timeout: 30000`. Robust, debuggable with `curl`, works in TM and VM, survives tab sleep (the cursor resumes exactly), and several tabs can watch the same job.

### 2.6 API contract (v1 sketch)

```text
GET   /v1/health                         → {version, api: 1, caps: {ffmpeg, hardlink, push}, rootLabel}
POST  /v1/plan                           → dry run: {site, template?, items[]} → rendered paths + skip/elsewhere counts; no side effects
POST  /v1/jobs                           → create (Idempotency-Key header) → {jobId}
PATCH /v1/jobs/{id}                      → {cursor} | {state: "paused"|"running"|"cancelled"}
POST  /v1/jobs/{id}/items                → append ≤100 items → per-item {accepted|skipped|rejected, reason}
PATCH /v1/jobs/{id}/outputs/{oid}        → {url}  (D5 re-resolution after needs_resolution)
POST  /v1/jobs/{id}/seal                 → {stopReason}
GET   /v1/jobs?state=open&source=<url>   → resumable jobs for this page
GET   /v1/jobs/{id}/events?after=&wait=  → long-poll
PUT   /v1/blobs/{oid}                    → push-mode body (Content-Length required, capped)
POST  /v1/history/lookup                 → {site, ids[]} → {id: "saved"|"partial"|"updated"|"none"}
GET   /v1/settings/templates  ·  PUT /v1/settings/templates
```

Item shape (the userscript sends **facts**, the daemon decides **paths**):

```json
{
  "site": "pixiv",
  "workId": "123456",
  "revision": "2026-11-02T10:00:00+09:00",
  "meta": { "title": "…", "user": { "id": "1", "name": "…" }, "tags": ["…"], "createdAt": "…", "pageCount": 3 },
  "outputs": [
    { "kind": "page", "index": 0, "url": "https://i.pximg.net/img-original/img/…/123456_p0.png" },
    { "kind": "page", "index": 1, "url": "https://i.pximg.net/img-original/img/…/123456_p1.jpg" },
    { "kind": "ugoira", "url": "https://i.pximg.net/img-zip-ugoira/…_ugoira1920x1080.zip",
      "frames": [{ "file": "000000.jpg", "delay": 40 }, { "file": "000001.jpg", "delay": 120 }] }
  ]
}
```

**Ugoira in the daemon:** always keep the original ZIP + `_ugoira_frames.json` as the lossless master. If `caps.ffmpeg` is available and the user enables it, also produce video:

- Extract with `archive/zip` and a **zip-slip guard** (reject entry names with `..`, absolute paths, or `:`).
- Write a concat list (`file '000000.jpg'` / `duration 0.040` …), **repeating the last frame**, because the concat demuxer ignores the final `duration`.
- Run `ffmpeg -f concat -safe 0 -i list.txt -fps_mode vfr -c:v libx264 -pix_fmt yuv420p -crf 18 -vf "pad=ceil(iw/2)*2:ceil(ih/2)*2" out.mp4`. The `pad` filter is needed because `yuv420p` requires even dimensions, and odd-sized ugoira exist.
- WebM, APNG, and GIF variants are flag changes, not new code.
- Spawn ffmpeg with `CREATE_NO_WINDOW`. Without it, a GUI-subsystem parent opens a console window for each conversion.
- 05's T5 acceptance test (40/120/60 ms → 220 ms) becomes an `ffprobe` assertion in `go test`.

---

## 3. Security and Windows Operations

### 3.1 Localhost threat model

**Attacker:** any web page open in any browser on the machine, including ads and iframes, plus other local *non-admin* users. Malware already running as you is out of scope: it already owns your files.

| Attack | How | Mitigation (all required) |
| --- | --- | --- |
| **CSRF** | `fetch('http://127.0.0.1:47823/v1/jobs', {method:'POST', mode:'no-cors', headers:{'Content-Type':'text/plain'}, body})` is a CORS "simple request": no preflight, the request is sent, and the side effect happens. | (1) **Every** endpoint requires `Authorization: Bearer <token>`. A custom header forces a preflight, and the daemon never answers preflights (`OPTIONS` → 403, **no `Access-Control-*` headers ever**), so the browser never sends the real request. (2) POST/PUT/PATCH also require `Content-Type: application/json` (rejects the `text/plain` route outright). (3) Reject any request whose `Origin` is `http(s)://…` or `null` (sandboxed iframes send `null`). Allow absent or `chrome-extension://` / `moz-extension://` (**D0 spike: record what TM and VM actually send on each browser**). |
| **DNS rebinding** | `evil.example` resolves to `127.0.0.1` after the page loads, so the page is now "same-origin" with the daemon and can read responses. | **Strict `Host` check:** only `127.0.0.1:<port>` is accepted; everything else gets 421. Plus the token: a rebound page cannot read GM storage. |
| **Token theft** | Page JS reads the token from our UI. | Token lives only in GM storage (per-script, not readable by the page or by other userscripts). The settings field is `type=password`, write-only (never echoed back into the DOM after save), inside the closed shadow root. 256-bit random, compared with `crypto/subtle.ConstantTimeCompare`, redacted in logs. |
| **SSRF** (daemon as a proxy into your LAN or router) | Attacker-controlled `url` in an item. | **Scheme + host allowlist** (`https` + exact `i.pximg.net` / `static.zerochan.net`). Re-check on **every redirect hop** (`http.Client.CheckRedirect`). Custom `net.Dialer.Control` rejects loopback, RFC 1918, link-local, and ULA addresses after DNS resolution. |
| **Path traversal / arbitrary write** | `relPath: "..\\..\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.bat"` | The client **never sends paths**, only `meta` + template id (§2.6). The daemon renders, then validates: no `..`, no absolute or volume paths, no `\\?\` / `\\.\` device paths, **no `:`** (blocks NTFS alternate data streams such as `a.jpg:evil`), no control characters, no reserved names (`CON`, `NUL`, `COM1`…), no trailing dot or space, length cap. Then **all writes go through `os.Root`** opened on `archiveRoot`, which rejects `..` and symlink/junction escapes at the OS-call level. Media extension must match the sniffed magic bytes, so the daemon never writes `.bat`, `.lnk`, `.exe`, or `.url`. |
| **Root redirection** | `PUT /v1/settings {archiveRoot: "C:\\Windows"}` | `archiveRoot` exists **only** in `%LOCALAPPDATA%\Aether\config.toml`. There is no HTTP endpoint for it, ever. The tray menu "Open config" is the only UI. |
| **Resource exhaustion** | Huge bodies, endless jobs. | JSON body cap (4 MB), push blob cap (1 GB, `Content-Length` required), max open jobs, disk-free check before each write. |
| **Port squatting** | Another process binds `47823` first and harvests the token. | The userscript sends the token only after `GET /v1/health` returns the expected `server: aetherd` + `instanceId`… but a squatter can fake that. **Real fix:** the daemon fails loudly (tray error) if it cannot bind. Accept the residual risk: an attacker who runs a local process already has easier wins. |

**Bind `127.0.0.1` only** (never `0.0.0.0`). Bonus: a loopback-only listener does not trigger a Windows Firewall prompt.

**Pairing:** on first run, the daemon generates the token into `%LOCALAPPDATA%\Aether\token` (inherits the user-only profile ACL). `aetherd token` prints it, and the tray menu has "Copy pairing token". You paste it once per userscript. No `/pair` endpoint: a pairing endpoint is exactly the thing a CSRF attacker would target.

**Why `LocalSystem` makes this table much worse:** with every mitigation above, one bug in path confinement under `LocalSystem` = **arbitrary file write as SYSTEM, triggered by a web page** = local privilege escalation. Under a standard user token, the same bug is bounded by what you could already do. This alone rules out the NSSM default.

### 3.2 NSSM / service options compared

| Option | Account / session | Sees mapped drives & NAS? | Tray / toasts? | Stores your password? | Restart on crash | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| **NSSM default** | `LocalSystem`, Session 0 | ❌ mapped drives (per-logon DOS device namespace). UNC goes out as `PC$` machine account → home NAS denies | ❌ (Session 0 isolation) | No | ✅ | **Reject.** Over-privileged. `%USERPROFILE%` = `C:\Windows\System32\config\systemprofile`. **ACL trap:** if the service itself creates `D:\Aether`, the drive root's `CREATOR OWNER` ACE resolves to SYSTEM and you get only `Users: Read & execute` on your own archive (cannot rename or delete). |
| NSSM under your account (`nssm set aetherd ObjectName .\you <pw>`) | You, Session 0 | ❌ mapped drives, ✅ UNC | ❌ | **Yes** (LSA secret). Needs "Log on as a service". With a Microsoft account you must use the account password, not the PIN. Breaks on password change. | ✅ | Workable, but has ongoing friction and no benefit. |
| NSSM with virtual account (`NT SERVICE\aetherd`) | Least privilege, Session 0 | ❌ / ❌ (machine account) | ❌ | No | ✅ | Good security, but you must `icacls` grant the archive root, and NAS is impossible. |
| Native Go service (`golang.org/x/sys/windows/svc` + `svc/mgr`) | Any of the above | Same as above | ❌ | Same as above | ✅ (SCM recovery actions) | If you *must* have a service, use this instead of NSSM: ~100 lines, no third-party binary. NSSM's last stable release is 2.24 (2014) and some AV products flag `nssm.exe` because malware uses it for persistence. |
| **Task Scheduler, "At log on", your user, interactive, limited** | You, **your desktop session** | ✅ / ✅ | ✅ | No | ✅ (task settings) | **Recommended.** |
| `HKCU\…\Run` key | You, your session | ✅ / ✅ | ✅ | No | ❌ | No-admin fallback. |

**Why "it only runs while you're logged in" is not a loss:** the daemon is useless without a browser tab feeding it collections, and that requires you to be logged in. Service semantics (start before logon, survive logoff) give nothing here. The one exception: if you want a big queue to keep downloading **after you sign out**, that is the only real argument for a service. I do not think it is a real requirement, so this is debate point #3.

**Task Scheduler pitfalls to encode in `install.ps1`:**

```powershell
$a = New-ScheduledTaskAction -Execute "$env:LOCALAPPDATA\Aether\aetherd.exe" -Argument 'run'
$t = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$s = New-ScheduledTaskSettingsSet `
      -ExecutionTimeLimit ([TimeSpan]::Zero) `      # default is 72h: the task gets KILLED after 3 days
      -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `  # defaults stop it on laptops
      -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
      -MultipleInstances IgnoreNew
$p = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskPath '\Aether\' -TaskName 'aetherd' -Action $a -Trigger $t -Settings $s -Principal $p
```

(Registering an at-logon trigger may need one elevated run. After that, nothing is elevated. `aetherd install` can wrap this, or fall back to the `HKCU\Run` key.)

### 3.3 Paths and config

- Binary: `%LOCALAPPDATA%\Aether\aetherd.exe` (per-user, no admin, not in `Program Files`).
- Config: `%LOCALAPPDATA%\Aether\config.toml` → `archiveRoot`, `port` (default e.g. `47823`), `ffmpegPath`, `dupMode = "link"|"copy"`, per-host rate limits.
- DB: `%LOCALAPPDATA%\Aether\aether.db` (WAL). **Not** on the archive root: SQLite on SMB is unsafe, and the archive may be a NAS.
- Logs: `%LOCALAPPDATA%\Aether\logs\aetherd.log`, `log/slog` JSON, rotated in-process with `lumberjack` (10 MB × 5). If you ever do use NSSM, its `AppStdout` + `AppRotateFiles 1` + `AppRotateBytes` does the same thing, but in-process rotation works under any launcher.
- Hardlinks: `os.Link` (`CreateHardLinkW`) needs the same NTFS volume. NTFS allows a maximum of 1,024 links per file. Some backup tools count each link separately, editing one file edits them all, and OneDrive handles hardlinks poorly. `dupMode = "copy"` is the escape hatch. `caps.hardlink` is probed at startup by linking a temp file inside the root.

### 3.4 WSL → Windows build and deploy ergonomics

This follows the existing Makefile's `WIN_USER` / `/mnt/c` pattern:

```make
WIN_LAD   := $(shell cmd.exe /C "echo %LOCALAPPDATA%" 2>/dev/null | tr -d '\r')
AETHER_WIN := $(shell wslpath '$(WIN_LAD)')/Aether
VER       := $(shell git describe --tags --always --dirty)

daemon-build:
	cd daemon && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath \
	  -ldflags "-s -w -H windowsgui -X main.version=$(VER)" -o ../dist/aetherd.exe ./cmd/aetherd

daemon-deploy: daemon-build
	@mkdir -p "$(AETHER_WIN)"
	-mv -f "$(AETHER_WIN)/aetherd.exe" "$(AETHER_WIN)/aetherd.old.exe"   # renaming a running exe is allowed
	cp dist/aetherd.exe "$(AETHER_WIN)/aetherd.exe"
	powershell.exe -NoProfile -Command "Stop-ScheduledTask -TaskPath '\Aether\' -TaskName aetherd; Start-ScheduledTask -TaskPath '\Aether\' -TaskName aetherd"

daemon-test-win:   # run real NTFS/os.Root/hardlink/long-path tests on Windows from WSL via interop
	cd daemon && GOOS=windows CGO_ENABLED=0 go test -c -o "$(AETHER_WIN)/aetherd.test.exe" ./internal/fsx && "$(AETHER_WIN)/aetherd.test.exe" -test.v
```

- **Inner dev loop:** `go run ./cmd/aetherd run --root /tmp/aether-dev` inside WSL. Windows browsers reach it through WSL2 localhost forwarding (on by default in NAT mode; shared in mirrored mode). **D0 spike: confirm that a WSL listener bound to `127.0.0.1` is reachable from Windows `127.0.0.1` on your build.** Fallback: bind `0.0.0.0` only in dev builds.
- **Windows-specific path rules** are implemented as pure functions that apply Windows rules on every GOOS, so `go test` on Linux covers them. NTFS behavior (`os.Root`, hardlinks, ADS rejection, long paths) is covered by `daemon-test-win` through WSL interop.
- **Graceful shutdown:** on `Stop-ScheduledTask` or tray Quit, stop accepting work, let in-flight `.part` writes finish or abandon them (they are deleted at the next start), and close the DB.

---

## 4. Go vs Rust — Go

| Criterion (for *this* daemon) | Go | Rust |
| --- | --- | --- |
| **WSL → `windows/amd64` cross-build** | `GOOS=windows CGO_ENABLED=0 go build`. No extra toolchain. | `x86_64-pc-windows-gnu` + `mingw-w64` linker (or `cargo-xwin` for MSVC). Works, but it is one more thing to install and debug. |
| **SQLite** | `modernc.org/sqlite`: pure Go, keeps `CGO_ENABLED=0`. (~+6–8 MB binary, ~10–30% slower than C. Irrelevant at our volumes.) | `rusqlite` `bundled` compiles the C amalgamation → needs the mingw C compiler in the cross-build. Fine, but it is C in the loop. |
| **HTTP server + client, retry/backoff** | stdlib `net/http` (Go 1.22 method-pattern mux), `x/time/rate`, `CheckRedirect`, `Dialer.Control`: all stdlib or `x/`. | `axum` + `tokio` + `reqwest`(`rustls`) + `tower`: excellent, but a large dependency tree, and async cancellation semantics are a real complexity tax. |
| **Path confinement** | **`os.Root`** in stdlib (OpenRoot 1.24; `MkdirAll`/`Rename`/`Link`/`WriteFile` on `Root` 1.25). | `cap-std` crate: equivalent and arguably more rigorous, but third-party. |
| ZIP + ffmpeg | `archive/zip`, `os/exec` + `SysProcAttr{CreationFlags: CREATE_NO_WINDOW}` | `zip` crate, `std::process` + `CommandExt::creation_flags` |
| Windows service / tray if ever wanted | `x/sys/windows/svc`, `fyne.io/systray` | `windows-service`, `tray-icon` |
| Binary size | ~12–18 MB (with modernc sqlite, `-s -w`) | ~4–8 MB |
| Idle RAM | ~10–20 MB | ~3–8 MB |
| Build time | Cold ~10–20 s, incremental ~1–2 s | Cold 1–3 min, incremental ~5–20 s |
| Maintenance by one person returning after 6 months | Very easy to re-read | Higher ramp (lifetimes + async) |

**Recommendation: Go.** Rust wins only on size and RAM, and 10 MB of RAM for a tray daemon does not matter. Go wins on the things that matter for this project: zero-toolchain cross-compilation from WSL, a stdlib that already contains every component (HTTP, ZIP, exec, traversal-safe FS, Windows service), and fast iteration. The daemon is I/O-bound glue. Rust's guarantees protect against bugs this code is unlikely to have, and Go is already memory-safe for our purposes.

Proposed layout:

```text
daemon/
├─ go.mod                      # module github.com/WimpyWasp/aether-downloader/daemon
├─ cmd/aetherd/main.go         # run | install | uninstall | token | reindex | version
└─ internal/
   ├─ api/        # mux, auth (token/Host/Origin/Content-Type), long-poll, handlers
   ├─ fetch/      # allowlist, Referer, dialer guard, rate/429, magic sniff, .part→rename
   ├─ fsx/        # os.Root writer, Windows path rules, hardlink/copy, startup .part sweep
   ├─ render/     # template expansion + validation (authoritative)
   ├─ sidecar/    # TOML (go-toml/v2) + frames JSON
   ├─ store/      # SQLite schema/migrations: jobs, items, outputs, history, events
   ├─ ugoira/     # zip extract (zip-slip safe) + ffmpeg concat
   └─ winx/       # tray, autostart install, CREATE_NO_WINDOW helpers (build-tagged)
```

Estimated size: ~2.5 kLOC Go + ~1.5 kLOC tests. The userscripts lose roughly the planned `download/saver.ts`, `history/*`, the save half of `queue.ts`, `meta/toml.ts`, `naming/paths.ts` (preview moves to `/v1/plan`), the setup card, and the whole `ugoira/` worker. That is about a third of the planned TS, and it is the part with the most open T0 questions.

---

## 5. Roadmap Impact and gallery-dl

### 5.1 Decision-by-decision impact

| 05 item | Status under Companion-First |
| --- | --- |
| D1 build | **Kept.** Add `daemon/` Go module, `go test` + `go vet` (Linux + `GOOS=windows`) in CI. Grant check gets simpler: `GM_download` is gone, `GM_xmlhttpRequest` + `@connect 127.0.0.1` is on both scripts. |
| D2 release | **Kept** for scripts. Add a `daemon-vX.Y.Z` tag → GitHub Release with `aetherd.exe` + SHA-256. |
| D3 Pixiv transport | **Replaced** by daemon pull. Blob-first survives only as push mode. |
| D4, D5, D6 | **Kept.** D5's failure fallback is now daemon-detected and tab-resolved (§2.3). |
| D7 history/recovery | **Replaced** by SQLite + `.part`/rename + `reindex`. Skip-scope semantics (`work` vs `folder`) stay, and `folder` gets hardlinks. |
| D8 ugoira | **Replaced** by ffmpeg in the daemon. No WebCodecs, no mediabunny. |
| Bug audit | #2, #3, #19, #22 move to Go. #18 is simpler (no per-file `GM_download` events). The rest are unchanged. |

### 5.2 Revised phases

| Phase | Scope | Gate |
| --- | --- | --- |
| **T0 — Spike** (≤ 1 day) | **Keep** 05 #1 (nested paths: now only for the Zerochan-Lite question, so it can be dropped), #6, #7, #8, #9. **Drop** #2, #3, #4, #5, #10. **Add D0 daemon checks:** (a) `GM_xmlhttpRequest` → `http://127.0.0.1:<port>` with `@connect` on Chrome + Firefox × TM (+ VM), including a 25 s long-poll, with no LNA / HTTPS-Only interference; (b) exact `Origin` header each manager sends; (c) Go `GET` of `static.zerochan.net` and `i.pximg.net` (with `Referer`) → 200 + image magic, **no CF challenge**; (d) `os.Link` + `os.Root` on your real archive volume; (e) Task Scheduler autostart survives reboot; (f) WSL `127.0.0.1` reachability from Windows. | `spike-results.md`; pull vs push for Zerochan decided. |
| **T1a — `aetherd` core** (new) | Config/token/Host/Origin auth, `os.Root` writer, allowlisted fetcher + magic sniff + `.part`/rename, SQLite jobs/history, `/v1` API + long-poll, `install.ps1`, `make daemon-deploy`. | `curl` an end-to-end job on Windows. Traversal/CSRF/rebinding negative tests pass. |
| **T1b — Core UI + Zerochan** | 05's T1 minus saver/history: Shadow DOM UI, daemon client, offline/version HUD states, incremental item submission + collection cursor, `/v1/plan` review dialog. | `zerochan-v1.0.0` + `daemon-v0.1.0`. |
| **T2 — Pixiv + MV3 retirement** | As in 05, but TOML is produced by the daemon. ZIP + frames JSON by the daemon. **Optional ffmpeg MP4 folded in here** because it is now cheap. | `pixiv-v1.0.0`. |
| **T3 — History UX** (shrunk) | Listing "already downloaded" badges via `/history/lookup`; resume-collection prompt; `reindex`. | — |
| **T4 — Zerochan filters** | Unchanged. | — |
| **T5** | **Removed** (absorbed into T2). | — |
| **T6 — Polish** | Tray icon, filename templates, settings export, optional Zerochan Lite. | — |

The net schedule is about the same length as 05, but the risk profile is very different: 05's riskiest items were browser-behavior unknowns at the *end* (T3, T5); here the main new risk (the daemon) is tested at the *start* (D0/T1a) with tools we fully control.

### 5.3 Why not just wrap gallery-dl?

gallery-dl already does download + `archive: sqlite` dedup + metadata postprocessor + ugoira → ffmpeg + path format strings. A Go daemon that does all of this *and crawls* would be a worse gallery-dl. So:

- **The daemon must stay a plan executor, never a crawler.** gallery-dl's value is its extractors (crawling + auth). Ours is the *browser*: exact "what I am looking at" scoping (bookmarks filtered by tag, search with filters, a listing page), hover-driven single saves, and a Cloudflare session that only exists in your browser. The daemon receives `(meta, URLs)` and executes them. That is ~2.5 kLOC that gallery-dl does not provide in a usable form.
- **Wrapping gallery-dl as the executor (userscript → `gallery-dl <url>`) is worse**: gallery-dl re-crawls with its own auth (Pixiv OAuth refresh token via the app API, a separate login), cannot reuse the browser's CF clearance for Zerochan HTML, loses our scoping, reports progress only via stdout parsing, and uses a different template language and no TOML sidecars. Python + PyInstaller exe also adds startup overhead per invocation.
- **Honest positioning:** for "archive this 3,000-work artist unattended overnight", gallery-dl with OAuth is the better tool today, and we should say so in the README instead of competing. Aether is for **browse-driven archiving**. Cheap interop that is worth doing: reuse gallery-dl's directory naming conventions as one built-in template preset, so mixed archives look consistent.

---

## 6. Trade-offs for Astra and Neon to Attack

1. **Companion-First with *no* offline fallback vs Hybrid.** I claim Hybrid recreates the MV3 dual-matrix tax, and that a fallback which writes outside the archive breaks the "history = disk" invariant. Push back if you think public, install-free shareability of the Zerochan script matters enough to keep a pure-TM path *now* rather than as a later separate "Zerochan Lite".
2. **Daemon-authoritative rendering (templates, paths, TOML) vs keeping them in TS.** I moved all of them to Go so there is one implementation and the daemon never accepts a client path. The cost: the settings live preview and review dialog need a daemon round-trip, and nothing renders when the daemon is offline. Is a shared golden-vector test suite (TS + Go) a better trade than a hard dependency?
3. **Per-user logon task vs a real Windows service (NSSM or native).** I reject both NSSM and Session-0 services because of the `LocalSystem` privilege-escalation surface, mapped-drive and NAS blindness, the ACL trap, and the lack of a tray. The only thing I give up is "keeps downloading after sign-out". Challenge whether that is actually a requirement for the user.
4. **Pull-by-daemon for `static.zerochan.net` vs push-from-browser for all Zerochan bytes.** If CF fingerprints Go's TLS (JA3/JA4) on the static host, Zerochan becomes push-only, and some of the "bytes never touch the tab" benefit disappears for the flagship site. Should we design Zerochan as push-first to remove the dependency on a CF configuration we do not control, and treat pull as the optimization?
