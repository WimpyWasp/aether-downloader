# Round 1 — Opus 5.5 proposal: AetherDownloader as two Tampermonkey userscripts

- **Author:** Claude Opus 5.5 (design sub-agent)
- **Round:** 1 (independent; written without reading other Round 1 proposals)
- **Date:** 2026-12-15
- **Baseline:** MV3 Phase 3c baseline (Phase 3c complete)

This proposal covers four things: where the product goes, how the repo and build should look, how each script works, and the decisions I want challenged in Round 2. Each claim about current behavior points at the code. Each claim about Tampermonkey (TM) behavior that I have not tested is marked **[spike]**. Those go into one verification spike before any port work starts (§6).

---

## 0. TL;DR — my positions

1. **Drop the MV3 extension completely. Do not keep a dual build.** Tag the last extension commit `mv3-final` and delete `src/background`, `src/popup`, `manifest.json`, `rules.json`, `browser-polyfill.js` and `web-ext` once the Zerochan and Pixiv scripts reach Phase 3c parity.
2. **Two self-contained `.user.js` bundles built from one repo with a shared `src/core/`.** Bundle core into each script at build time. **No `@require` of our own code.**
3. **Build with Vite + `vite-plugin-monkey`.** It gives us the metadata header, auto-`@grant`, `.meta.js` output and a dev-server loader. One Vite config, called once per script.
4. **Drop Tailwind.** Today it injects ~30 KB of global CSS, Preflight included, into `document.head` on pixiv.net and zerochan.net (audit in §3.4). Replace it with ~300 lines of hand-written CSS, using the existing `aether-*` tokens as CSS custom properties, inside closed Shadow DOM roots. **Never use `GM_addStyle`.**
5. **Downloads go through one core `DownloadQueue` over a promisified `GM_download`.** Pixiv uses direct `GM_download` with `headers: { Referer }` (**[spike]**). If the spike shows TM ignores that header, fall back to `GM_xmlhttpRequest` → Blob → `GM_download`. Text sidecars use `data:` URLs.
6. **Ship Zerochan first.** It is the smaller script, has no Referer problem, and is the unique part of the product (per `RESEARCH.md`, no other browser tool does Zerochan batch/tag crawl). Pixiv follows.
7. **Reframe the roadmap.** The Pixiv script becomes a "personal archiver" (hover preview, archival layout, TOML sidecars, naming templates shared with Zerochan). It stops chasing full Powerful Pixiv Downloader (PBD) parity. "MP4 ugoira" is not a gap in the userscript space: drunkg00se's GreasyFork Pixiv Downloader already does MP4 (`RESEARCH.md` §1). Phase 3d drops in priority; Phase 3e (queue, history, HUD) moves up and goes into core.
8. **Write it in TypeScript.** Almost every file changes in the port anyway (`browser.runtime.sendMessage` appears in every download path). TS gives typed GM APIs and a typed site-adapter contract for very little extra cost.
9. **Distribute from GitHub Releases**, using `releases/latest/download/<file>` for `@updateURL`/`@downloadURL`. Every release carries **both** scripts so `latest` always resolves for both (§1.5). GreasyFork is an optional later mirror.

---

## 1. Direction & product strategy

### 1.1 What the pivot changes about identity

`ROADMAP.md` says the product's differentiators are "**cross-browser support** and **first-class Zerochan support**". After the pivot:

- **Cross-browser stops being a differentiator** and becomes free. TM runs on Chrome, Firefox, Edge and Safari. All Phase 0 work (`browser-polyfill.js`, the per-browser manifest split in `build.js`, `rules.json` declarativeNetRequest vs blocking `webRequest`) becomes obsolete. That is good: it was the most browser-specific, fragile code in the repo.
- **First-class Zerochan support becomes the main differentiator.** The `RESEARCH.md` gap list item 1 ("no browser extension does Zerochan batch/tag crawl") also holds for userscripts: drunkg00se's script covers many boorus but **not Zerochan**.
- **"Unified Pixiv + Zerochan in one extension" (gap #1) is deliberately given up.** What survives is gap #2, a *shared naming-template and filter engine*. It is now shared through source code, not through one runtime. Users see two scripts with the same look, the same template syntax and the same settings UX.
- **The Pixiv script competes with userscripts, not extensions.** drunkg00se's script already has one-click, batch, by-tag and ugoira → MP4/WebM/WebP/GIF/APNG. We will not beat it on Pixiv breadth. The Pixiv script should win for *this user* on: hover preview with multi-page wheel navigation (`preview.js`), the archival folder layout (`{userName}-{userId}/{workId}-{title}`), `-meta.toml` sidecars, and template/settings parity with Zerochan.

**Proposed one-line positioning:** *"Aether Downloader — archival-quality downloaders for Zerochan and Pixiv, with hover previews and one naming system across both."* Zerochan first in the line, on purpose.

### 1.2 Drop MV3 or keep a dual build?

**Drop it.** Reasons:

1. **The user's pain decides this.** Temporary add-ons disappear on restart. A dual build keeps a target the user will not run.
2. **The two runtimes share almost no I/O code.** Every side effect in the content scripts goes through `browser.runtime.sendMessage` (`pixiv/content.js:147,154,234,349`, `zerochan/content.js:204,406`), and settings use `browser.storage` (`settings.js:32,49`). A dual build needs an adapter for every one of them, and every feature needs testing on 2 runtimes × 2 browsers. That is the Phase 0 cost again, kept forever.
3. **Nothing is lost.** Git keeps the history. A `mv3-final` tag makes the extension rebuildable in one command if a signed AMO/Chrome Web Store release ever matters.

**Sequencing:** keep `src/` (extension) building until the Zerochan script ships, delete it in the same PR that brings the Pixiv script to 3c parity, and tag `mv3-final` just before that PR. Do not run both for long.

### 1.3 How Pixiv and Zerochan diverge vs share DNA

| Concern | Shared (core) | Site-specific |
| --- | --- | --- |
| Download queue, retry, backoff, concurrency | ✅ | per-site defaults (concurrency, delays) |
| `GM_*` port (download, xhr, storage, menu) | ✅ | `@connect` hosts |
| Naming: `renderPath`, `sanitizeSegment` | ✅ (`template.js` as-is) | token sets (`{userName}` vs `{character}`) |
| Settings store + schema-driven modal | ✅ | the schema (fields, defaults) |
| Shadow DOM host, toast, FAB, HUD, confirm | ✅ | — |
| Hover preview engine | ✅ (`preview.js` + adapter) | adapter (`pixivAdapter`, `zerochanAdapter`) |
| SPA route lifecycle | ✅ (router) | route table; Zerochan is MPA and needs almost none |
| Download history / dedup | ✅ | id namespace |
| TOML sidecar writer | ✅ (serializer) | field mapping |
| Data acquisition | — | Pixiv `/ajax/*` JSON; Zerochan HTML scraping |
| Ugoira | — | Pixiv only |

Rule: **core never imports a site; sites never import each other.** Enforce it with ESLint `no-restricted-imports` so the "two independent scripts" decision holds as the code grows.

### 1.4 Hosting future site scripts (boorus)

Structure the repo so a new site is one folder plus a line in the build matrix (§2.1). **But do not plan boorus into the roadmap.** drunkg00se's script and gallery-dl already cover Danbooru, Gelbooru, yande.re, Konachan and e621. A new site earns a script only if it has a Zerochan-like gap (no good existing tool). The cheap structural hook is enough. Do not build a plugin framework.

### 1.5 Distribution & updates

- **Canonical:** GitHub Releases (the repo is public). For each script:
  - `@downloadURL https://github.com/WimpyWasp/aether-downloader/releases/latest/download/aether-zerochan.user.js`
  - `@updateURL   https://github.com/WimpyWasp/aether-downloader/releases/latest/download/aether-zerochan.meta.js`
- **Catch:** `latest/download` points to the *newest release*, not the newest release *of one script*. If we publish per-script releases (`pixiv-v2.1.0`), the other script's URLs 404 until its next release. **Fix: every release uploads all four files** (`*.user.js` + `*.meta.js` for each script). Each script keeps its **own** `@version`. An unchanged script is re-uploaded with the same version, and TM does not see that as an update. Release tag = repo version (`v2.3.0`); script versions are independent.
- **`.meta.js`** holds only the header block. TM polls it, which is cheap, and downloads `.user.js` only when `@version` goes up. `vite-plugin-monkey` emits it (`build.metaFileName`).
- **Stable identity:** TM identifies a script by `@name` + `@namespace`. Freeze them now: `@namespace https://github.com/WimpyWasp/aether-downloader`, `@name Aether Downloader — Zerochan` / `Aether Downloader — Pixiv`. Renaming later creates a duplicate install.
- **GreasyFork:** optional mirror later through its GitHub webhook sync. Its rules (no minified code; `@require` only from approved CDNs) are already met if we keep `minify: false` (as `build.js` does today) and bundle dependencies. Do not make it the primary channel: we cannot control moderation or the adult-content policy (Sleazy Fork split) there.
- **Release automation:** a GitHub Action on tag push that runs `npm ci && npm run build && npm test` and attaches `dist/*.user.js` + `dist/*.meta.js`. This replaces `make copy` (`Makefile:28`). Keep a `make copy` equivalent that copies `dist/*.user.js` to the Windows Downloads folder for drag-and-drop install from WSL.

### 1.6 Local dev workflow

- **Primary:** `vite-plugin-monkey` dev server (`npm run dev:zerochan`). It serves a loader userscript from `localhost`; install it once, and after that a page reload picks up the rebuilt code. **[spike]** The loader injects a `<script type=module>` from localhost. A strict page CSP can block this. We do not know pixiv.net's and zerochan.net's CSP today.
- **Fallback (always works):** `vite build --watch` → `dist/aether-<site>.user.js`, plus a small "dev stub" userscript with the same header and `@require file:///…/dist/aether-<site>.user.js`. This needs TM's "Allow access to file URLs" (Chrome only; Firefox extensions cannot read `file://`). On WSL, the watch build must write to a `/mnt/c/...` mirror so Windows Chrome can read it. The current Makefile already resolves `WIN_DEST` (`Makefile:13-14`).
- **Runtime guard:** at startup, if `GM_info.scriptHandler !== 'Tampermonkey'` or `GM_info.downloadMode !== 'browser'` (**[spike]**: confirm the property name), show a one-time setup card (§3.2). Violentmonkey's `GM_download` cannot write subfolders, so we support **Tampermonkey only** and say so.

### 1.7 Revised roadmap (replaces the phase table)

| Phase | Scope |
| --- | --- |
| **T0 — Spike** (≤1 day) | Prove each **[spike]** item on Chrome + Firefox TM (§6). Decides the download strategy and the dev workflow. |
| **T1 — Scaffold + Zerochan** | Repo layout, `vite-plugin-monkey`, core (GM port, queue v1, shadow UI, settings, router stub, template), Zerochan at 3a/3b parity + the bug fixes in §4. **First release.** |
| **T2 — Pixiv parity** | Pixiv at 3c parity on core; route lifecycle; `/en/` paths. Delete MV3 `src/`, tag `mv3-final`. |
| **T3 — Queue, history, HUD** (old 3e) | Pause/resume, 429 backoff, dedup history, progress HUD. In core, so both scripts get it. |
| **T4 — Zerochan filters** (gap #6) | min favorites, include/exclude tags, dimensions. A unique differentiator, so before ugoira. |
| **T5 — Ugoira conversion** (old 3d) | WebCodecs WebM/MP4 + GIF, Pixiv only (§3.5). |
| **T6 — Polish** | Filename templates (not only folder), settings import/export, GreasyFork mirror. |

---

## 2. Architecture & build system

### 2.1 Repo layout

One npm package, no workspaces (two consumers do not need monorepo tooling):

```
aether-downloader/
├─ src/
│  ├─ core/
│  │  ├─ gm.ts                 # typed port over GM_* — the only file that touches GM globals
│  │  ├─ download/
│  │  │  ├─ queue.ts           # DownloadQueue: concurrency, retry, pause, events
│  │  │  ├─ gm-download.ts     # promisified GM_download (+ abort, timeout, error mapping)
│  │  │  └─ text.ts            # saveText via data: URL
│  │  ├─ net/
│  │  │  ├─ rate-limit.ts      # token bucket + 429/Retry-After cooldown
│  │  │  └─ http.ts            # fetchJson / fetchDoc (same-origin) + gmXhrBlob (cross-origin)
│  │  ├─ ui/
│  │  │  ├─ shadow.ts          # one closed shadow root per script + mini-hosts for thumb buttons
│  │  │  ├─ theme.css          # tokens ported from input.css @theme, hand-written components
│  │  │  ├─ toast.ts  fab.ts  hud.ts  confirm.ts  settings-modal.ts
│  │  ├─ preview/preview.ts    # today's preview.js, adapter contract typed
│  │  ├─ nav/router.ts         # urlchange → route match → mount/unmount lifecycle
│  │  ├─ naming/template.ts    # today's template.js unchanged + sanitize
│  │  ├─ settings/store.ts     # GM_getValue/SetValue + schema + migrations + change listener
│  │  ├─ history/store.ts      # sharded downloaded-id sets
│  │  └─ meta/toml.ts          # serializer lifted out of pixiv/content.js
│  └─ sites/
│     ├─ zerochan/  main.ts  meta.ts(header)  settings.ts  parse.ts  routes/{listing,detail}.ts
│     └─ pixiv/     main.ts  meta.ts  settings.ts  api.ts  routes/{artwork,user,bookmarks,search}.ts  ugoira/
├─ test/  fixtures/{zerochan,pixiv}/  *.test.ts
├─ vite.config.ts             # SCRIPT=zerochan|pixiv selects entry + header
└─ docs/tampermonkey-design/
```

### 2.2 Shared core: bundle, not `@require`

`@require` of our own core library is a bad trade:

- **Version skew.** TM caches `@require` until the *requiring* script updates. A core fix would not reach users until each site script bumps anyway, so the separate artifact gains nothing.
- **Independence.** The user chose two scripts so each stands alone. A shared runtime dependency brings the coupling back.
- **Policy.** GreasyFork allows `@require` only from approved CDNs.
- **Cost of bundling is trivial.** Core is a few KB per script. Rollup tree-shakes what a site does not use (for example, Zerochan has no ugoira code).

The same applies to third-party libraries (fflate, the muxer): **bundle them.** Pin and review them through `package-lock.json`, not through a CDN URL.

### 2.3 Build pipeline

**`vite-plugin-monkey`** over extending the hand-rolled `build.js`:

- It generates the `// ==UserScript==` header from a typed object (`src/sites/<site>/meta.ts`), so there is no hand-written header to drift.
- With `autoGrant` it scans the bundle for `GM_*` usage and writes `@grant` lines. A forgotten grant is a silent runtime failure in TM, so this catches a real bug class.
- It emits `.meta.js`, has the dev-server loader (§1.6), and provides typed GM imports (`import { GM_download } from '$'`).
- `build.js` today exists to assemble MV3 trees (manifests, icons, popup HTML, `rules.json`). None of that survives, so there is nothing worth keeping.

Configuration: one `vite.config.ts` that reads `process.env.SCRIPT`. `npm run build` runs `vite build` twice (`SCRIPT=zerochan`, `SCRIPT=pixiv`). Output: `dist/aether-zerochan.{user,meta}.js` and `dist/aether-pixiv.{user,meta}.js`. Keep `build.minify: false` (readability, GreasyFork rules, easy debugging in TM's editor).

**[spike]** Confirm the current `vite-plugin-monkey` major supports Vite 6/7 and `?inline` CSS without auto-injecting it. If it fights us on CSS, use `cssSideEffects`/`externalGlobals` options, or drop the plugin and add a ~60-line Rollup plugin that writes the header + `.meta.js` (Round 2 debate D2).

### 2.4 CSS strategy — audit of today, then the fix

**What happens today.** I built `HEAD` in a scratch copy (`node build.js`, Tailwind 4.3.0) and read the output:

- `pixiv/content.js` and `zerochan/content.js` both `import '../../styles/input.css'`. Vite's IIFE build with `inlineDynamicImports` inlines the compiled CSS into each content bundle and runs `document.createElement("style") … document.head.appendChild(__vite_style__)` (`dist/firefox/content/pixiv.js:3–1493`). So the `build.js` comment ("injected into the page at runtime") is accurate, but the consequences are not documented anywhere.
- That style is **~30 KB, the same in both bundles**, and it contains:
  - **The full Preflight** in `@layer base`: `img, svg, video, canvas … { display:block; vertical-align:middle }`, `h1…h6 { font-size:inherit; font-weight:inherit }`, `ol, ul, menu { list-style:none }`, `button, input … { font:inherit }` etc. These are written into **pixiv.net and zerochan.net's own document**.
  - **Utilities generated from words found anywhere in the project**, because Tailwind v4 auto-detects sources. Examples: `.static { position: static }` (from the string `static.zerochan.net`), `.collapse { visibility: collapse }`, `.container { width:100% }`, `.grid`, `.block`, `.inline`, `.filter`, `.fixed`. Popup-only classes (`bg-gray-950`, `from-aether-300`, …) also ship into both content scripts.
- **The leak goes both ways.** Our rules are in cascade layers, and unlayered author CSS beats layered CSS whatever the specificity. So (a) any host element with a class like `static`/`collapse`/`grid` that the host does not style itself gets our rule, Preflight resets reach host elements the host leaves to UA defaults (Zerochan's classic CSS is the likely victim), and (b) any unlayered host rule such as `button { … }` or `div { … }` overrides our FAB/toast utilities. That last part explains why the thumbnail buttons (`pixiv/content.js:512`, `zerochan/content.js:264`) were already written with inline `style.cssText` and not Tailwind classes.

**Target design:**

1. **No global styles, ever.** No `GM_addStyle`, no `document.head` `<style>`. A build-time test (§2.6) fails if a built `.user.js` contains `document.head.appendChild` with a style element or the Preflight marker `*, ::after, ::before`.
2. **One overlay host per script:** `<div data-aether-root>` attached to `document.documentElement` (not `body`: Pixiv's React owns `body` subtrees), with `attachShadow({ mode: 'closed' })`. The FAB, toasts, HUD, preview, confirm dialog and settings modal all render in it. `:host { all: initial }` stops inherited host styles (font, color, line-height) from reaching us.
3. **Thumbnail buttons** have to sit inside host markup (over each thumbnail `<a>`). Each one is a tiny `<span>` host with its own closed shadow root and a short `<style>`. Use plain elements, **not** custom elements: `customElements` is `null` in Firefox content-script contexts and may be in the TM sandbox (**[spike]**).
4. **Styles go in as `<style>` text inside each shadow root**, imported with `import css from './theme.css?inline'`. Avoid `adoptedStyleSheets` from the sandbox: Firefox's Xray wrappers make constructed stylesheets from content-script compartments unreliable (**[spike]**; `<style>` always works).
5. **Drop Tailwind.** Tailwind v4 inside shadow roots has a known problem: its `@property` registrations (the `@layer properties` block, ~70 lines of `--tw-*` defaults) do not apply inside shadow DOM. Shadows, gradients, transforms and borders then quietly break unless we re-declare the defaults on `:host`. The overlay UI is about eight components. Port the `@theme` tokens from `input.css` (aether-50…900, surface-glass, accents, shadows, keyframes) to `:host` custom properties and write the component CSS by hand. Expected size: ~8 KB per script instead of 30 KB. (Round 2 debate D1.)

### 2.5 Language: TypeScript

Use **TypeScript, `strict`**, compiled by Vite (esbuild). There is no separate `tsc` emit; run `tsc --noEmit` in CI. Reasons:

- The code is already JSDoc-typed (`PreviewAdapter` typedef, `preview.js:9-16`), so the jump is small. The port rewrites every I/O call site anyway.
- A typed `SiteAdapter`/`PreviewAdapter` contract would have caught the existing bug where Pixiv's `getWorkMeta` is `async` but `preview.js:124` reads it synchronously (§4, bug 8).
- `vite-plugin-monkey` ships GM API types.

Acceptable alternative if Round 2 resists: keep `.js` with `// @ts-check` + `checkJs` + `tsc --noEmit`. Not acceptable: untyped JS with no checker.

### 2.6 Testability

- **Split pure logic from effects.** Parsers (`zerochan/parse.ts`: `thumbToFullUrl`, `collectThumbnails(doc)`, `extractCharacterName(doc)`; Pixiv `api.ts` response mappers), `renderPath`, the TOML serializer, the queue state machine and the rate limiter are all pure or clock-injectable.
- **GM is a port.** All GM access goes through `core/gm.ts`. Tests inject a fake `gm` that records downloads, so a "batch on listing page X" test can assert the exact `{url, name}` list.
- **Fixtures.** `example-pages/` exists but is git-ignored and empty. Save sanitized HTML of a Zerochan tag listing, a detail page and a multi-page tag, plus JSON of Pixiv `/ajax/illust/:id`, `/pages`, `/ugoira_meta`, `/user/:id/profile/all`, `/bookmarks`, `/search` responses into `test/fixtures/`. Strip cookies and user-identifying fields. This also closes the `ROADMAP.md` caveat that Zerochan selectors were "source-verified, not page-verified".
- **Tooling:** Vitest + `happy-dom`. Plus a **bundle test** that runs after build: header present, `@grant` list matches expectations, no global-style injection, no `browser.`/`chrome.` references.
- **Manual smoke checklist** per release (Chrome + Firefox): single download, multi-page, ugoira, batch of 3 pages, SPA nav user→artwork→search, settings change in another tab.

---

## 3. Technical design — how each script works

### 3.1 Download engine

**Today:** content script → `runtime.sendMessage({action:'download'})` → service worker → `downloads.download({conflictAction:'uniquify'})`. Referer comes from blocking `webRequest` (Firefox, `service-worker.js:54`) or DNR (`rules.json`). The call is fire-and-forget. The content script only hears "started" (`service-worker.js:76`), never "finished" or "failed later".

**Target — `core/download/gm-download.ts`:**

```ts
function gmDownload(job: { url: string; name: string; headers?: Record<string,string>; timeoutMs?: number })
  : { done: Promise<void>; abort(): void }
// wraps GM_download({ url, name, headers, saveAs:false, conflictAction:'uniquify',
//                     onload, onerror, ontimeout }) — rejects with a typed DownloadError
```

- **Pixiv originals (`i.pximg.net`) — strategy A (default if the spike passes):** `GM_download({ url, name, headers: { Referer: 'https://www.pixiv.net/' } })`. TM documents `headers` for `GM_download`. **[spike]** Confirm that Browser-API mode applies it (TM may apply it through its own request rewriting or pass it to `downloads.download`). This is the zero-copy path: the browser streams to disk and no Blob lives in tab memory.
- **Strategy B (fallback, and required for ugoira conversion):** `GM_xmlhttpRequest({ responseType:'blob', headers:{Referer}, url })` (needs `@connect i.pximg.net`) → `URL.createObjectURL(blob)` → `GM_download({ url: objectUrl, name })` → revoke in `onload`/`onerror`/`ontimeout`, with a 60 s safety revoke. **[spike]** Confirm TM's Browser-API mode accepts sandbox-created `blob:` URLs on both browsers. Cost: the whole file is buffered in the tab; with concurrency 3 and big originals that is tens of MB at a time. Acceptable for a fallback, not as the default.
- **Zerochan (`static.zerochan.net`):** strategy A without headers. `RESEARCH.md` §2 says no Referer is needed.
- **Text sidecars (`-meta.toml`, `_ugoira_frames.json`):** keep the current design decision (`service-worker.js:116-120`): `data:text/plain;charset=utf-8,…` URL → `GM_download`. No Blob, no revoke race. Sidecars are KB-sized, well under any data-URL limit.
- **Hover preview needs no help.** The preview `<img>` loads `i.pximg.net` from a pixiv.net document, so the browser sends `Referer: https://www.pixiv.net/` by itself (the page's own thumbnails depend on this). The DNR rule's `image` resource type in `rules.json` was never needed for previews. Only downloads need the header.
- **Extension whitelist.** In Browser-API mode TM rejects a file whose extension is not in "Whitelisted File Extensions" (`onerror` with `error: 'not_whitelisted'`). We write `.jpg .png .gif .webp .zip .toml .json`. I could not confirm TM's default list (the FAQ says to check it in settings). **[spike]** Record the default. Expect at least `.toml` (and maybe `.json`/`.zip`) to need adding. Do not rename `.toml` to `.txt` to dodge this: the sidecars are meant to be machine-readable.
- **Error mapping → user-facing text:** `not_whitelisted` → "Add `.toml` to Tampermonkey → Settings → Downloads → Whitelisted File Extensions". `not_enabled`/`not_permitted` → "Set Download Mode: Browser API". `not_succeeded` → retry with backoff. `xhr_failed` (strategy B) → check the HTTP status.
- **`conflictAction`:** use `'uniquify'` (the current behavior, `service-worker.js:38`). Accepted caveat: a re-download makes `name (1).jpg`. The main defense is the history store (§3.4) skipping already-downloaded works in batches. The sidecar also previously used `'overwrite'` (`service-worker.js:126`). Now it will also uniquify, so **write the sidecar only when the work is not already in history**.

### 3.2 Settings & UI

- **Storage:** each script owns its own TM storage (TM isolates `GM_setValue` per script), which naturally removes cross-site clutter. One key, `settings`, holds `{ schemaVersion: 1, …fields }` with a `migrate()` chain. Field names lose the site prefix: `subfolder`, `folderTemplate`, `maxPages`, `previewEnabled`, `previewDelay`, `previewMaxHeight`, `previewMaxWidth`. New fields: `concurrency`, `skipDownloaded`, `saveMetadata`, `ugoiraFormat` (Pixiv).
- **Live sync:** `GM_addValueChangeListener('settings', (_, __, next, remote) => …)` replaces `storage.onChanged` (`settings.js:49`). A change saved in one tab applies in every open tab, and core keeps the same `getSettings()` / `onSettingsChange()` API so call sites change little.
- **Entry points:** `GM_registerMenuCommand` → "⚙ Settings", "🕘 Download history (export / import / clear)", "⏸ Pause / ▶ Resume queue" (only while a batch runs). The popup is gone. No permanent gear button on the page: the TM menu is the entry point, and the HUD shows a gear only while a batch is active.
- **Settings modal:** rendered in the overlay shadow root from a **schema** (`{ key, label, type: 'text'|'number'|'bool'|'template', min, max, default, help }`). Both scripts use the same renderer. Template fields show a live preview line ("→ `pixiv/Foo-123/456-Title/456_p0.png`") rendered with `renderPath` against sample context. That makes the token list self-explaining.
- **First-run setup card:** shown once (and again if the Download Mode check fails). It lists the 2 TM settings with exact paths and has a **"Test download"** button that saves `<subfolder>/.aether-selftest.toml`. One click checks both the subfolder and the whitelist.
- **Replace `window.confirm`** (`pixiv/content.js:735`) with an in-shadow confirm dialog. Native `confirm` blocks the event loop, including in-flight queue timers.
- **Toasts vs FAB:** today both sit in the same bottom-right corner (`toast.js:17` `bottom-5 right-5`, `download-button.js:36` `bottom-6 right-6`), so toasts cover the FAB. Toasts move to the top-right. While a batch runs the HUD takes the bottom-right, and the FAB turns into the HUD.

### 3.3 Sandbox & SPA navigation

- **We need the sandbox:** any `@grant` other than `none` puts the script in TM's isolated context. Page JS cannot see our objects. We cannot see page JS globals without `unsafeWindow`, and we never need it: Pixiv data comes from `meta-preload-data` (DOM) and same-origin `/ajax/*` `fetch` with cookies, both of which work from the sandbox.
- **Today's `history.pushState` patch (`pixiv/content.js:974-983`) is effectively dead.** It replaces `pushState` on the content-script view of `history`. The page's router calls the page's own `pushState`, which is not patched (MV3 isolated world / Firefox Xray). SPA navigation is only noticed because the 200 ms-debounced MutationObserver calls `handleNavigation()` on every DOM change (`pixiv/content.js:963-968`). It works by accident and costs a URL check per mutation batch.
- **Target — `core/nav/router.ts`:**
  1. Primary: `@grant window.onurlchange` and `window.addEventListener('urlchange', …)`. TM's documented SPA hook; it also fires on `pushState` hash changes.
  2. Fallback when `window.onurlchange !== null` (other managers / regressions): the Navigation API `navigation.addEventListener('navigatesuccess', …)` if present, else a low-frequency URL poll (500 ms). **No `unsafeWindow.history` patching.**
  3. **A route table with lifecycle:** `{ match: (url) => params | null, mount(ctx) → unmount }`. On every URL change the router unmounts the previous route's features, then mounts the new one. This removes a class of stale-UI bugs (bug 3 in §4) and replaces the ad-hoc `getElementById(...).remove()` calls (`pixiv/content.js:927-930`).
  4. Thumbnail-button injection stays on a debounced MutationObserver (infinite scroll needs it), but separate from route detection.
- **Path normalization:** strip an optional locale prefix `^/(en|ja|ko|zh|zh-tw)/` before route matching (bug 4).
- **Zerochan** is a classic MPA: the router mostly sees one route per page load. The same API keeps both scripts consistent.
- `@noframes` on both. `@run-at document-idle`. Pixiv's React mounts late, so artwork-page mounting keeps an awaited "wait for element" helper with a timeout. That replaces `fabRetryCount` (`pixiv/content.js:356-358, 573-577`).

### 3.4 Batch engine (Phase 3d/3e fit)

A three-stage pipeline in core, the same for both sites:

```
Collect (site)        →  Resolve (site)               →  Download (core)
ids from API/HTML        id → [{url, name, headers}]      DownloadQueue (concurrency N)
rate-limited fetch       + sidecar jobs                   retry, backoff, pause, history
```

- **`RateLimiter`** for *metadata/API requests* (Pixiv `/ajax/*`, Zerochan listing pages): token bucket (Pixiv default 2 req/s, Zerochan 1 req/s, below its ~60 req/min API guidance) plus a **global cooldown on 429**. Honor `Retry-After` when present, otherwise exponential backoff 5 s → 10 s → 20 s → 60 s cap with ±20 % jitter. **This is where 429 handling matters.** We see the status code on `fetch`. In Browser-API mode a failed `GM_download` usually reports only `not_succeeded` with no HTTP status (**[spike]**: check what `details` holds), so download failures get generic retry (3 attempts, backoff) and not 429-specific logic.
- **`DownloadQueue`:** job states `queued → running → done | failed | skipped`. Concurrency from settings (default Pixiv 3, Zerochan 2). `pause()` stops dispatching (in-flight jobs finish). `cancel()` calls `abort()` on in-flight `GM_download` handles. Emits events for the HUD. **A work counts as done only when all its files succeed.** Only then is it written to history. This fixes today's "Batch done: N works queued" message, which reports dispatch and not completion (`pixiv/content.js:749`).
- **Progress HUD** (bottom-right, shadow DOM): `works 37/120 · files 88/240 · 2 failed · ⏸ ✕`. A failed-items drawer has "retry failed" and "copy failed URLs". It **replaces per-file toasts**. Today every `downloadStarted` message produces a toast even in `quiet` batch mode (`pixiv/content.js:987-994`, `zerochan/content.js:518-525`), so a 100-work batch shows hundreds of toasts.
- **Dedup history (`core/history/store.ts`):** downloaded work IDs per site in GM storage, **sharded** into 256 keys (`hist:<id mod 256>`, each a compact sorted base-36 string). TM rewrites the whole value on every `GM_setValue`, and a single key with 50k IDs would make each write expensive. Why GM storage and not IndexedDB: the sandbox's IndexedDB is the *site's* origin storage, so it is visible to pixiv.net's JS and cleared when site data is cleared. GM storage lives in the extension. Behavior: `skipDownloaded` defaults to **on for batches**, and a **single-click download always downloads** (explicit intent). Export/import as JSON through the menu. Can be seeded later from an existing folder listing (out of scope).
- **Resumable batches (stretch, T3b):** keep the pending job list under `batch:current`. On next load, offer "Resume batch (42 works left)". While a batch runs, a `beforeunload` prompt warns that closing the tab stops it. The queue lives in the tab: there is no background worker in the userscript model.
- **Cross-tab:** no lock in v1. Two tabs crawling the same source get mostly deduped by history at resolve time. Revisit only if it causes trouble.
- **Memory:** bound `artworkCache` (`pixiv/content.js:788`, today an unbounded `Map` that keeps every artwork body during a batch) to an LRU of ~200.

**Zerochan data source & live-site resilience:**

- **Primary: same-origin HTML scraping** (current approach, `zerochan/content.js:382-421`). It inherits the user's cookies and Cloudflare clearance, needs no API User-Agent, and matches what the user sees.
- **Fix the extension guess:** `thumbToFullUrl` keeps the thumbnail's extension, but originals are often `.png` while thumbnails are `.jpg`/`.webp` → 404 (imgbrd-grabber issue #3025, cited in `RESEARCH.md`). The listing `<img title="2649x3808 3301 KB png">` already gives the real format, and `getWorkMeta` (`zerochan/content.js:477-493`) parses it. **Use that format to set the extension.**
- **Fallback on download failure:** fetch the detail page `/<id>` (rate-limited) and read `#large a` / `a.download-button` / JSON-LD `contentUrl` (the logic in `getFullImageUrl`, made doc-parameterized).
- **`?json`:** an opt-in setting only. It needs a descriptive User-Agent (only possible through `GM_xmlhttpRequest` + `@connect www.zerochan.net`) and has a ~60 req/min limit. Good for the T4 filters (favorites, tags, dimensions) if HTML lacks them; not as the main path.
- **Cloudflare detection:** if a fetched listing page has challenge markers (`cf-chl`, `<title>Just a moment`), stop the crawl, keep what was collected, and tell the user to open the page in the tab once. Today this case just ends the crawl silently (`if (!res.ok) break;` / zero items).

### 3.5 Ugoira in a userscript (T5)

- **Default stays the same:** zip + `_ugoira_frames.json` (frames + delays), as today (`pixiv/content.js:136-161`). This is lossless, and gallery-dl/ffmpeg can convert it offline.
- **Conversion, opt-in via `ugoiraFormat: 'zip' | 'webm' | 'mp4' | 'gif'`:** fetch the zip by strategy B (needs bytes) → **fflate** unzip → decode frames with `createImageBitmap` → encode:
  - **WebM/MP4: WebCodecs `VideoEncoder` + `mediabunny` (successor of mp4-muxer/webm-muxer)**, honoring per-frame delays as timestamps. No ffmpeg.wasm: it is ~30 MB and its threaded build needs `SharedArrayBuffer` (COOP/COEP), which pixiv.net does not grant. **[spike]** Firefox WebCodecs **H.264 encode** support. If it is missing, offer WebM (VP9/VP8) on Firefox and hide MP4.
  - **GIF: `gifenc`** (small, quantizes in JS). Encode in a Worker created from a `blob:` URL if the page CSP allows it (**[spike]**), else on the main thread in yielding chunks.
  - APNG/WebP: later, only on request.
- **Bundle vs `@require`:** bundle (§2.2). fflate is a few KB. mediabunny tree-shakes to the codecs we use. Expected Pixiv bundle is ≤ 250 KB unminified, which TM handles easily. Zerochan pays nothing.
- **Why lower priority than T3/T4:** MP4 ugoira was framed as "the gap vs PBD", but in the userscript space drunkg00se already ships it. It is nice to have for the user, not a differentiator.

---

## 4. Existing bugs & footguns to fix during migration

| # | Where | Problem | Fix in the port |
| --- | --- | --- | --- |
| 1 | `styles/input.css` via `pixiv`/`zerochan` `content.js:5/15` | ~30 KB global `<style>` with Preflight and auto-detected utilities (`.static`, `.collapse`, `.container`, `.grid`…) injected into host `document.head`; host unlayered CSS also overrides our layered utilities | Shadow DOM + hand CSS, bundle test (§2.4) |
| 2 | both content bundles | The same CSS shipped twice, including popup-only classes | Gone with #1 |
| 3 | `pixiv/content.js:922-932` | SPA nav user page → artwork page leaves the **batch "Download all works" FAB** (same `aether-download-fab` id) on the artwork page. The removal only runs in the non-artwork branch. Clicking it batch-downloads the previous user. | Router mount/unmount (§3.3) |
| 4 | `pixiv/content.js:608,619` | `getBatchSource` anchors `^/users/` and `^/tags/`, so locale URLs (`/en/users/123`, `/en/tags/…`) get no batch FAB | Strip locale prefix in router |
| 5 | `pixiv/content.js:974-983` | `history.pushState` patch never sees page navigations (isolated world) | `urlchange` (§3.3) |
| 6 | `pixiv/content.js:987`, `zerochan/content.js:518` | A toast for every file started, including `quiet` batches | HUD (§3.4) |
| 7 | `pixiv/content.js:739-749`, `zerochan/content.js:403-418` | "Batch done" means dispatched; failures invisible; no concurrency limit (only a fixed sleep) | `DownloadQueue` with completion tracking |
| 8 | `pixiv/content.js:893` vs `preview.js:124` | Pixiv `getWorkMeta` is `async`, preview reads it sync → a Promise; the dimension pre-display never works on Pixiv | Typed adapter; make it sync (cache lookup) |
| 9 | `preview.js:315-347` | Global `keydown` takes Space/←/→/D/Esc whenever a preview is visible, including while typing in Pixiv's search box | Ignore when `event.target` is editable; require the cursor over thumb/preview |
| 10 | `preview.js:285-289` | Capture-phase `mouseleave` on *any* descendant of a thumb calls `hidePreview()` → likely flicker when the cursor moves between child elements of one thumbnail | Hide only when `relatedTarget` is outside the thumb (and outside the preview) |
| 11 | `zerochan/content.js:323` | Detail-page FAB calls `downloadZerochanImage(imageUrl)` with no id → `{id}` template token empty on detail pages | Pass the id from the pathname |
| 12 | `zerochan/content.js:38-46` | Thumb→full keeps the thumb extension → 404 when the original is `.png` | Use the `img[title]` format, detail-page fallback (§3.4) |
| 13 | `pixiv/content.js:735` | `window.confirm` blocks the event loop | Shadow-DOM confirm |
| 14 | `pixiv/content.js:788` | Unbounded `artworkCache` grows during big batches | LRU |
| 15 | `toast.js:17` vs `download-button.js:36` | Toasts sit on top of the FAB | Toasts move to top-right |
| 16 | `service-worker.js:107-129` | `saveText` returns `true` without calling `sendResponse` (Chrome "port closed" warning) | Goes away with the SW |
| 17 | `pixiv/content.js:64-70` + `template.js:13-20` | Two sanitizers with different length caps (100 vs 120) run in sequence | One `sanitizeSegment` in core; also cap total path length (Windows MAX_PATH) |

---

## 5. Example headers

```js
// ==UserScript==
// @name         Aether Downloader — Zerochan
// @namespace    https://github.com/WimpyWasp/aether-downloader
// @version      2.0.0
// @description  Full-resolution Zerochan downloads, tag/listing batch crawl, hover preview, naming templates.
// @match        https://www.zerochan.net/*
// @connect      static.zerochan.net
// @grant        GM_download
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @grant        GM_info
// @run-at       document-idle
// @noframes
// @updateURL    https://github.com/WimpyWasp/aether-downloader/releases/latest/download/aether-zerochan.meta.js
// @downloadURL  https://github.com/WimpyWasp/aether-downloader/releases/latest/download/aether-zerochan.user.js
// @supportURL   https://github.com/WimpyWasp/aether-downloader/issues
// ==/UserScript==
```

The Pixiv header is the same shape, with `@match https://www.pixiv.net/*`, `@connect i.pximg.net`, plus `@grant GM_xmlhttpRequest` (strategy B / ugoira) and `@grant window.onurlchange`. In practice `vite-plugin-monkey`'s `autoGrant` writes the grant lines. These are the expected result, not hand-maintained text.

---

## 6. T0 spike — what must be proven before porting

Run each check on **Chrome + Firefox**, current Tampermonkey, Download Mode: Browser API.

1. `GM_download` with `name: 'pixiv/a/b/x.jpg'` creates subfolders.
2. `GM_download` to an `i.pximg.net` original with `headers: { Referer }` → 200 (not 403). **Decides strategy A vs B.**
3. A `blob:` URL created in the sandbox is accepted by `GM_download` (strategy B, ugoira).
4. A `data:` URL `.toml` downloads. Record the **default whitelist** and what `onerror` reports for a non-whitelisted extension.
5. What `onerror(details)` holds for a 404 / 429 original (is there an HTTP status?).
6. `@grant window.onurlchange` fires on Pixiv user → artwork → search navigation.
7. `attachShadow({mode:'closed'})` + `<style>` from the sandbox renders correctly. `customElements` availability.
8. The `vite-plugin-monkey` dev loader works on pixiv.net and zerochan.net (CSP), or we fall back to the `@require file://` stub.
9. `GM_info` exposes the download mode (for the setup-card check).
10. (For T5) Firefox WebCodecs H.264 `VideoEncoder.isConfigSupported`; `blob:` Worker allowed by pixiv.net CSP.

Results go into `docs/tampermonkey-design/` as a short `spike-results.md`, so the later rounds work from evidence.

---

## 7. Open debates for Round 2

I want Astra 6.3 and Neon to push back on these specifically:

**D1 — Drop Tailwind entirely vs keep it inside Shadow DOM.**
My position: drop it. The overlay UI is ~8 components; Tailwind v4's `@property` registrations do not apply in shadow roots; auto source detection already produced junk utilities (`.static` from `static.zerochan.net`). The opposing case: keep `@import "tailwindcss/theme.css"` + `utilities.css` (no Preflight) with `source(none)` + explicit `@source "src/core/ui"`, compile to `?inline`, and re-declare the `--tw-*` defaults on `:host`. That keeps utility ergonomics for a larger future UI (settings modal, HUD, history browser). Is the settings modal big enough to change the answer?

**D2 — `vite-plugin-monkey` vs a ~60-line custom Rollup plugin.**
The plugin gives autoGrant, `.meta.js`, a dev loader and GM types, but it is a third-party dependency on the build's critical path with its own CSS-injection opinions. A small custom plugin is fully understood but loses the dev loader. Which matters more for a two-script, one-maintainer repo?

**D3 — Pixiv default download path: direct `GM_download` + `headers` (A) vs always `GM_xmlhttpRequest` → Blob → `GM_download` (B).**
A is zero-copy but depends on TM honoring `Referer` in Browser-API mode on both browsers. B always works for headers but buffers every file in tab memory and adds a revoke lifecycle. Should we standardize on B for one code path even if A passes the spike? And should failure detection (B gives HTTP status) beat memory cost?

**D4 — Zerochan-first sequencing and the Pixiv scope cut.**
I propose shipping Zerochan first and explicitly *not* chasing PBD parity on Pixiv (ugoira conversion drops below Zerochan filters). Challenge it if the user's real daily use is mostly Pixiv. Then T2 should come first, and the "personal archiver" framing may undersell what they want.

**D5 — Download history storage: sharded GM storage vs IndexedDB vs none.**
Sharded `GM_setValue` keeps history outside the site's origin and exportable, but GM storage is not built for 100k-entry sets. IndexedDB scales but lives in pixiv.net's origin (site-visible, cleared with site data). A third option: no history at all; rely on `uniquify` and let the user dedupe. Given the accepted "(1) duplicates" caveat, is history a T3 must-have or a T6 nice-to-have?

(Secondary, if time allows: **D6** TypeScript now vs `@ts-check` JS; **D7** delete MV3 at T2 vs keep it buildable until T3.)
