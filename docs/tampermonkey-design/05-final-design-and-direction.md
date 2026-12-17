# AetherDownloader — Final Tampermonkey Design & Direction

- **Synthesized by:** Orchestrator (Neon)
- **Collaborators:** Claude Opus 5.5 ([R1](01-opus-5.5-proposal.md), [R2](03-opus-5.5-review.md)) · GPT-6.3 Astra ([R1](02-astra-6.3-proposal.md), [R2](04-astra-6.3-review.md))
- **Baseline:** MV3 Phase 3c baseline (MV3 Phase 3c complete)
- **Date:** 2026-12-15

This document records the converged product direction, architectural decisions, runtime specifications, consolidated bug audit, pre-port spike checklist, and phased roadmap for converting AetherDownloader into **two independent Tampermonkey userscripts**.

---

## 1. Product Direction & Strategy

### 1.1 Two Independent Scripts, One Archival UX

Pivoting to Tampermonkey removes both the restart-wipe problem of unsigned temporary add-ons and the MV3 Firefox/Chrome divergence tax (`browser-polyfill.js`, dual manifests, `webRequest` vs `declarativeNetRequest`). Splitting into two scripts lets each site carry only its own permissions, settings, history, and release cadence while sharing the same UX grammar:

- **`AetherDownloader for Zerochan`** (`aether-zerochan.user.js`) — **Flagship differentiator.** No other browser extension or userscript delivers browser-native Zerochan tag/listing batch archiving with naming templates and filters (`RESEARCH.md` §1).
- **`AetherDownloader for Pixiv`** (`aether-pixiv.user.js`) — **Personal archiver.** In the userscript ecosystem, drunkg00se's Pixiv Downloader and Powerful Pixiv Downloader already cover broad Pixiv power features (including MP4 ugoira). Rather than chasing feature-count parity, Aether Pixiv focuses on clean hover previews, archival folder layouts, valid `-meta.toml` sidecars, reliable mixed-format multi-page batches, animation timing preservation, and template/UX consistency with Zerochan.

### 1.2 Retiring MV3 Completely

- **Decision:** Drop the MV3 browser extension completely — **no dual build**.
- **Rationale:** Nearly every I/O boundary (`browser.runtime.sendMessage`, `browser.storage`, `browser.downloads`, `webRequest`/`rules.json`) differs between MV3 and Tampermonkey. Supporting both would permanently double the runtime × browser test matrix for a packaging format the user explicitly moved away from.
- **Transition:** Tag the final buildable extension revision as `mv3-final`. Keep MV3 files untouched until both Zerochan (T1) and Pixiv (T2) reach parity, then delete `src/background/`, `src/popup/`, `src/manifest.json`, `src/rules.json`, `src/browser-polyfill.js`, `src/icons/`, and `web-ext`.

### 1.3 Future Sites (Boorus, etc.)

- Keep the repo trivially extensible: adding a third site should only require a new folder under `src/sites/<site>/` and one entry in the build descriptor list.
- **Do not** add boorus to the roadmap or build a premature plugin registry — existing userscripts and `gallery-dl` already cover major boorus well. Only add a site if it has a real Zerochan-like gap or personal need.

### 1.4 Supported Manager Matrix

- **Target:** Desktop **Chrome/Chromium and Firefox** running **Tampermonkey ≥ 5.5** with **Download Mode: Browser API**.
- **Unsupported:** Violentmonkey (its `GM_download` does not create subfolders) and Greasemonkey. Detect handler/mode via `GM_info` at runtime and surface an actionable setup card when misconfigured.

---

## 2. Resolved Design Decisions (D1–D8)

Every major point of divergence between Round 1 proposals was resolved in Round 2; Neon's tie-breakers settle the three remaining minor deltas.

| # | Decision Area | Final Decision | Consensus / Resolution Notes |
| --- | --- | --- | --- |
| **D1** | **Build pipeline & dev workflow** | **Custom Vite 6 `build.js` + explicit per-site descriptors (no `vite-plugin-monkey`)** | 3-way consensus after R2. Single header string emitted once to `.meta.js` and prepended byte-for-byte to the single unminified IIFE `.user.js`. Two-way CI grant check via Acorn AST (fail on ungranted GM call *or* unused `@grant`). Dev workflow: separate `Dev` namespace (`@downloadURL none`); Chrome optional `@require file://` stub (pending T0 cache check), Firefox paste workflow. |
| **D2** | **Release & auto-update channel** | **Orphan, branch-protected `userscripts` branch + GitHub Releases archive** | 3-way consensus after R2. Stable raw URLs (`raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/aether-{site}.{meta,user}.js`) let Zerochan and Pixiv release independently on site tags (`zerochan-v1.0.0`, `pixiv-v1.0.0`) without re-uploading the unchanged script. Actions `concurrency:` group enforces version monotonicity, records source tag + SHA-256 in commit message, and attaches identical bytes to a GitHub Release. GreasyFork deferred as optional mirror later. |
| **D3** | **Pixiv download transport** | **Blob-first (`GM_xmlhttpRequest` → validate → `GM_download` Blob)** | 3-way consensus after R2. Validates HTTP 200, final host, nonzero size, MIME, and magic bytes (PNG/JPEG/GIF/WebP/ZIP) before saving so HTML error pages never corrupt `.png`/`.zip` files, and surfaces real HTTP 429s. Pass `Blob` directly to `GM_download` (TM ≥ 5.4.6226; object-URL fallback only if T0 fails). **Tie-breaker on concurrency:** default to **strictly 1 end-to-end** in T2 for safety; enable 1-fetch + 1-save pipelining (or user setting 1–3) if T0 shows strictly-1 is too slow. **Exit hatch:** allow direct `GM_download + headers` only for known large-archive classes if T0 shows Blob is >2× slower or fails/retains RAM *and* direct mode rejects HTML errors on both browsers. |
| **D4** | **UI isolation & thumbnail button** | **Drop Tailwind; one closed ShadowRoot on `documentElement` + single floating thumbnail button** | 3-way consensus. `HEAD` injects ~30 KB of global Tailwind Preflight + bogus utilities (`.static` from `static.zerochan.net`) into host pages. Replace with ~8 KB hand-written `:host` CSS imported via `?inline` into `<style>`. One reusable floating button avoids `<button>`-inside-`<a>`, host `position: relative` mutations, and hundreds of shadow roots. Includes bidirectional keyboard isolation (stop key events leaving our inputs/modals), closed-root hover hand-off (`relatedTarget` + 120 ms grace), capture-phase scroll hide, sticky-header hit-testing, and keyboard `D` / `F2` accessibility. |
| **D5** | **Zerochan resolution & hover preview** | **Format-aware fast transform + detail fallback; 600 px sample hover** | 3-way consensus. Order: (1) validated full static anchor → (2) recognized `s1..s4` + `.240.`/`.600.` or `/240/`/`/600/` rewrite using extension from `img[title]` → (3) on unknown pattern, missing title, or confirmed failed download (`not_succeeded`/404), one rate-limited same-origin detail lookup (`#large a`, `a.download-button`, JSON-LD) → (4) report **Original unavailable** (remove scaled-image fallback). Hover preview stays at 600 px sample; full image loads only on explicit zoom (`Z`) or download. |
| **D6** | **Language & test runner** | **Strict TypeScript (`.ts`) + Vitest (`happy-dom`)** | 3-way consensus after R2. `strict: true`, `noUncheckedIndexedAccess: true`, `tsc --noEmit` in CI. `@types/tampermonkey` restricted strictly to `src/core/gm.ts` via lint rule. Vitest natively resolves Vite's `?inline` CSS imports (Node's test runner does not). Bundle test executes the built IIFE in a fixture DOM and asserts zero global stylesheet/computed-style mutations. |
| **D7** | **History, recovery & sidecars** | **Sharded grow-only work history + separate per-job recovery manifest; Blob sidecars** | **Neon synthesis/tie-breaker:** Adopt **Opus's 256-shard grow-only `WorkRecord`** (`hist:<site>:<shard>`, no FIFO eviction cap that would drop earliest-archived artists; compact base-36 saved-output bitmask handles 40-page manga in ~50 bytes; `d: string[]` stores hashed destination folders; union merge on `GM_addValueChangeListener` prevents cross-tab lost writes; epoch bump clears history without `GM_listValues`/`GM_deleteValue`). Per-site skip defaults: **Pixiv = `work`**, **Zerochan = `folder`** (saves multi-tag Zerochan images into each tag folder; review screen discloses "N already saved elsewhere"). Keep **Astra's separate per-job recovery manifest** in T3 (fresh URLs on resume, **Unknown** state for crash-interrupted in-flight saves, manual resume only). **Sidecars:** UTF-8 Blobs; **Neon tie-breaker on conflictAction:** media always `uniquify`; `-meta.toml` and `_ugoira_frames.json` use `overwrite` *if* T0 proves both Chrome and Firefox honor it in Browser API mode, else `uniquify`. |
| **D8** | **Sequencing & Ugoira (T5)** | **Zerochan (T1) → Pixiv (T2) with core queue/HUD; T3 history/recovery; T4 Zerochan filters; T5 native WebCodecs MP4/WebM** | 3-way consensus (unless user prefers Pixiv first). Queue, pause/cancel, 429 backoff, accurate `onload` HUD, and `beforeunload` warning ship in **T1/T2** (not deferred to T3). **T5** bundles `fflate` + `mediabunny` into a Pixiv-only inline worker (main-thread chunk fallback if CSP blocks `blob:` workers), trying WebCodecs **MP4 (H.264)** then **WebM (VP9)** with explicit format disclosure and lossless **ZIP + `_ugoira_frames.json`** always available. No `ffmpeg.wasm`. GIF/APNG deferred. |

---

## 3. Repository & Build Architecture

### 3.1 Directory Layout

Single npm package (no workspaces needed for two scripts):

```text
aether-downloader/
├─ src/
│  ├─ core/
│  │  ├─ gm.ts                  # ONLY file allowed to import @types/tampermonkey or touch GM_*
│  │  ├─ settings/store.ts      # versioned GM storage, schema validation, migrations, cross-tab sync
│  │  ├─ naming/paths.ts        # template expansion + full final-path validation/truncation
│  │  ├─ net/
│  │  │  ├─ rate-limit.ts       # per-origin spacing + global HTTP 429 / Retry-After cooldown
│  │  │  └─ http.ts             # same-origin fetch helpers + GM_xmlhttpRequest Blob validator
│  │  ├─ download/
│  │  │  ├─ saver.ts            # promisified GM_download (direct + Blob), settle-once guard, error mapping
│  │  │  └─ queue.ts            # bounded scheduler, pause/cancel, partial retry, progress events
│  │  ├─ history/
│  │  │  ├─ store.ts            # T3: 256-shard grow-only WorkRecord store + export/import/epoch clear
│  │  │  └─ manifest.ts         # T3: per-job crash/reload recovery manifest (Unknown-state safe)
│  │  ├─ nav/router.ts          # window.onurlchange + fallbacks, locale stripping, mount/unmount lifecycle
│  │  ├─ meta/toml.ts           # spec-valid TOML serializer (root keys before tables)
│  │  └─ ui/
│  │     ├─ ui.css              # ~8 KB hand-written :host theme + components (imported with ?inline)
│  │     ├─ root.ts             # single closed ShadowRoot on documentElement + key-event firewall
│  │     ├─ hover.ts            # shared hover/focus controller + single floating thumbnail button
│  │     ├─ preview.ts          # hover preview engine (sync cached meta, generation guards)
│  │     ├─ fab.ts              # fixed FAB (morphs into batch HUD while running)
│  │     ├─ hud.ts              # compact progress HUD + failed/blocked drawer + partial retry
│  │     ├─ modal.ts            # schema-driven settings modal, setup/test card, batch review dialog
│  │     └─ toast.ts            # top-right non-blocking toasts (never overlaps FAB/HUD)
│  └─ sites/
│     ├─ zerochan/
│     │  ├─ meta.ts             # header descriptor (name, version, @match, @connect, explicit @grant)
│     │  ├─ settings.ts         # Zerochan-only settings schema & defaults
│     │  ├─ parse.ts            # pure HTML/JSON-LD/img[title] parsers & strict URL rewriter
│     │  ├─ collect.ts          # same-origin HTML pagination + challenge/end-reason detection
│     │  ├─ plan.ts             # work → output plan + detail-page fallback
│     │  └─ main.ts             # entry point
│     └─ pixiv/
│        ├─ meta.ts             # header descriptor
│        ├─ settings.ts         # Pixiv-only settings schema & defaults
│        ├─ routes.ts           # locale-aware route classification (artwork/user/bookmarks/search)
│        ├─ api.ts              # /ajax/illust, /pages, /ugoira_meta, /profile/all, bookmarks, search
│        ├─ collect.ts          # preserves bookmark tag/visibility & search params; "Visible only" fallback
│        ├─ plan.ts             # mixed-format page planning, TOML sidecar, ugoira zip+json
│        ├─ metadata.ts         # Pixiv → TOML field mapping
│        ├─ ugoira/             # T5: Pixiv-only fflate + WebCodecs + mediabunny worker
│        └─ main.ts             # entry point
├─ test/
│  ├─ fixtures/{zerochan,pixiv}/ # sanitized live HTML & JSON responses
│  ├─ core/*.test.ts
│  ├─ sites/*.test.ts
│  └─ bundle.test.ts            # AST grant check + runtime DOM style-leak check on built dist/*.user.js
├─ build.js                     # custom Vite 6 single-entry IIFE builder + watch/dev/meta generator
└─ docs/tampermonkey-design/
```

**Import boundaries (enforced by lint/CI):**
- `src/core/**` never imports `src/sites/**`.
- `src/sites/pixiv/**` and `src/sites/zerochan/**` never import each other.
- Only `src/core/gm.ts` may reference `GM_*` globals or `@types/tampermonkey`.

### 3.2 Userscript Metadata & Stable Identity

Freeze `@name` and `@namespace` before v1.0.0 — changing either later creates duplicate installs in Tampermonkey.

**Zerochan header (`aether-zerochan.meta.js`):**
```js
// ==UserScript==
// @name         AetherDownloader for Zerochan
// @namespace    https://github.com/WimpyWasp/aether-downloader
// @version      1.0.0
// @description  Full-resolution Zerochan downloads, tag/listing batch archiving, hover preview, and naming templates.
// @match        https://www.zerochan.net/*
// @connect      static.zerochan.net
// @grant        GM_download
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        GM_registerMenuCommand
// @grant        GM_info
// @run-at       document-idle
// @noframes
// @sandbox      DOM
// @updateURL    https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/aether-zerochan.meta.js
// @downloadURL  https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/aether-zerochan.user.js
// @supportURL   https://github.com/WimpyWasp/aether-downloader/issues
// ==/UserScript==
```

**Pixiv header (`aether-pixiv.meta.js`):** same structure with:
- `@name         AetherDownloader for Pixiv`
- `@match        https://www.pixiv.net/*`
- `@connect      i.pximg.net`
- Additional grants: `@grant GM_xmlhttpRequest`, `@grant window.onurlchange`
- Update/download URLs pointing to `aether-pixiv.{meta,user}.js`.

*(T0 checks bare-domain redirects for `zerochan.net` / `pixiv.net` and verifies `window.onurlchange` under `@sandbox DOM`.)*

### 3.3 Automated CI Bundle Gates

Every build runs `tsc --noEmit`, `vitest run`, `node build.js`, and `bundle.test.ts`, which fails if:
1. Header bytes in `.meta.js` do not match the leading header bytes of `.user.js`, or any text precedes `// ==UserScript==`.
2. Any `GM_*` / `GM.*` / `window.onurlchange` reference in the built IIFE AST (parsed with Acorn) is missing from `@grant`, **or** any declared `@grant` is unused in the bundle.
3. Any forbidden reference (`browser.`, `chrome.`, external asset, production `@require`, or cross-site host) appears in the bundle.
4. Executing the built IIFE in a `happy-dom` fixture page mutates `document.styleSheets`, injects a `<style>` outside our ShadowRoot, or alters computed styles on host headings, buttons, or images.

---

## 4. Runtime & Technical Specifications

### 4.1 Download Engine & Validation

- **Pre-flight check:** Inspect `GM_info.downloadMode` before starting a batch. If `'native'` or disabled, pause saves and open the setup card explaining Tampermonkey **Settings → Downloads → Download Mode → Browser API** and the **Whitelisted File Extensions** list (`.jpg .jpeg .png .gif .webp`, plus `.toml .json .zip` on Pixiv and later `.mp4`/`.webm`), with a one-click **Test download** button.
- **Pixiv media & ZIPs (Blob-first):**
  1. Fetch via `GM_xmlhttpRequest({ url, method: 'GET', responseType: 'blob', headers: { Referer: 'https://www.pixiv.net/' } })`.
  2. Validate HTTP `200`, exact final hostname (`i.pximg.net`), nonzero byte length, MIME type, and leading magic bytes (PNG `89 50 4E 47`, JPEG `FF D8 FF`, GIF `47 49 46 38`, WebP `RIFF…WEBP`, ZIP `50 4B 03 04`). Reject HTML or mismatched payloads before saving.
  3. Pass the `Blob` directly to `GM_download({ url: blob, name, saveAs: false, conflictAction: 'uniquify' })`. Release Blob references in `finally`.
- **Zerochan media:** Validate HTTPS, exact `static.zerochan.net` host, and matching work ID → direct `GM_download({ url, name, saveAs: false, conflictAction: 'uniquify' })`. On confirmed failure (`not_succeeded`/404) of an inferred URL, perform one rate-limited same-origin detail lookup (`/<id>`) and retry **only** if it yields a different verified full URL.
- **Sidecars (`-meta.toml`, `_ugoira_frames.json`):** Create UTF-8 `Blob` → `GM_download` with `conflictAction: 'overwrite'` (if T0 confirms both Chrome & Firefox honor `overwrite` in Browser API mode; otherwise `uniquify`).
- **Error mapping:** Distinguish `not_enabled`, `not_permitted`, `not_supported`, `not_whitelisted` (naming the exact blocked extension and offering **Retry missing files** without silently renaming `.toml` → `.txt` or dropping timing JSON), and `not_succeeded`.
- **Callback & retry discipline:** Every GM callback wrapper uses a settle-once guard and exposes `abort()`. Only `GM_download`'s `onload` counts as saved (never XHR completion). Never auto-retry an ambiguous/timed-out save or silently fall back across transports.

### 4.2 Scheduler, Backoff, History & Recovery

- **Pipeline:** `Review (freeze options & sample path) → Collect (rate-limited, explicit stop reason) → Plan (pure work → outputs) → Save (bounded queue)`.
- **Rate limits & concurrency:**
  - Metadata fetches: 1 at a time, ≥ 500 ms spacing on Pixiv and ≥ 1,000 ms on Zerochan.
  - Media saves: strictly 1 end-to-end on Pixiv (initial default; pipelining evaluated in T0), max 2 concurrent direct saves on Zerochan (≥ 500 ms between starts).
  - HTTP 429: pause all requests for that origin (including previews), honoring `Retry-After` (delta seconds or HTTP-date); otherwise jittered 5 s / 10 s / 20 s backoff (max 3 retries for transient reads), pausing for user action on persistent refusal.
- **Path validation (`src/core/naming/paths.ts`):** Validate the **entire joined relative path** (literal template segments, expanded tokens, and percent-decoded filenames) — reject/sanitize `.` and `..`, control chars, Windows reserved names (`CON`, `NUL`, `PRN`, `AUX`, `COM1`–`9`, `LPT1`–`9`), trailing dots/spaces, and total path length (truncating title while preserving work ID & file extension). Both the review dialog and `GM_download` consume the exact same rendered path.
- **In-tab control (T1/T2):** One active batch per site tab (single clicks join the same scheduler); pause stops new dispatches while letting in-flight saves settle; cancel aborts active handles and drops pending items; `beforeunload` warns while a batch is active; a confirmed Pixiv batch continues from frozen inputs across SPA navigation.
- **Dedup History (T3):**
  - 256 shards per site (`hist:<site>:<shard>`, `shard = fnv1a(workId) & 0xff`), no FIFO eviction cap (show storage size in settings, warn > 10 MB, offer JSON export/import & epoch-based Clear).
  - Each `WorkRecord`: `{ v?: string, n: number, s: string, d: string[], t: number }` (revision, planned count, base-36 saved-output bitmask, hashed normalized destination folders, last timestamp).
  - Grow-only union merge via `GM_addValueChangeListener` prevents cross-tab lost writes; debounced flushes (2 s + `pagehide`).
  - Default skip scope: **Pixiv = `work`** (flags new `uploadDate` as Updated; ignores template tweaks), **Zerochan = `folder`** (saves multi-tag images into each distinct folder; review shows "N already saved elsewhere"). Single clicks always download and record history.
- **Durable Batch Manifest (T3):** Separate per-job key storing frozen source/options/paths and per-output states (never media bytes). Checkpointed before dispatch and on settlement; crash-interrupted in-flight items become **Unknown** and require explicit confirmation before replay; URLs are re-resolved on manual resume; finished/discarded manifests are deleted.

### 4.3 UI, Shadow DOM & Accessibility

- **Single root:** `<div data-aether-root>` attached to `document.documentElement` with `attachShadow({ mode: 'closed' })`, `z-index: 2147483647`, `pointer-events: none` on the overlay container (`pointer-events: auto` only on interactive controls), `:host { all: initial }` + ported `aether-*` CSS custom properties.
- **Bidirectional keyboard isolation:**
  - When an input or modal inside our shadow root has focus, stop propagation of `keydown`/`keyup`/`keypress` at the shadow host so typing never triggers host shortcuts (e.g., Zerochan detail-page arrow navigation).
  - Global shortcut handlers (`D`, `Z`, `←`, `→`, `Space`, `Esc`) ignore editable targets, IME composition, key repeats, modifiers, and open modals.
- **Floating thumbnail button:** Shared hover/focus controller tracks one thumbnail + route generation; handles closed-root `relatedTarget` retargeting (+ 120 ms leave grace); hides on capture-phase scroll start and reshows on `pointermove`; clips/hit-tests beneath sticky headers or dialogs; locks target between `pointerdown` and `click`; supports keyboard `D` (and optional `F2` focus transfer with `Esc` return) with one `aria-live` status region.
- **Settings & entry points:** `GM_registerMenuCommand` for **Settings**, **History (Export/Import/Clear)**, and **Show Queue** (when active). Schema-driven modal renders only site-relevant fields plus live rendered output path preview. Toasts move to **top-right**; FAB/HUD live at **bottom-right**.

---

## 5. Consolidated Codebase Bug Audit (22 Verified Issues to Fix in Migration)

| # | Location | Bug / Footgun | Target Fix |
| --- | --- | --- | --- |
| 1 | `styles/input.css` via both `content.js` | ~30 KB global `<style>` with Tailwind Preflight + bogus auto-detected utilities (`.static`, `.collapse`, `.container`, `.grid`) injected into `document.head`; unlayered host CSS also overrides our utilities | Drop Tailwind; lean `?inline` CSS inside one closed ShadowRoot + runtime bundle test |
| 2 | `pixiv/content.js:314-345` | `tags`, `tags_translated`, and `description` appear *after* `[dates]`, placing them inside `[dates]` in TOML | Move root keys above first `[table]` + round-trip TOML parser test |
| 3 | `common/template.js:28-38` | `renderPath` sanitizes `{token}` values only; literal template text (`../`, Windows reserved names, trailing dots) passes through unsanitized | Validate entire final joined path (`core/naming/paths.ts`) |
| 4 | `pixiv/content.js:922-932` | SPA nav user page → artwork page leaves the previous creator's batch FAB mounted on the artwork page | Route table with strict `mount`/`unmount` teardown + generation/AbortController |
| 5 | `pixiv/content.js:608,619` | `^/users/` and `^/tags/` miss localized URLs (`/en/users/...`, `/en/tags/...`) | Strip optional `^/(en\|ja\|ko\|zh\|zh-tw)/` prefix in router |
| 6 | `pixiv/content.js:974-983` | `history.pushState` patch runs in isolated world / sandbox and never intercepts page navigations | `@grant window.onurlchange` + fallbacks; no `unsafeWindow` |
| 7 | `pixiv/content.js:205-239` | When `/pages` fails, fallback synthesizes all pages from page 0's file extension (breaks mixed PNG/JPG works) | Treat `/pages` failure as unresolved; retry metadata, never guess extensions |
| 8 | `pixiv/content.js:663,688,616` | Bookmarks hardcode `tag=&rest=show`; search drops query params/order/mode; unknown user tabs fall through to all artworks | Preserve URL query parameters; offer labeled **Visible results only** fallback; no bulk FAB on unknown tabs |
| 9 | `pixiv/content.js:136-158,197-203` | `downloadUgoira` returns early on missing metadata while `downloadArtworkById` still returns `true` | Planner returns explicit discriminated success/failure result |
| 10 | `pixiv/content.js:893` vs `preview.js:124` | `pixivAdapter.getWorkMeta` is `async`, but `preview.js` reads it synchronously (always gets a Promise) | Typed sync cached `getWorkMeta` |
| 11 | `zerochan/content.js:38-46` | Thumb→full transform keeps thumb extension (`.jpg`/`.webp`), causing 404s for `.png` originals | Parse real format from `img[title]` + detail-page fallback on failure |
| 12 | `zerochan/content.js:323,310-313` | Detail FAB omits work `id` (`{id}` token blank); `isDetailPage()` rejects JSON-LD pages without `#large` | Extract `id` from pathname; accept `#large`, `a.download-button`, or JSON-LD |
| 13 | `zerochan/content.js:160-169` | `getFullImageUrl()` falls back to scaled preview `<img>` | Remove scaled fallback; report **Original unavailable** |
| 14 | `zerochan/content.js:427` | `setupBatchFAB()` reads `zerochanMaxPages` synchronously before async settings finish loading | Synchronous `GM_getValue` load before mount + live settings subscription |
| 15 | `zerochan/content.js:388-401` | Crawl terminates silently on HTTP errors, Cloudflare challenges, or repeated pages | Classify explicit stop reasons; show last verified page + partial review |
| 16 | `common/preview.js:285-289` | Capture-phase `mouseleave` on child elements flickers/hides preview | Hide only when `relatedTarget` exits thumb & overlay host |
| 17 | `common/preview.js:315-347` | Global `keydown` steals `Space`/`←`/`→`/`D`/`Esc` while typing in host inputs | Ignore editable targets, composition, repeats, modifiers + shadow-host key firewall |
| 18 | `pixiv/content.js:987`, `zerochan/content.js:518` | Every `downloadStarted` spawns a toast even in `quiet` batch mode | Single Progress HUD replaces per-file batch toasts |
| 19 | `pixiv/content.js:739-749`, `zerochan/content.js:403-418` | "Batch done" reports dispatch, not save completion; no concurrency limit or cancellation | Bounded `DownloadQueue` settled strictly by `GM_download` `onload` |
| 20 | `pixiv/content.js:735` | `window.confirm` blocks event loop and active timers | In-shadow batch review & confirm dialog |
| 21 | `common/toast.js:17` vs `download-button.js:36` | Toasts (`bottom-5 right-5`) cover the FAB (`bottom-6 right-6`) | Toasts move to top-right |
| 22 | `pixiv/content.js:788` & `preview.js:19` | Unbounded `artworkCache` and `indexRecord` Maps; duplicate sanitizers with 100 vs 120 char caps | Bounded LRU (~200 entries) + single `core/naming/paths.ts` sanitizer |

---

## 6. T0 Compatibility Spike (Run Before Porting)

Execute on **both desktop Chrome and Firefox** with **Tampermonkey ≥ 5.5** in **Download Mode: Browser API**, and record findings in `docs/tampermonkey-design/spike-results.md`:

1. **Nested paths & restart persistence:** `GM_download` with `name: 'pixiv/a/b/x.jpg'` writes nested subdirectories on both browsers; installed userscript survives browser/PC restart.
2. **Blob input to `GM_download`:** Passing a `Blob` directly (TM ≥ 5.4.6226) saves byte-identical PNG/JPEG/ZIP and `.toml`/`.json` sidecars without needing `URL.createObjectURL`.
3. **Pixiv Blob vs direct `headers` benchmark:** Compare both routes on mixed PNG/JPEG pages, a ~20 MB original, and a 50 MB+ ugoira ZIP — record byte hashes, timing, peak tab/manager RAM, retention after 3 consecutive saves, cancellation mid-fetch/mid-save, and whether direct mode silently saves HTML error pages or strips `Referer`.
4. **Extension whitelist & `conflictAction`:** Record Tampermonkey's default whitelist, exact `onerror` payload for blocked `.toml`/`.json`/`.zip`, and whether `conflictAction: 'overwrite'` actually overwrites `-meta.toml` on both browsers.
5. **Error diagnostics:** Record exact `onerror(details)` shapes for 404, 429, and user cancellation on direct `GM_download`.
6. **Sandbox & navigation:** Verify `@sandbox DOM` + `@grant window.onurlchange` fires on Pixiv user → artwork → search SPA transitions; verify `GM_info.downloadMode` property availability; check bare-domain redirects (`pixiv.net`, `zerochan.net`).
7. **Shadow DOM & events:** Verify `attachShadow({ mode: 'closed' })` + `<style>` + key-event `stopPropagation()` at host on both sites.
8. **Dev & update mechanics:** Verify whether Chrome Tampermonkey re-reads `@require file://...` without caching on reload; verify install + version-bump update from `raw.githubusercontent.com/.../userscripts/`.
9. **Live Zerochan fixtures:** Capture sanitized HTML for a live tag listing, detail page, and paginated page (closing the `RESEARCH.md` live-verification gap); verify `img[title]` format matches actual full URL extensions.
10. **(Ahead of T5) WebCodecs & CSP:** Verify `VideoEncoder.isConfigSupported` for H.264 MP4 and VP9 WebM on both Chrome and Firefox, and whether pixiv.net CSP allows `blob:` Workers.

---

## 7. Phased Roadmap (T0–T6)

| Phase | Scope | Release Gate |
| --- | --- | --- |
| **T0 — Spike** (≤ 1 day) | Run all 10 compatibility checks on Chrome + Firefox TM and capture sanitized Zerochan/Pixiv fixtures | `spike-results.md` + `test/fixtures/` committed; transport/overwrite/dev choices locked from evidence |
| **T1 — Core + Zerochan** | Strict TS scaffold, custom `build.js`, CI grant/style-leak bundle tests, Shadow DOM UI + floating button, settings modal + setup/test card, bounded queue + pause/cancel/backoff/HUD, Zerochan port + all Zerochan bug fixes | `zerochan-v1.0.0` live on `userscripts` branch; verified install + nested saves + restart survival on Chrome & Firefox |
| **T2 — Pixiv Parity + MV3 Retirement** | Pixiv routes (locale-aware), Blob-first saver, scoped bookmarks/search collection, mixed-format `/pages`, fixed root-level TOML, ugoira ZIP+JSON, SPA-safe queue; tag `mv3-final` and delete MV3 files | `pixiv-v1.0.0` live alongside Zerochan; verified independent upgrade of one script without touching the other |
| **T3 — History & Crash Recovery** | 256-shard grow-only `WorkRecord` store (`work` on Pixiv, `folder` on Zerochan), cross-tab union merge, JSON export/import/clear, per-job recovery manifest with **Unknown**-state confirmation | Partial-failure retry saves only missing outputs; restart recovery prompts cleanly without silent duplicates |
| **T4 — Zerochan Filters** | Listing dimension filters immediately; min-favorites & include/exclude tags where data coverage is verified (opt-in identified `?json` provider only if needed) | Filter counts & unknown-coverage indicators verified against fixtures |
| **T5 — Optional Pixiv Ugoira Conversion** | Pixiv-only `fflate` + WebCodecs + `mediabunny` worker: MP4 (H.264) → WebM (VP9) → lossless ZIP + frames JSON fallback; zero impact on Zerochan bundle | 40/120/60 ms variable-delay fixture passes 220 ms total playback; unsupported-codec & cancel leave ZIP+JSON intact |
| **T6 — Polish** | Filename templates (beyond folder templates), settings import/export, optional Zerochan full-on-dwell preview setting, optional GreasyFork mirror | — |

---

## 8. Open User Choices Before Starting T0

1. **Release order:** Keep **Zerochan first (T1), Pixiv second (T2)**, or flip to **Pixiv first** if Pixiv is your primary daily driver?
2. **Zerochan multi-tag dedup:** Confirm default (`folder` scope — save an image crawled under two tags into both tag folders; Pixiv uses `work` scope so template tweaks don't re-download existing works).
3. **Listing visual marks:** Hover-only downloaded state, or do you want persistent **already-downloaded checkmarks / checkbox selection mode** on thumbnails (decides whether we add a Shadow-DOM badge layer in T3)?
4. **Ugoira conversion priority:** Keep **ZIP + frames JSON** in T2 with optional **WebCodecs MP4/WebM** in T5, or is ZIP + frames JSON sufficient on its own?
