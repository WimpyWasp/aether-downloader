# Plan: first-install feedback (v1.1)

Source: user feedback after the first Windows install. Council: Opus 5.5, GPT-6.3 Astra, Gemini 4 Neon (medium effort). Revised after council rounds 1–3 (round 3: Astra 8.5, Opus 8, Neon 8.5).

## Decisions

| Topic | Decision |
| --- | --- |
| Indicator | Bottom-center pill `[● daemon status \| action]` in the existing closed ShadowRoot; progress HUD stacked above it in the same dock |
| Versioning | One tag `vX.Y.Z` for userscripts and daemon, one GitHub Release |
| Tray | `fyne.io/systray` (pure Go on Windows, `CGO_ENABLED=0`) |
| Downloaded badges | Drawn in Aether's own ShadowRoot overlay. No marks on Pixiv's DOM, so page scripts cannot read download history. Pixiv only in v1.1 (overlay code stays generic in `src/core/ui/`) |
| Badges while asleep | Positive lookup results cached in GM storage (script-private), keyed by pairing; rendered while the daemon is asleep, revalidated when ready |
| Shipping | Phases 1, 1b and 2 ship together as `v1.1.0`. Phase 3 ships as `v1.2.0` |

## Phase 1: dock and pairing status

### Daemon: passive ping
- `IdleGate(GatePing)` reads `r.URL.Query().Get("passive") == "1"` (only for `GatePing`): admitted before ready, exactly like today, but `Life.Enter(false)`, so the idle timer is not reset. Not `GatePassive` (that returns 503 before ready).
- Test through the HTTP route: passive ping leaves the idle deadline unchanged, active ping still resets it, passive ping during cold start returns 200 with `version`/`site`. No new lifecycle-level test (`app_test.go:42` covers `Enter(false)`).

### Userscript: client (`src/core/daemon/client.ts`)
- Expose read-only `identityVerified` and an observable pairing snapshot. Notify on token/port changes even when `DaemonState` is unchanged. Sequence probes so an older probe cannot overwrite a newer result.
- `pairingChanged()` (`client.ts:127-134`) also resets `version` and `incarnation` to `null`.
- `ping({ passive })` option. Update the caller in `wake.ts:54`. Passive for: page-load check (`app.ts:137`, active today, resets idle on every Pixiv page load), `visibilitychange` (only when `!document.hidden`), pairing-card open. Active only for explicit Wake and before submitting work.
- A passive ping must not move `waking` back to `sleeping` while `waitUntilReady` is polling.
- Version gate: "known semver" = matches `^v?\d+\.\d+\.\d+$`. Skip `visibilitychange`/pairing-card refreshes only when the last seen version is known semver `< 1.1.0`. `null` and dev builds (`0.1.0-dev`, `-dirty`) are allowed. The page-load ping needs no gate (a 1.0 daemon treats `passive=1` as today's ping).
- Stale-job recovery on page load calls `GET /v1/jobs/{id}` (active route). Accept; rare.

### Userscript: dock
- `AetherApp` owns one persistent `.dock` (`position:fixed; left:50%; bottom:16px; translateX(-50%)`): daemon-status segment + optional action segment, HUD stacked above via flex. `.hud` switches from `position:fixed` to in-flow inside `.dock`.
- Action API: `setAction({ label, onClick }) → dispose`. Dispose is ownership-checked (only clears its own action) and registered immediately on route abort, so a slow teardown of an old Pixiv route (`pixiv/main.ts:74-88`, `router.ts:142-149`) cannot clear a newer route's action. Supports label updates (Zerochan changes its label on settings change, `zerochan/main.ts:148`).
- Remove `.fab` positioning, `.fab.with-hud { bottom:168px }` and `setRaised`. Port Pixiv (`pixiv/main.ts:76,101`) and Zerochan (`zerochan/main.ts:131,149`) in this phase.
- Status segment covers all 8 `DaemonState` values (`client.ts:24-32`), reusing `STATE_LABEL`: `unpaired`, `sleeping`, `waking`, `starting`, `ready`, `auth_error`, `version_mismatch`, `unreachable`. Click opens the pairing card. The status segment shows daemon state only.
- Action click stays a synchronous trusted click (gesture-bound `aether://wake`) and keeps the `isUserActivation` gate from `fab.ts:18`.
- Privacy: the action segment has fixed geometry; label changes (e.g. archived vs not) never change the clickable area, so page scripts cannot hit-test archive status.
- Narrow viewport: compact pill. Manual check: Follow, SPA navigation, zoom, both sites.

### Userscript: pairing card
- `pairedStatus()` (`modal.ts:85`, used at `:127` and `:194`) shows Not paired / Saved (unverified) / Verified / Rejected, from `identityVerified` + state. Show daemon version.
- Merge "Pair Daemon Token…" (`app.ts:133`, prompt at `:202-207`) into "Pair / wake daemon". After setting a token: `pairingChanged()` + passive ping.
- Disable Wake and Clear Token when unpaired (pairing card and Settings, `modal.ts:272`).
- Update `test/core/app.test.ts:52-65` to set the token through the pairing card; keep the synthetic-click rejection and token-secrecy assertions.

## Phase 1b: mark already-downloaded works

### Daemon: `POST /v1/works/lookup`
- Route: `SiteOnly` token, `IdleGate(GatePassive)` + `JSONOnly` (the passive group has no `JSONOnly`, `api.go:26`). Site comes only from `r.Auth.Site`. Response has no paths, no timestamps.
- Request `{ "ids": [...] }`. Check `0 < len(ids) ≤ 200` **before** deduplicating → otherwise 422. Each id validated with the site policy `ValidWorkID` → 422 on any invalid id. Oversized body → existing 413 from `JSONOnly`.
- Response `{ "works": { "<id>": { "saved": n, "total": m, "incomplete"?: true } } }`. `works` is always an object (`{}` when empty). Only ids with at least one media placement.
- `saved` = `COUNT(DISTINCT page)` over `placements` with `site=? AND work_id IN (…) AND role='media'`. Sidecars never count; `DISTINCT page` handles dupMode copy and multi-folder placements.
- `saved` counts only pages inside the current expected range `0 … total-1` (pages saved earlier beyond a shortened work do not count).
- `total` computed at query time from existing data (no new table; nothing in the daemon deletes jobs, only templates at `store.go:952`, so `works`/`outputs` are durable and all 1.0 downloads get correct totals without backfill):
  - `pageCount` from the **newest** `works` row: `works w JOIN jobs j ON j.id = w.job_id AND j.site = ?`, `ORDER BY j.created_at DESC, j.rowid DESC` (`works` has no site or timestamp column). Newest job wins, so a work whose artist removed pages can turn green again.
  - `total = max(pageCount, COUNT(DISTINCT page) of media outputs in that newest job)`; if neither exists, `total = saved`.
  - Migration `0002`: only `CREATE INDEX works_work ON works(work_id)`. `placements_work` already exists (`0001_initial.go:82`) and the `outputs` UNIQUE index covers per-job counts.
- Ugoira: `incomplete: true` only when the media placement is page 0 with a `.zip` `rel_path` (`sites.go:333-348` ties `.zip` to ugoira) and there is no `frames` placement for that work. Works for 1.0 data too.
- Bound `Pixiv.PageCount` to `0 … 500` in `sites.go`, placed before the ugoira early return (`sites.go:333`) so it cannot be bypassed.
- Tests: sidecar-only excluded; multi-folder dedupe; multi-page partial vs full; newest pageCount wins; ugoira with and without frames; shortened work with an out-of-range old page stays partial; same-second `created_at` tie-break; placements without a `works` row → `total = saved`; cross-site isolation (same work id under pixiv and zerochan; also covers admin/other-site rejection); 0/201/invalid ids → 422 (one table test); one assertion that lookup does not reset the idle timer.

### Userscript: lookup client
- `MIN_DAEMON = '1.1.0'` exported from `src/core/daemon/types.ts` next to `DAEMON_API_VERSION` (not a Vite `define`, so Vitest works).
- `peek()` on `DaemonClient`: runs only when `state === 'ready' && identityVerified`. Never wakes, never toasts, never calls `setState` itself (unlike `call()`, `client.ts:230`).
- On a peek network error: send one passive ping (cannot wake, does not reset idle) and let that ping set the state (e.g. `sleeping`). Fixes a stale "Ready" after idle exit.
- Failure handling:
  - 404 or known-semver version `< 1.1.0`: lookups off until pairing, `version` or `incarnation` changes.
  - 401: stop until pairing changes (the passive ping sets `auth_error`). 422: drop that batch and log it (selector bug), no retry.
  - Transient failure (network, 503): pause, retry with bounded backoff (e.g. 5 s → 60 s), and re-arm immediately on **any** ping that returns `ready` (hook in `ping()`/`classifyPing`), not only on a state transition.
- Persistent cache: positive results (`saved`, `total`, `incomplete`) stored in GM storage keyed by pairing (not incarnation), bounded (~20,000 ids, LRU). Rendered immediately on page load, including while the daemon is asleep; revalidated when ready. Never stored in page-visible storage.
- Batching: collect ids, debounce ~150 ms, max 200 per request. Cache per id, including negatives. `src/core/lru.ts` treats `undefined` as a miss and has no `clear()`: store negatives as `null`, add `clear()`. Bound ~5,000. Discard responses from an older cache generation, route generation or pairing.
- Invalidation: keep a per-job previous `counts.saved` map in `onJobs`. When saved increases or a job reaches done/canceled: mark the whole cache stale (stale-while-revalidate: rendered badges stay until the new response arrives; the generation only decides which responses are accepted) and re-query visible ids with a **trailing-edge** throttle (~5 s) so final updates are not dropped. Count only transitions on jobs the client already tracked (track previous `status` too), so a `since=0` replay after an incarnation change does not count. Also re-query on ready and pairing change. On `visibilitychange` (`!document.hidden`): wait for the passive ping to return `ready` before re-querying. The job poller stops when no job is active (`poll.ts:148`), so jobs finished in another tab show up via `visibilitychange`.

### Userscript: badges
- Mounted globally in `pixiv/main.ts` (like `HoverButton`), not per route: `classify()` returns `null` for home/following/discovery (`routes.ts:27-52`), where badges are still wanted.
- One `.badges` container as the **first** child of `root.layer`, so badges stack under the hover button, preview, dock, toasts and modals (`.layer` children have no z-index today).
- One pooled badge node per visible thumbnail **element** (not per work id). Skip elements below a minimum size and the main artwork container.
- Tracking:
  - `IntersectionObserver` for visible thumbnails.
  - One `MutationObserver` on `document.body` (`childList`, `subtree`, `attributeFilter: ['href']`, as `router.ts:84`), batched per rAF, filtered with `matches`/`closest(THUMB)` (`pixiv/main.ts:15`). Handles anchors that receive their `<img>` later.
  - New rAF scheduler in `src/core/ui/` for the badge overlay (HoverButton keeps its hide-on-scroll; it has no scheduler today). Geometry refresh on resize, image `load` (listener with `capture: true`, `load` does not bubble) and a `ResizeObserver`. Batch reads before writes.
  - While scrolling, hide badges (like `HoverButton.onScroll`, `hover.ts:160-164`); show again after scroll stops.
- Occlusion: clip against the nearest scroll container rect. Debounced hit-test pass (`elementsFromPoint`, skipping Aether's own host; optional-chained for happy-dom) per visible badge, hide unless the thumbnail contains the top non-Aether hit. Runs after scroll stops, on initial placement, on body-level DOM mutations (Pixiv portals popovers to `body`) and on debounced `pointerup`/`keyup`.
- Badges are `pointer-events:none` (page scripts cannot hit-test them). Bottom-left placement (hover button is top-left; Pixiv uses top-right for page count and bottom-right for the heart).
- Look: green ✓ when `saved ≥ total` and not incomplete. Amber pill shows `saved/total` inline; incomplete ugoira shows `1/1!`. No `title` tooltip (cannot fire with `pointer-events:none`).
- Artwork page: the dock **action** segment shows "✓ Archived · Download again" only when complete; "Archived 2/5 · Download" when partial or incomplete. Same geometry as the default label. Status segment stays daemon state.
- Wording: "Archived" (database record), not "on disk". Files deleted by hand still count, and the next download still skips them (same rule as `planStatus`, `store.go:434-455`).
- Settings: badges on/off, shown only on sites with badges (Pixiv). Off clears visible badges and stops `peek()`. Dimming deferred to Phase 4.

## Phase 2: release pipeline and auto-update

- Version source: `package.json` `version`. `build-userscripts.js` renders headers with `{ ...meta, version: pkg.version }`; mark `version` in `meta.ts` as overridden (comment or optional field). `d0-probe` excluded from release assets.
- `.github/workflows/release.yml` on `v*` tags, `ubuntu-latest` (free for public repos), `permissions: contents: write`, `concurrency` group without cancel. Do not set `CGO_ENABLED=0` for the job (`go test -race` needs CGO).
  1. `actions/setup-node` (24) and `actions/setup-go` (`go-version-file: daemon/go.mod`).
  2. Check tag `vX.Y.Z` == `v` + `package.json` version (strict `^v\d+\.\d+\.\d+$`).
  3. Version-order guard early (semver compare, not string): allow branch missing, tag version ≥ `userscripts` branch version. After building, before publishing: same version only with identical file content.
  4. `npm ci`, `npm run typecheck`, `npm run build:userscripts`, `AETHER_SKIP_BUILD=1 npm test`, `make daemon-test`, `make daemon-build DAEMON_VERSION=<tag>` (daemon reports `v1.1.0`; asset check expects the `v` prefix).
  5. GitHub Release: if the release for this tag exists, verify **all** expected assets are present and match the built files by SHA-256 and reuse it; if any is missing or differs, fail. Otherwise create it with both `.user.js`, `aetherd.exe`, `aetherdw.exe`, `SHA256SUMS`. Verify script `@version` equals `package.json` version (no `v`).
  6. Then update the `userscripts` branch: all four `.user.js`/`.meta.js` files in one commit (orphan branch if missing).
- Windows-only tests (`lock`, Windows `fsx` paths) not in CI; run `make daemon-test-win` locally before tagging.
- Script: strip leading `v`; non-semver = unknown, never "outdated". Known semver `< MIN_DAEMON`: dock shows "Daemon outdated" with a link to the latest release (`<a target="_blank" rel="noopener noreferrer">` with `pointer-events:auto` and `:focus-visible` styling; `ui.css:62,77-82` only cover buttons); 1b lookups and passive refreshes off.
- README: install from the raw `userscripts` URL. Current installs already carry `@updateURL`/`@downloadURL`; reinstall only if a copy lacks them or has updates disabled.
- Test: small script test for the version guard. Manual: Tampermonkey update 1.0.0 → 1.1.0 keeps the token.

## Phase 3: Windows tray (v1.2.0)

- `bootstrap.Options` gets `OnStarted(deps)` / `OnStopping()`:
  - `OnStarted` runs after `initState` succeeds and `Life.SetReady()` (`bootstrap/app.go:197`), when `Root` and `Queue` are set. It must not block (`shutdown()` waits on `initDone`).
  - `OnStopping` runs in `shutdown()` after `<-a.initDone` (`app.go:328`), only if `OnStarted` ran, before store/root close and `lock.Release()`.
- `console.RunWake` takes the hooks as a parameter. Only `aetherdw.exe` (`cmd/aetherdw/main.go:28`) passes the tray hook; `aetherd wake`/`aetherd run` stay headless and do not link `fyne.io/systray`.
- `daemon/internal/tray` (Windows build tag + no-op stub). Message loop on a goroutine with `runtime.LockOSThread`. Check before implementing whether `systray.Run` or `RunWithExternalLoop` fits a process with no other GUI loop. Shutdown: `systray.Quit()` → wait for `onExit` with a bounded timeout → continue shutdown. An atomic `stopping` flag checked at the top of `onReady` handles stop-before-ready. Status line refreshed by a 1–2 s ticker reading `Queue.Active()`, stopped on exit.
- Add `Active() int` to `app.Queue` for the status line. Status reads never call `Life.Touch()`/`Enter(true)` and never query SQLite on the tray thread.
- Menu: status line (version, ready / downloading N), Open archive folder (disabled when `archiveRoot` is empty or unavailable), Open config (falls back to the data folder if `config.toml` does not exist), Stop (`Life.RequestStop("tray")`). Launch `explorer.exe` with `exec.Command`, no `cmd /c`.
- Icon: embedded `.ico` bytes for `systray.SetIcon`. Exe file icon (`.syso`) out of scope.
- Manual Windows checks: duplicate wake shows one icon; idle exit with the menu open; Explorer restart (`TaskbarCreated`), handle or document; shutdown during startup.

## Phase 4: polish

- Thumbnail dimming via overlay veil (setting).
- Badges on Zerochan.
- Adjustments after real use.

## Tests summary

Keep: passive ping at route level; lookup scoping/counting/validation cases above; `peek()` never wakes or sets state itself, network error → exactly one passive ping; passive ping does not move `waking` to `sleeping`; out-of-order probe cannot overwrite a newer result; GM badge cache keyed by pairing; `peek()` transient recovery vs 404 sticky-off; `pairingChanged()` clears `version`/`incarnation`; release version guard. Skip: badge pixel positions, dock CSS, tray menu unit tests (manual on Windows), separate admin-token test for the lookup route.

## Risks

0. Pre-existing: `MarkSaved` upserts `ON CONFLICT(rel_path)` without updating `site`/`work_id` (`store.go:851-854`); if a template maps two works to one path, `saved` goes to the first work. Note only.

1. Status checks or lookups resetting the idle timer. Route-level tests; version gate for old daemons.
2. Badge overlay drift or badges over Pixiv popovers on virtualized grids. Observers, shared rAF scheduler, post-scroll hit-test; manual check on search, user and bookmark pages.
3. Tray lifecycle: stale icon, Explorer restart, shutdown with the menu open. Manual Windows checks.
4. First auto-update: needs `1.1.0` > `1.0.0` and working `@updateURL` in the installed copy.
