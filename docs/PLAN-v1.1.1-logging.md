# Plan: v1.1.1 error logging and silent-drop fixes, then v1.2.0 tray

Status: v1.1.1 implemented (not yet tagged). v1.2.0 tray: plan only.
Council: R1 Opus 6.5 / Astra 7 / Neon 6. R2 Opus 7.5 / Astra 7.5 / Neon 7. R3 Opus 7.5 / Astra 8.5 / Neon 8.
The approved overrides below replace the matching parts of the plan. Where
the plan text and the overrides differ, the overrides apply.

## v1.1.1 as built (approved overrides)

### Daemon logs (`daemon/internal/logx`)

- **Error log, always on:** `logs/errors-*.log`, WARN and ERROR only
  (failures and refusals). No successes and no job summaries. Kept 30 days
  (20 MB safety cap).
- **Verbose log, opt-in:** `verboseLog = true` in `config.toml`
  (`aetherd install --verbose-log on|off`). INFO and up: errors, successes
  (`output saved`, retries, lifecycle) and one `job finished` summary per
  job. Kept 30 days or 10 MB in total, active file included, whichever comes
  first. Enforced on every write and by an hourly janitor while running.
- Segment files are never renamed: a roll closes the file and creates a new
  one (each start, each UTC day, verbose also every 2 MB). This removes
  Fix M's rename race completely. `RotateLog`/`OpenLog` are gone.
- **Only bootstrap opens the logs**, after `lock.Acquire` succeeds, and
  closes them before `lock.Release`. A wake against a running daemon never
  touches a log file. A config/admin-token failure before the lock takes the
  lock with `TryAcquire` (no wait) to write one line; if another instance
  holds it, nothing is written. A lock hand-off timeout is not logged to a
  file (stderr only).
- **Sanitized in both layers.** The daemon's slog handler sanitizes every
  string attribute, error value and message (URL userinfo/query/fragment
  dropped, user profile folder names replaced by `<user>`, 400 runes). The
  userscript sanitizes every activity detail (300 chars). `ValidateURL`
  details carry only `scheme://host/path` (256) plus `(has userinfo, query,
  fragment, opaque)`; a parse failure says only `invalid url`.
- **Job summary, centralized in the store:** `Store.OnJobDone` (set only
  when verbose logging and INFO are enabled; nil means no extra queries). Every state-changing
  transaction (`MarkSaved`, `setOutput`-based marks incl. requeue/recovery,
  `ApplyAction`, `CreateJob` stale auto-seal) tracks done-before/after and
  emits after commit. `retry_wait` is not done; `retry_missing`/repair
  reopen, and the next end gives a second summary; all-skipped jobs finish
  on seal; `unknown` from recovery is counted.
- **Refusals:** only refusals of authenticated callers are logged one per
  line (method, path without query, status, code, workId, detail; internal
  and 503 starting/draining skipped). Everything else, 401 included, is
  counted by status and by a fixed 401 reason word (`missing`, `unknown`,
  `scope`, `site`) and written at most once per minute. No path, header or
  token from those requests is logged.

### Idle deadline (round 3)

- Every response that passes the idle gate carries
  `X-Aether-Idle-Remaining: <ms>` (or `off`). Passive requests report it
  without resetting it. Running outputs report the full timeout.
- The client keeps `idleDeadline` from that header on every ping, call and
  lookup (active or passive). `off` → never stale. Older daemon (no header):
  15 min after the last idle-resetting success, or after a job poll that saw
  active jobs; passive calls never move it; unknown counts as stale.
- A click on a "ready" daemon within 60 s of the deadline wakes in the
  gesture first (`runWithDaemon`), then waits for ready.

### Clicks (round 3)

- **Pending single clicks:** a single-work click that cannot run (wake
  failed, or the daemon went away mid-submit) waits in a queue tied to the
  pairing id (deduped by work id, max 20). It runs on the next transition to
  ready or after Wake & Retry. It is dropped, with a toast and an activity
  entry, on a pairing change, after 10 min, or when the panel is closed.
  Wake & Retry still runs the single retry slot for polling, collections
  and job controls.
- **Hover press:** pointerdown takes pointer capture and freezes the target.
  `pointercancel` or a release outside the button cancels the press: the
  click is dropped and never falls through to the hovered work. A recycled
  target is reported (`Click missed — thumbnail changed`). A normal release
  (pointerup → lostpointercapture → click) activates the pressed work.
- **Already archived:** from the polled job counts of the tab's single jobs
  (all outputs skipped → "already archived"), so it is correct after a
  retry of the same job. Chunk receipts are not used.
- **Site cooldown:** checked when the click happens (toast "rate limit —
  starts in about N s"); no `onWait` callback in the rate limiter.
- **Toasts:** sticky and error toasts get ×; Details expands the activity
  entry inline and pins the toast. No pinned-toast cap and no summary toast.
- **Activity log:** Settings → Activity log with Copy and Clear.
- Batch behaviour is unchanged (`resolveWork` stays non-throwing).

## Problem

1. No tray icon. The tray was never built (Phase 3 of `PLAN-feedback-v1.1.md`).
2. "Clicking an artwork sometimes does not download." Nothing records why. A `url_not_allowed` toast was seen once, without detail.

## Confirmed silent-drop paths (from code, before any new logging)

| # | Path | Where | Effect |
|---|------|-------|--------|
| A | Tab still says `ready` after the daemon idle-exited (15 min default) | `wake.ts:90-99`, `app.ts:347` | No wake in the gesture. Request fails `asleep`. Only the HUD shows "Wake & Retry". Needs a second click. |
| B | Wake gate resolves `undefined` on unpaired / auth / failed wake | `wake.ts:84-103` | No activity record. With `auth_error` + paired, `withDaemon` shows a `timeoutMs:0` "Waking aetherd…" toast that never closes (`app.ts:202-212`; `wake.ts:84-87` returns before `onOutcome`). |
| C | One retry slot | `app.ts:307` | A second failed click while asleep replaces the first one silently. |
| D | Hover button: `!hit`, disconnected or recycled target | `hover.ts:41-45,123-131` | Click dropped, no feedback. |
| E | Hover `locked` set on `pointerdown`, not cleared on `pointercancel`/drag-off/keyboard path; `hide()` returns early while locked | `hover.ts:37-44,204` | Next click can go to the old locked target (wrong work) or nothing. |
| F | Dock action missing during SPA nav | `dock.ts:55` | Click dropped. |
| G | Already-archived work | `submitSingle` (`app.ts:387-401`): `sub.add` buffers, `seal()` → `flush()` discards the `ChunkResponse` (`submit.ts:164-221`); `hud.ts:75` computes `skipped` but never shows it | Looks like nothing happened. |
| H | Pixiv errors flattened | `collect.ts:65-68,77-80,101-104` catch everything into `*_unavailable`; `pixiv/main.ts:41` drops `r.detail` | No real reason; rate-limit branch in `app.ts:374` never runs for single clicks. |
| I | Rate-limiter cooldown (up to 10 min after a 429) | `rate-limit.ts:64-77` | No feedback while waiting. |
| J | Daemon error detail dropped | `app.ts:361` shows only `err.code` | `url_not_allowed` had no detail. |
| K | Zerochan work id mismatch | `zerochan/main.ts:67` | Silent return. |
| L | Second click while `waking` starts a second poll loop | `wake.ts:93-94` | Duplicate polling. |
| M | `aetherdw` rotates the log before taking the instance lock | `console.go:150`, `config.go:173-195` | Windows: once the log is >10 MB, the final rename fails while the running daemon holds the file → `aetherdw` exits 1; each such wake also deletes/shifts one backup first. Unix: rotates the live log away from the running daemon. |

## v1.1.1 (userscript + daemon, one tag)

### Userscript

1. **Fix A.**
   - `DaemonClient` keeps `lastActiveOkAt`: set only by successful *idle-resetting* requests (active `ping()` returning `ready`, and `call()` on routes that are not passive — not `GET /v1/jobs`, not `/v1/works/lookup`, not `ping?passive=1`).
   - `/v1/ping` returns `idleMs` (configured idle timeout; 0 = never).
   - On a click with `state === 'ready'`: if `idleMs > 0` and `now - lastActiveOkAt > idleMs - 60s` (fallback 14 min for an older daemon without `idleMs`), treat it as `sleeping`: `triggerWakeSync` in the gesture, `setState('waking')`, `waitUntilReady`, then run the task. `RunWake` exits 0 when the daemon is healthy (`console.go:161`), so a false positive costs only one launch.
2. **Fix B, L.**
   - Keep the `runWithDaemon` return contract (no new throw → no unhandled rejections at `app.ts:245`, `modal.ts:264`, no double toasts).
   - Write the activity entry from `onOutcome`, and call `onOutcome` also on the early unpaired/auth return in `wake.ts:84-87`.
   - Only show the "Waking aetherd…" progress toast for `sleeping`/`unreachable`/`waking`/`starting` (not `auth_error`/`version_mismatch`).
   - One in-flight wake promise per client (`WeakMap<DaemonClient, Promise<WakeOutcome>>`).
3. **Fix C.** Only single-work clicks are queued; polling, collections and job controls keep the existing single `retry` slot. Pending single clicks: a list deduped by `workId`, cap 20 (overflow → activity entry + toast). It auto-flushes on the next transition to `ready`, each task with its own error handling. "Wake & Retry" only wakes. HUD dismiss clears the list.
4. **Fix D, E, F, K.** Clear `locked` on `pointercancel`, in `show()` when the target changes, in `hide()`, and in `detach()`. No timer. For drops that pass `isUserActivation(e, opts)` only, write an activity entry and toast ("Click missed — thumbnail changed, try again"; F: "Page changed — try again"). Untrusted events stay silently ignored.
5. **Fix G.** `seal()` returns the last flush receipt (or `submitSingle` calls `flush()` before `seal()`). If `receipt.outputs > 0 && receipt.skipped === receipt.outputs`, toast "Already archived". Add `skipped` to the HUD counters (`ui.css:314` grid → 5 columns).
6. **Fix H.** `resolveWork` stays non-throwing (batch crawl must keep going past a 429; `pixiv/main.ts:172,196`). The failure result gains `status?`, `message?` (Pixiv's JSON `message`, also parsed on non-200 in `limitedJsonFetcher`), and `rateLimitedUntil?`. `single()` turns `rateLimitedUntil` into a `RateLimitedError` and passes `detail` through. No guessing "login" vs "deleted". `single()` gets **no** route `AbortSignal` (a navigation must not cancel a click).
7. **Fix I.** `RateLimiter.acquire(signal, onWait?)`. Only `single()` passes `onWait`; it toasts "Waiting for Pixiv rate limit (Ns)" when the wait is a cooldown (or ≥ 2 s). Hover previews and batch spacing pass nothing.
8. **Fix J.** `handleError` shows `code` + sanitized `detail` from `DaemonError.body`.
9. **Sticky failure toasts.** `Toaster.show(..., {timeoutMs: 0})` gets a × close button. Failure toasts with Details use `keepOpen` actions (Details expands the activity entry inline, does not close). Eviction ignores `.leaving` nodes and pinned toasts; at most 3 pinned errors visible, older ones collapse into "N more — see Activity log"; duplicate messages coalesce with a count.
10. **Activity log.** GM ring buffer, 200 entries: `{id, t, site, workId, jobId?, action, outcome, code?, detail?}`.
    - Never stores the token, cookies, titles, tags, Pixiv response bodies or query strings.
    - `detail` is sanitized client-side too (older daemons send raw URLs): strip userinfo/query/fragment, scrub `X:\Users\<name>` (and `/`), truncate 300 chars.
    - Every click writes exactly one entry, updated in place (fresh read-modify-write of GM storage) when the result is known: queued → saved / skipped / failed / needs_browser, from job counts (no per-output fetch).
    - Settings → Activity log with Copy (`navigator.clipboard.writeText`).

### Daemon

11. **HTTP refusals after auth.**
    - `httpx.Response` gets internal fields `Code`, `WorkID`, `Detail`, `Reason` (never serialized), set by `httpx.Error`.
    - The router adapter (`httpx.go:96-122`, where the `*Response` is still in hand) logs WARN for 4xx/5xx: method, `r.URL.Path` (no query), status, code, workId, detail.
    - Skip `Code=="internal"` (already logged by `common.Internal`) and 503 `starting`/`draining`.
    - Add `X-Aether-State: starting` to the cold-start 503 in `AuthToken` (`middleware.go:66`).
12. **Refusals before auth** (HostCheck 421, NoCORS 403, 401, mux 404/405) can come from any web page. An outer status recorder counts them per status. It logs at most one WARN per minute with counts, the first path, and the 401 `reason` (unknown token / wrong scope / unknown site). It never logs the token.
13. **Sanitized `url_not_allowed`.** `ValidateURL` errors carry only `scheme://host/path` (truncated 256), plus flags `hasUser/hasQuery/hasFragment/hasOpaque`. A `url.Parse` failure returns just `invalid url` (never `*url.Error`, which embeds the raw URL). Work id / page mismatch errors include the path, and expected vs got values.
14. **Output failures.** At the `MarkState` sites in `download_output.go`:
    - `failed` and `needs_browser` → WARN;
    - `retry_wait` → INFO;
    - fields: job, workId, page, reason, CDN HTTP status.

    Also log sidecar `Claim` errors (`scheduler.go:180`).
15. **Job summary.**
    - Inside the same tx as each state change (`MarkSaved`, `MarkState`, `ApplyAction` seal/cancel, `CreateJob` stale auto-seal, `recover.go:52,67`), compute `done = (sealed || canceled) && count(state IN queued,running,retry_wait,prepared) == 0` before and after.
    - On `!before && after`, return a summary so the caller logs one INFO line (saved/skipped/failed/needs_browser/canceled). This includes all-skipped jobs that finish on seal.
    - A repair/retry that reopens a job can produce a later second summary; that is correct.
16. **Fix M.**
    - `RunWake` and `cmdRun` open the log *without* rotating, and rotate only after `lock.Acquire` succeeds (bootstrap gets a `RotateLog` hook, or the console passes `LogDir` and bootstrap opens it after the lock).
    - `RunWake` against a running daemon then never touches backups.
    - Rotation policy is unchanged (10 MB, keep 3).

Dropped since R1: new log rotation (exists), `aetherd logs` CLI (tray "Open logs" covers it), 1 s `locked` timer, rethrowing `RateLimitedError` from `resolveWork`, route `AbortSignal` on single clicks.

### Tests (keep small)

- **Daemon:**
  - an authenticated refusal logs status/code/workId and a sanitized URL, and no token;
  - a `url.Parse` failure does not echo the raw URL;
  - 503 `starting` is not logged;
  - a pre-auth flood produces bounded log lines;
  - a failed output logs the CDN status;
  - `retry_wait` gives no summary;
  - an all-skipped seal logs exactly one summary;
  - duplicate wake / rotate before lock keeps `.1`–`.3`.
- **Userscript:**
  - passive ping / lookup / job poll do not refresh `lastActiveOkAt`;
  - a stale `ready` fires `triggerWakeSync` and waits for ready;
  - `auth_error` leaves no stuck "Waking" toast;
  - two clicks while asleep both run after ready;
  - an untrusted dropped click writes nothing, a trusted one writes one entry;
  - batch crawl continues past one 429 while `single()` reports the rate limit;
  - navigation after a single click does not cancel it;
  - an all-skipped single click toasts "Already archived".
- **Skip:**
  - rotation success (`TestRotateLog` exists);
  - `handleError` string formatting;
  - × close;
  - Settings layout;
  - Copy button.

## v1.2.0 tray

Unchanged from Phase 3 of `PLAN-feedback-v1.1.md`, with these changes:
- An "Open logs" item (`explorer.exe` on `config.LogDir(dataDir)`).
- Add `Active() int` to the `app.Queue` interface (`Scheduler.Active()` already exists).
- Daemons started with `aetherd run` / `aetherd wake` have no tray, by design. Document it.
- Manual Windows checks add: idle expiry with the status refresh running.

## Release

Both ship by tag through `.github/workflows/release.yml`. Scripts auto-update. The daemon exe is downloaded from the release by hand (needed for the `idleMs` ping field and daemon logging; the script falls back to 14 min with an older daemon).
