# Aether on Windows · Astra 6.3 independent design review

**Recommendation — Go companion first, launched at Windows logon.** Keep the two independently installed TypeScript userscripts. Give them one way to archive a file. Remove `GM_download`, GM download history and browser video encoding from the port. Ship a foreground executable first, then register that same executable with Task Scheduler. Offer NSSM if work must continue after sign-out.

This is a proposed revision to [05](05-final-design-and-direction.md) at the MV3 Phase 3c baseline, conditional on a Windows spike. The [Makefile](../../Makefile) already builds in WSL and copies artifacts to the Windows user's Downloads folder. I assume one person, one trusted Windows desktop and a local NTFS archive. I would choose pure Tampermonkey if easy public installation were the primary goal.

## 1. Choose the product before the transport

| Choice | What the user gets | What we maintain | Vote |
| --- | --- | --- | --- |
| Pure Tampermonkey | Install a script and try Zerochan immediately. Browser and manager settings govern saving. | All of D3, D7 and D8, including the browser-specific failure matrix. | Best for public distribution. Pick this if a mandatory executable is a deal-breaker. |
| Companion first | Choose an archive once, use either browser, close the tab after handoff, reopen to inspect the same queue. | A Windows binary, pairing, a versioned protocol, database migrations and a recovery procedure. | Best for the personal archive. |
| Hybrid | Works without installation in principle. Paths, duplicates, codecs and recovery change when the companion goes offline. | Both implementations plus reconciliation, backend selection and support for jobs stranded on each side. | Reject for v1. |

The biggest hybrid risk is duplicate work. Windows accepts a 400-work job, the reply times out, and a helpful fallback starts saving copies under Downloads. Even an explicit backend selector leaves two histories and two definitions of “saved”. Spend that engineering budget on making a lost reply safe to retry.

### What actually disappears from 05

| Concern | Result with a companion |
| --- | --- |
| Browser API mode, `GM_info.downloadMode`, extension whitelist including TOML/JSON/ZIP, download prompts, `conflictAction`, Blob handoff, Downloads confinement | Gone for archive outputs. An ordinary Windows process can write any configured root its account can access. ACLs, disk space, file locks and path limits still matter. |
| Whole-original Blob RAM and ambiguous GM callbacks | Gone. Stream to disk with bounded buffers. A completed HTTP request still doesn't establish that the output was published. Preview images and conversion still use memory. |
| Tab lifetime | **Only resolved, durably accepted work survives.** Collection, stale URLs and detail-page repairs still need the browser. |
| 256 GM shards, union merges, per-tab manifests | Gone. One SQLite writer owns job state and history across tabs, browsers and both scripts. GM storage still holds preferences and pairing data. |
| Firefox H.264 support, worker CSP, JS ZIP decoder and muxer | Gone for conversion. FFmpeg availability, encoder selection, timing accuracy and packaging become our problems. |
| Violentmonkey subfolder limitation | Irrelevant without `GM_download`. Keep Tampermonkey as the tested baseline until sandbox, navigation, storage and loopback requests pass separately on Violentmonkey. |
| Zerochan multi-tag byte duplication | Avoidable for identical immutable media on one NTFS volume. Two folder entries are still intentional. Links share edits and require an explicit policy. |

This changes the Zerochan pitch. The differentiator becomes a browser-driven Windows archive with exact listing context, review and durable output records. Public scripts remain shareable, but every new user must trust, install, pair and update a native program. An offline companion leaves browsing and previews usable. Disable archive actions with a specific diagnosis and a reconnect button.

## 2. Keep the session in the browser

| Owner | Responsibilities |
| --- | --- |
| Site userscript | SPA routes, Shadow DOM, hover, selection, keyboard access, review, filter semantics, same-origin pagination, detection of incomplete collections, authenticated metadata and interpretation of site-specific fields. |
| Shared TypeScript client | Fixed loopback transport, pairing, protocol negotiation, batching, idempotent submission, polling and translating job states into the HUD. No generic page-to-daemon bridge. |
| Go companion | Validate typed work descriptions, expand templates, plan outputs, reserve destinations, decide skips, schedule media, serialize TOML and timing JSON, verify and publish files, track history and run optional conversion. |

**Pixiv.** Use same-origin browser requests to `www.pixiv.net/ajax/*` in the user's current login context. Preserve search order, tag filters and bookmark visibility. Resolve each work, every original from `/pages` and the ZIP plus ordered frame delays from `/ugoira_meta`. If page discovery fails, keep the work unresolved. Never infer page 17's extension from page 0. Send normalized metadata and media descriptors. Go fetches only HTTPS `i.pximg.net` originals and ZIPs with a fixed `Referer: https://www.pixiv.net/`, matching the intent of [the existing rule](../../src/rules.json).

**Zerochan.** Keep listing and detail HTML on `www.zerochan.net` in the browser where the user's Cloudflare clearance applies. A challenge, repeated page or login response stops collection with a reason and the last verified page. Offer review of that partial set. Preserve D5's full anchor, format-aware rewrite and one detail lookup. Go fetches only `static.zerochan.net` originals. An inferred 404 becomes `needs_browser`. A matching tab can resolve the numeric ID once and submit a different verified original. Otherwise show “Original unavailable”. Never substitute the sample.

**No cookie transfer.** No cookie export, browser-profile access, clearance replay, arbitrary headers or raw HTML in the protocol. A CDN refusal may indicate a changed access requirement. Pause the affected work and verify in the browser. If native downloads routinely require browser credentials, reconsider the product at T0. The repository's [Zerochan research](../../RESEARCH.md) explicitly records a live HTML verification gap.

### What “safe to close” means

1. Freeze the source, filters, template and output choices. Show a daemon-rendered example and the expected scope. The user confirms that scope before writes begin.
2. Resolve and submit small chunks, for example 25 works with a separate byte cap. Persist a cursor and acknowledged sequence per chunk. Only acknowledge after the database commits. Let the queue drain while the tab collects the next chunk.
3. Show independent counters, for example **300 discovered · 125 accepted · 82 saved · 2 need browser**. Closing the tab leaves 125 accepted works, including the 82 already saved. The other 175 cannot start from IDs alone. Warn on exit while collection is incomplete. On return offer to resume from the last verified page, rechecking IDs because listings can shift.
4. Seal the job when collection ends. Display “You can close this tab” once all desired inputs are accepted, with any outstanding browser repairs called out. If a later URL expires, leave a visible repair request for the next matching tab. Never report an unsealed job as complete.

A pure plan in Go powers both preview and execution. The browser maps site fields into typed data. Preserve the Pixiv work ID, creator, dates, tags, translated tags and description independently of filesystem-safe names. Go renders a relative path, validates the **whole** result, groups collision suffixes consistently across related files and writes UTF-8 sidecars using a TOML library. Round-trip root tags and descriptions alongside `[dates]`. If a reservation changes a reviewed destination unexpectedly, return the revised plan for confirmation. Never let two languages implement their own filename rules.

### HTTP contract

Use [`GM_xmlhttpRequest`](https://www.tampermonkey.net/documentation.php?locale=en&q=GM_xmlhttpRequest) with [`@connect 127.0.0.1`](https://www.tampermonkey.net/documentation.php?locale=en&q=connect), `anonymous: true`, `redirect: "error"` and an explicit client deadline with abort. The privileged manager request avoids depending on page fetch permissions, CSP, mixed-content handling or a permissive CORS policy. **Verify** both browsers and permission-denied behavior. Chrome's [Local Network Access](https://developer.chrome.com/blog/local-network-access) replaced its earlier PNA experiment. A grant alone is no guarantee of loopback access.

Use authenticated JSON over a fixed address such as `http://127.0.0.1:17841/v1`. No discovery scan. Treat the port as an installation setting shared by both ends.

| Operation | Semantics |
| --- | --- |
| `GET /capabilities` | API major, supported schema/features, site scope, archive label, writable status, optional codecs. Reject incompatible clients before collection. |
| `POST /collection/lease` and `POST /cooldowns` | Acquire or renew the site collector lease and report a bounded origin-specific wait. Return the current deadlines to the client. Expiry frees a vanished tab’s lease without canceling its queued work. |
| `POST /plan` | Bounded preview of relative paths, skip reasons and estimated outputs. No writes. |
| `PUT /jobs/{clientUUID}` | Create once with frozen options and a bounded source descriptor. A replay returns the same job. |
| `PUT /jobs/{id}/chunks/{seq}` | Typed works with site ID, revision, normalized metadata, indexed originals or ZIP and frame delays, plus collection checkpoint. Store payload digest and receipt. Same sequence and digest returns the original receipt, changed content returns 409. |
| `GET /jobs` and `GET /jobs/{id}?since=revision` | Rediscover site-scoped jobs and retrieve counters, changed items, cooldowns and repair requests. Send a fresh snapshot if the cursor is too old. |
| `POST /jobs/{id}/actions` | Closed set of seal, pause, resume, cancel, retry missing and refresh source. Require an operation ID and expected revision. Replay an existing operation receipt before checking the revision for a new action. A refresh can replace only the pending work's validated descriptor. |

Poll once per second while visible and active, slow down when hidden, stop on terminal state and refresh immediately on focus. A lost response means “reconciling”, never “failed, start over”. Persist the client UUID before the first request. A server receipt survives even if the tab loses its copy. Native EventSource complicates custom auth headers and WebSocket adds connection and reconnect state. Neither improves durability. Polling is plenty for a progress bar.

### Scheduling and persistence

- Keep 05's initial limits. Give one tab per site a renewable collection lease. Space its metadata requests at least 500 ms apart on Pixiv and 1 s apart on Zerochan. Go schedules one Pixiv media transfer and at most two Zerochan transfers spaced 500 ms apart across **all** jobs. Pause stops dispatch, cancel aborts active work and keeps committed files.
- Each owner reports 429s to a shared per-origin cooldown. Honor `Retry-After` seconds or HTTP date, otherwise use jittered 5/10/20 s waits with three transient retries. Persist deadlines across restart. Suppress Aether previews on affected origins. Normal site traffic remains outside our control. Never retry a challenge as a transient network error.
- Keep jobs, chunk receipts, outputs and placements in local SQLite. Distinguish logical identity `(site, work, revision, role, page)` from placement `(output, normalized destination)` and byte identity `SHA-256`. Pixiv defaults to work scope with changed revisions flagged. Zerochan defaults to folder scope. Single clicks explicitly request a fresh placement. Skip only verified, present outputs. Missing sidecars or pages remain independently repairable.
- Stream into an exclusively created sibling temporary file. Check status 200, expected type, magic, length when supplied, nonzero size, byte cap and read deadlines. Hash while writing, flush and close. Persist the prepared path, length and digest, publish without replacing an unrelated file, then commit the saved record. A unique reservation prevents concurrent tabs claiming one destination.
- SQLite and NTFS have no shared commit. After a crash, reconcile prepared rows against the final file and temporary file. Adopt a matching final digest, finish a verified pending publish, or surface **Unknown** on conflicting evidence. Clean only owned temporary files. Pause on disk full, inaccessible root or persistent sharing violations. Never redirect output to a different drive silently.
- For Zerochan, reuse a verified existing original only when identity and revision are trustworthy. If the source has no stable revision, verify byte equality before linking and accept that this may save disk space alone. Default to copies until the user opts into [same-volume hardlinks](https://learn.microsoft.com/en-us/windows/win32/fileio/hard-links-and-junctions). Never edit a linked original in place. Link failure falls back to a verified copy. Keep editable sidecars independent.

## 3. Give a local client very little authority

Treat every page, title, template and media descriptor as untrusted. A hostile website can attempt requests to local software. Other local accounts can reach loopback too. Assume a trusted Windows user and trusted installed scripts. Same-user malware or a compromised script update can act with that user's authority. Account for that when choosing the installation and update channels.

| Risk | Required boundary |
| --- | --- |
| Cross-site requests and DNS rebinding | Bind only IPv4 `127.0.0.1`. Require the exact literal `Host` including port. Ignore forwarded headers. Require authentication even for status. No state-changing GETs, cookie auth, wildcard CORS, form endpoints or permissive preflight responses. Accept only declared methods and JSON for bodies. Treat Origin as supplementary because manager behavior varies. |
| Unauthorized use of the local API | Generate independent random 256-bit credentials per paired script installation, scoped to one site and revocable locally. Pair via a local CLI and manager-controlled input, store in script-private GM storage, keep the server verifier under restrictive Windows ACLs. Require a custom header such as `X-Aether-Token` and constant-time verification. Never put credentials in URLs, the page DOM, logs, script source or settings exports. |
| Page controlling a privileged client | Run in the isolated userscript sandbox. Require intentional user actions for archive operations. No page events or `postMessage` accepting arbitrary commands. Reconstruct browser repair requests from the known site and validated numeric ID. No daemon-provided fetch URL for the browser. |
| SSRF and unexpectedly powerful downloads | Build typed CDN requests server-side. Exact HTTPS host, default port, approved path family, work ID and output kind must agree. Reject userinfo, fragments, unrecognized query fields and redirects. Use direct connections, normal TLS verification and public destination addresses only, checked at connection time. No arbitrary proxy, method, cookies or client-selected headers. Return status and counts, never response bodies. |
| Path traversal and destructive writes | Set `archiveRoot` locally, outside HTTP control. Return relative paths only. Reject absolute, UNC, drive-relative, device and alternate-stream names, dot segments, separators inside tokens, reserved names, trailing dots/spaces and overlong joined paths. Decode once and validate the result. Derive extensions from allowed output types. No arbitrary write, delete, shell or configuration API. |
| Filesystem redirection and exhaustion | Use a private local root with restricted writers, [root-relative filesystem operations](https://go.dev/blog/osroot) and Windows tests for reparse points, junctions, links and case collisions. Reject unsupported root layouts. A string prefix check is insufficient. Bound bodies, work counts, queued bytes, active transfers, temporary storage, request times and minimum free space. |

A bearer credential sent over loopback assumes the intended daemon owns the port. Fail startup visibly on a collision. On a shared or untrusted machine, require authenticated server identity before sending a reusable secret, or revisit the transport. Do not silently expose a LAN service. Keep job details private, redact sensitive URLs and bookmark metadata from logs, and expire resolved URLs after completion. A userscript auto-update now has a local capability, which raises the importance of D2's protected release branch.

## 4. Windows deployment

| Launch model | Operational reality | Decision |
| --- | --- | --- |
| Foreground or tray app | Easiest to diagnose, pair and quit. A tray interface adds UI and packaging work. Exits with the session. | Start with a console and a local status command. Defer the tray. |
| [Task Scheduler at user logon](https://learn.microsoft.com/en-us/windows/win32/taskschd/logon-trigger-example--scripting-) | Run only while that user is logged on, without elevation. Closing the browser or locking the desktop is fine. Sign-out ends the process and sleep suspends progress. | Default. Set [execution time limit](https://learn.microsoft.com/en-us/windows/win32/taskschd/tasksettings-executiontimelimit) to `PT0S` to remove the default 72-hour cutoff. Review battery conditions, use bounded restart on failure and prevent duplicate instances. |
| NSSM under a named account | Real boot-time operation and restart supervision with a normal console binary. Installation, service logon rights, credential rotation, shutdown behavior and another executable need support. | Choose for unattended work after sign-out. Prefer a dedicated least-privileged account. A personal account simplifies archive access but grants much broader access to personal files. |
| Native Windows service in Go or Rust | Implement Service Control Manager start, stop and status handling. Removes a wrapper dependency but retains account, ACL, installation and session issues. | If service operation becomes standard, add a small [Go service adapter](https://pkg.go.dev/golang.org/x/sys/windows/svc) around the same engine. |

**Do not accept [NSSM's default LocalSystem](https://nssm.cc/commands).** [LocalSystem](https://learn.microsoft.com/en-us/windows/win32/services/localsystem-account) has broad machine privileges and a different profile. Set the service identity explicitly. Use absolute Windows paths for the executable, working directory, config, database, log and FFmpeg. Protect binaries and configuration from modification by less privileged accounts. Grant the service identity only the read/execute and archive/state/log access it needs. Keep pairing and browser interaction in the desktop session. Even under the same username, [service logons do not inherit Explorer's mapped drives](https://learn.microsoft.com/en-us/windows/win32/services/services-and-redirected-drives). Keep v1 local. Future network archives need UNC paths, share and NTFS permissions, disconnect recovery and independent publication tests.

**WSL builds, Windows runs.** The future Go module would build in WSL with this command.

```sh
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -o artifacts/aetherd.exe ./cmd/aetherd
```

Reuse the Makefile's quoted Windows staging convention for versioned artifacts. Install from staging into a stable per-user directory under `%LOCALAPPDATA%\Aether` or a protected service installation under `%ProgramFiles%\Aether` with private state under `%ProgramData%\Aether`. Keep the archive separate. Never run a privileged service out of Downloads, the WSL checkout or a user-writable staging directory. No WSL startup dependency or port forwarding.

Test portable code in WSL and run integration tests on Windows. For upgrades, check compatibility, stop dispatch, checkpoint, stop the process, back up the database consistently, switch versioned binaries, migrate and check readiness before resuming. Keep a matching binary and database backup for rollback. Preserve job receipts across upgrades. Choose one logging owner with size rotation and retention, for example five 5 MiB files. If redirecting stdout via [NSSM](https://nssm.cc/usage), its usual rotation happens at restart. Configure online rotation and pruning explicitly or let Go own rotation. Test forced termination as well as graceful shutdown.

## 5. Pick Go and SQLite

| Decision | Go | Rust |
| --- | --- | --- |
| WSL to Windows | A pure-Go dependency graph permits the command above without a Windows C compiler. | The [Windows GNU target](https://doc.rust-lang.org/rustc/platform-support/windows-gnu.html) is viable with a cross toolchain. Bundled native SQLite and TLS choices need attention. MSVC builds are straightforward on a Windows runner. |
| Streaming and control | `net/http`, contexts, `io`, timers and bounded worker goroutines cover the job. Set explicit timeouts, retry classification and redirect policy. | Tokio, reqwest and typed state enums are excellent for this. More dependency and async integration choices for a small queue. |
| Storage | `database/sql` with [modernc.org/sqlite](https://pkg.go.dev/modernc.org/sqlite) supports Windows amd64 without cgo. The translated engine adds binary weight and cold build cost. | `rusqlite` with bundled SQLite is mature. A dedicated writer keeps synchronous storage separate from async work. |
| ZIP and subprocesses | `archive/zip` and `os/exec` cover the basic primitives. | A ZIP crate and `std::process::Command` are equally credible. Both need explicit resource limits and cancellation. |
| Footprint and upkeep | Expect fast incremental builds and low integration overhead. Budget for the runtime, GC and SQLite. | Potentially lower idle memory and smaller stripped builds, with longer clean release builds likely. Rust wins if measured footprint is the binding requirement or the maintainer strongly prefers it. |

Go wins here because the required Windows build and maintenance loop are simple. No size or RAM benchmark has been run. Measure stripped executable size, clean and incremental build time, idle private bytes and peak usage during a 50 MB ZIP transfer, then measure the FFmpeg child separately. A bounded queue matters more than language choice for peak transfer memory.

Use SQLite from T1. Transactions, unique constraints and queries for missing pages, placements and resumable jobs are core features. A key-value store such as bbolt would require maintaining those indexes and migrations by hand. Use one writer, short transactions, foreign keys and a schema version. Keep the database local even if the archive later moves to a share. If using [WAL](https://sqlite.org/wal.html), account for checkpointing and use a consistent backup method.

**Conversion is a derivative job.** Always commit ZIP and frame JSON first. At T5 optionally use a locally configured, trusted FFmpeg executable with a verified encoder. Avoid bundling it initially given build variation and [redistribution considerations](https://ffmpeg.org/legal.html). No shell, user-provided flags or archive-provided output paths. Match entries to the frame list, cap count, expanded bytes, dimensions and runtime, and write only generated filenames into private temporary storage. Restrict inputs to local files. Limit conversion to one job, terminate it on cancel and clean up its temporary files.

Use explicit presentation timestamps from cumulative delays and verify the final frame's duration. A naive fixed-rate image sequence can play at the wrong speed. Require [ffprobe](https://ffmpeg.org/ffprobe.html) to show presentation times 0, 40 and 160 ms with an end at 220 ms for 05's 40/120/60 fixture. Include an odd-delay case to catch rounding. Missing encoder, invalid timing or conversion failure leaves the lossless pair available and reports conversion separately.

## 6. Replace the risky parts of T0–T6

Keep D1, D4, D5 and D6. Extend D2 with versioned Windows releases, checksums and a protocol compatibility window. Ship additive daemon changes before scripts depend on them. Gate new features through capabilities so one script updating overnight cannot strand the other site’s queue. Replace D3 and D7. Keep D8's site order and move durable execution forward.

| Phase | Proposed release gate |
| --- | --- |
| **T0 — Prove the boundary** | On real Windows Chrome and Firefox with Tampermonkey, pair and poll from both HTTPS sites. Test denied permission, absent process, bad credentials and version mismatch. Verify native cookie-free Zerochan originals, Pixiv mixed pages and a large ZIP. Compare hashes, close the tab mid-job, restart Windows and reconcile one lost receipt. Retain live fixtures, SPA, Shadow DOM and update tests. Drop browser-save and WebCodecs spikes. Do not promise the old one-day budget. |
| **T1 — Zerochan vertical slice** | Ship the Go queue, minimal SQLite recovery, constrained writer, logon setup, review, one-click and listing jobs, pause/cancel, 429 handling and HUD together. Demonstrate a closed tab, inferred 404 repair, disk full and a restart between publish and database commit. |
| **T2 — Pixiv and parity** | Verify scoped collection, mixed originals, correct TOML, ZIP and timing JSON. Upgrade one script independently against the supported daemon. Retire MV3 only after both sites pass end to end. |
| **T3 — History and recovery UX** | Add history search, export, safe reconciliation, missing-output retry, optional hardlinks and cross-browser dedup tests. Prove that an edited or deleted placement is handled explicitly. |
| **T4 — Zerochan filters** | Keep browser-side coverage indicators and filter review. Do not turn the daemon into an HTML crawler. |
| **T5 — Optional conversion** | Verify FFmpeg timing, cancellation and independent retry from saved originals without contacting Pixiv again. |
| **T6 — Operations and polish** | Exercise update rollback, diagnostics, credential rotation and uninstall preserving the archive. Consider tray, NSSM packaging or another manager only on demonstrated demand. |

**Stop condition.** If either target browser cannot reliably reach the paired process, or either CDN requires routinely transferring session state, keep 05 as the coherent alternative. Do not implement two save paths to avoid making that decision.

### Why build anything beside gallery-dl?

[gallery-dl already supports both sites](https://gdl-org.github.io/docs/supportedsites.html), a [download archive](https://gdl-org.github.io/docs/options.html) and [ugoira post-processing](https://gdl-org.github.io/docs/configuration.html#ugoira-extension). If the goal is scheduled fetching of arbitrary artist and tag URLs, try it first. A GUI that shells out to a CLI can be a perfectly good personal tool.

Our goal depends on the precise set reviewed in a logged-in browser, per-page completion, destination-aware history and one job that can stop for browser repairs. Handing gallery-dl a listing URL repeats extraction under another authentication model. Handing it already resolved files leaves Aether responsible for planning, placement, validation, receipts and reconciliation anyway. Avoid two schedulers, two histories and a subprocess output contract. Keep Go narrowly focused on saving resolved work. Use gallery-dl as a comparison for coverage and conversion quality.

## 7. Four questions for Opus and Neon

1. Would we trade one-click public Zerochan adoption for a mandatory Windows install even if Zerochan alone passes every pure-TM spike?
2. Is “finish accepted works after browser exit” enough, or must a whole artist crawl continue unattended from a URL? The latter changes the session model and strengthens the case for gallery-dl.
3. Is sign-out survival worth service credentials and ACL support? If the real requirement is closing Firefox, Task Scheduler already covers it.
4. Should Zerochan tag folders share edits through hardlinks by default? My vote is independent copies until the user explicitly chooses shared originals.
