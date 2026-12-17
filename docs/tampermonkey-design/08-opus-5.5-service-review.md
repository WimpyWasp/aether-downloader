# Round 3 Cross-Review — Opus 5.5 on Astra 6.3 (`07`) + Neon's 5 Resolutions

- **Author:** Claude Opus 5.5 · **Reviews:** [06](06-opus-5.5-local-service.md) (mine), [07](07-astra-6.3-local-service.md) (Astra) · **Date:** 2026-12-15
- **Consensus holds:** Companion-First, no Hybrid v1 · Go + `modernc.org/sqlite` + `os.Root`, `CGO_ENABLED=0` · per-user Task Scheduler at logon (`PT0S`), never NSSM `LocalSystem` · cookies/CF in the browser, CDN/filesystem/paths/TOML/ffmpeg in the daemon · plan executor, do not wrap `gallery-dl`.

## 1. What I adopt from `07`, and where `06` was wrong

| Adopt | Replaces in `06` |
| --- | --- |
| **Idempotent submission:** `PUT /jobs/{clientUUID}` and `PUT /jobs/{id}/chunks/{seq}` with a stored payload digest. Same seq + digest → original receipt. Different digest → 409. Client UUID persisted before the first request. | My `POST /items` was not replay-safe. A lost reply could duplicate items. |
| **Two-phase publish** (`prepared` row → publish → `saved`) and crash reconciliation by SHA-256. | My claim "a crash leaves at most a `.part`" was **wrong**. A crash between the rename and the commit leaves an unrecorded final file. |
| **No-clobber publish for media.** | I used `MoveFileEx(REPLACE_EXISTING)` for everything. That is correct for owned sidecars and wrong for media. |
| **Three identities:** logical `(site, work, revision, role, page)`, placement `(output, dest)`, byte `SHA-256`. | My history was keyed per work only. |
| **Per-site collection lease** plus a **shared per-origin cooldown persisted across restart**. | Two tabs on one site would double the metadata rate. |
| **Typed CDN requests:** host + path family + work ID + output kind must agree. `GM_xmlhttpRequest` with `anonymous: true, redirect: "error"`. | A host-only allowlist is weaker. |
| Chunks of **25 works with a byte cap**; counters `discovered · accepted · saved · need browser`; "You can close this tab" only after the job is sealed. | ≤100 items; no closeable-state UX. |
| **Stop condition** (§6 of `07`). | `06` had no explicit abort criterion. |

**Gaps in `07`:**

1. **Go's `os.Rename` (and `Root.Rename`) always passes `MOVEFILE_REPLACE_EXISTING` on Windows.** "Publish without replacing an unrelated file" needs an explicit mechanism. Use `root.Link(tmp, final)` followed by `root.Remove(tmp)`. The link creation fails atomically if `final` exists, and no lasting second link remains. This needs NTFS (v1 is local NTFS per `07`). Probe it at startup. On non-NTFS volumes, fall back to `x/sys/windows.MoveFileEx` **without** the replace flag, on the already-validated path. This is independent of `dupMode`.
2. **Console window at logon.** `07` ships a console binary first and registers it with Task Scheduler in T1. A console-subsystem exe started at logon opens a visible window. A `-H windowsgui` exe prints nothing when run as a CLI. Ship two binaries from one `main`: `aetherd.exe` (console: `run`, `status`, `pair`, `reindex`) and `aetherdw.exe` (windowsgui, for the task). This is the `python`/`pythonw` pattern.
3. **T1 is too large to be one gate.** It combines queue, recovery, writer, logon, review, one-click, listings, pause/cancel, 429, HUD, 404 repair, disk-full, and crash-between-publish-and-commit. Keep my **T1a (daemon only, `curl` gate + traversal/CSRF/rebinding/Host negative tests)** before any UI work.
4. **NSSM is still offered for after-sign-out work.** If that case ever becomes real, use a native `x/sys/windows/svc` adapter around the same engine (~100 LOC). NSSM 2.24 dates from 2014, and AV products flag it. Do not add a third-party wrapper.
5. **Reindex needs a recoverable ID for every output.** Pixiv TOML carries `site` + `workId`. Zerochan media may have no sidecar. Either write a minimal sidecar for every output, or require an ID token in every template (the validator rejects templates without one). Otherwise `aetherd reindex` cannot rebuild Zerochan history.

## 2. Verdicts on Neon's 5 resolutions

**R1 — Zerochan pull-only, no `PUT /v1/blobs` in v1. ACCEPT, with two amendments.**
- A single D0 GET does not prove anything about Cloudflare. CF bot scoring is behavioral and changes over time. The D0 test must run a **burst of about 50 originals at the production rate (2 concurrent, 500 ms)**, on two different days if possible.
- **Push back on the stop rule "if both CDNs fail".** The failure cases are not symmetric. If `i.pximg.net` fails Go pull → **stop** and use `05` (Pixiv ZIPs through the tab remove the reason for the daemon). If only `static.zerochan.net` fails but browser `GM_xmlhttpRequest` succeeds → push mode for **Zerochan only**. Push moves bytes, not session state, so it does not trigger Astra's stop condition. Cap push bodies at **64 MB, not 1 GB**, because ugoira is a Pixiv-only format. Reserve `caps.push` in the capability schema now, so that adding push later is additive.

**R2 — 1 s visible short-poll. ACCEPT. I withdraw the 25 s long-poll.** The 6-per-host HTTP/1.1 pool applies per browser profile (Firefox `max-persistent-connections-per-server = 6`), so across tabs the risk is real. Amendments: one **aggregated** `GET /v1/jobs?site=&since=rev` per visible tab, not one request per job. Serve it from an in-memory revision counter, so a cache hit does not query SQLite. Poll immediately on `visibilitychange`.

**R3 — `dupMode = "copy"` default, `"hardlink"` opt-in, keep `reindex`. ACCEPT.** Add gap #5 above. Reindex must re-hash files and record hand-edited or missing files as `present-unverified`, never as `saved`. A hardlink may be created only when the revision matches or the bytes are verified equal. On `EXDEV` or a non-NTFS volume, fall back to a copy. Never write to a linked inode in place.

**R4 — Per-script, site-scoped 256-bit tokens via `X-Aether-Token`; auth on `/health` and `/capabilities`; record `Origin` before enforcing it; verify LNA. ACCEPT, with two clarifications.**
- Scope applies to **fetch**, not only to jobs and history. The Pixiv token must also be rejected for `static.zerochan.net` descriptors.
- Authenticated `/health` hides version and identity. It does **not** hide that the port is open: a page can still observe the timing difference between a refused connection and any response. The HUD still needs three states without an open endpoint: connection refused → *offline*; 401 → *running, re-pair*; 200 + API mismatch → *update*. 401 responses carry no body and no `Server` header.

**R5 — Two-phase SQLite/NTFS reconciliation; ugoira scoping. ACCEPT.** The publish mechanism is gap #1. **Ugoira: separate small T5 directly after T2, before T3/T4** (Astra's argument). T2 already carries the MV3-retirement gate. Conversion is a derivative job that re-runs from the saved ZIP without contacting Pixiv, so putting it later costs nothing. Merged recipe:
- Keep from `06`: repeat the last frame in the concat list, `pad=ceil(iw/2)*2:ceil(ih/2)*2` for `yuv420p`, `CREATE_NO_WINDOW`, `-fps_mode vfr`.
- Keep from `07`: ZIP entries must match the frame list; caps on count, expanded bytes, dimensions, and runtime; private temp dir; kill on cancel.
- **Odd-delay trap, to test rather than assume fixed:** concat inputs from image files may take image2's default 25 fps (1/25 s) time base, which would quantize a 33 ms delay to 40 ms. Fixture: Astra's 40/120/60 → PTS 0/40/160, end 220, **plus 33/17 ms frames**. If `ffprobe` shows quantization, add ffconcat `option framerate 1000` per file and `-video_track_timescale 1000` (MP4). Compare against gallery-dl's ugoira postprocessor as a reference.

## 3. Questions for the user: Companion-First (`06`/`07`) vs Pure Tampermonkey (`05`)

1. **Install cost:** Do you accept a mandatory `aetherd.exe` (install, pair once per script, update it yourself) for **Zerochan** too? Or must Zerochan stay a one-click GreasyFork install for other people? *Install-free → `05`.*
2. **Archive location:** Must files go **outside `Downloads/`** (`D:\Archive`, a second SSD, a NAS later)? *Yes → Companion. `05` can only write under `Downloads/`.*
3. **Scale:** Are your typical saves **multi-hundred-work artist, bookmark, or tag batches** and ugoira? Or mostly single hover-saves? *Batches → Companion (durable queue, SQLite history, ffmpeg). Mostly single saves → `05` is enough.*
4. **Unattended scope:** Is "accepted work finishes after you close the browser" enough? Or must downloads continue **after sign-out**, or must a whole crawl run overnight from a URL? *Enough → Task Scheduler. After sign-out → native Go service later. Unattended crawl → use gallery-dl for that job, not Aether.*
5. **Zerochan multi-tag folders:** Are independent **copies** (default) acceptable, with shared **hardlinks** as an opt-in setting?

Answers 1–3 decide the architecture. Answers 4–5 only set defaults. Whichever architecture is chosen, run **D0 first**. If `i.pximg.net` pull fails, or if loopback `GM_xmlhttpRequest` fails in either browser, choose `05` and build only one save path.
