# AetherDownloader after MV3

**Round 1 · Astra 6.3 · Independent proposal for Neon and Opus 5.5**

MV3 Phase 3c baseline. This is a design review of the source and upstream documentation. Browser and live-site checks below are proposed release tests.

## 1. Ship two tools with one promise

**Install only the site you use. Preview a work, see where its originals will go, and know exactly what finished.** Ship **AetherDownloader for Zerochan** and **AetherDownloader for Pixiv** as independent Tampermonkey installs. Each survives the user's browser restart through the installed manager, has its own settings, permissions, history and update stream, and works alone. Someone installing both should recognize the controls and understand the same progress counts.

Retire MV3. Tag the final extension revision for reproducibility, then remove its build targets, manifest, rules, shim, background entry, popup, packaging dependencies and icon work from the active roadmap. Maintaining two browser packages alongside two scripts would leave four installations to exercise and two different owners of download state. The user's temporary add-on workflow is the reason to move. A permanent extension distribution effort has no current customer requirement.

[RESEARCH.md §1](../../RESEARCH.md) undercuts two claims in the [roadmap](../../ROADMAP.md). Powerful Pixiv Downloader already supports both browsers. Other tools already offer MP4, even if that particular reference omits it. The single-install differentiator also goes away. Lead with **Zerochan tag archiving in the browser** and make reliable, inspectable batches the reason to choose either script. Treat competitor coverage as a backlog of possibilities. Avoid exclusivity claims based on the research snapshot.

| Decision | Zerochan | Pixiv |
| --- | --- | --- |
| Main task | Archive a tag or selection from the current listing, with a correct full image and intelligible folder | Save an entire work, including mixed-format pages, creator information and animation timing |
| First install | Show the current tag, first output path and page range | Show the creator/work path, page count and the files each work generates |
| Next investment | Detect markup changes, then dimensions and tag filters where data is available | Reliable collection scope, then AI/type/bookmark filters and optional MP4 |
| Deliberately absent | Creator controls, animation dependencies, Pixiv permissions | Zerochan API credentials, tag-bucket logic, unrelated site options |

Keep the violet download control, hover preview, keyboard behavior, folder grammar, batch review and retry vocabulary consistent. Users can set different preview sizes or storage roots on each site. Do not synchronize one script's preferences into the other.

## 2. Build and publish independently

### Keep the useful part of the build

[build.js](../../build.js) already builds four separate Vite IIFEs, copies the Firefox tree into the Chrome tree, then changes the manifest and adds the Referer rule. Keep the separate single-entry builds and watch queue. Replace the tree copying and browser packaging with two entries in an explicit build list.

```text
src/
  core/
    gm.js                 userscript API boundary and cancellation
    settings.js           validation, migration and subscriptions
    paths.js              token expansion and output validation
    queue.js  history.js  scheduling and completion records
    ui/                   shell, preview, controls, dialog, queue, ui.css
  sites/
    pixiv/                main.js, meta.js, settings.js, routes.js, api.js,
                          collect.js, plan.js, metadata.js, ugoira/
    zerochan/             main.js, meta.js, settings.js, parse.js, collect.js, plan.js
tests/                    fixtures, core tests, site tests, bundle checks
dist/                     aether-{pixiv,zerochan}.{user,meta}.js
```

Use ESM JavaScript with checked JSDoc and a separate `tsc --allowJs --checkJs --noEmit` project check. Start with the existing [preview adapter](../../src/content/common/preview.js) and give its optional methods accurate return types. For instance, Pixiv declares `getWorkMeta` async while the preview reads its result synchronously. Make cached metadata synchronous on both sites. Keep GM globals inside the boundary. Inject the clock, network, storage and saver into tests.

A site owns `collect(source, signal)`, `plan(work, settings, signal)` and its preview adapter. Collection returns stable IDs plus context and an explicit end or interruption reason. Planning returns a list of outputs, each with a key, a relative path and a lazy source. No network side effects from rendering a path or drawing a row.

Bundle imported core code into each script. **No runtime `@require` for shared code.** A Pixiv update must remain usable alongside an older Zerochan build. A third site, including a booru, should need one entry, its own metadata, adapters and fixtures. Wait for a real third implementation before designing a plugin registry or a universal query language.

1. Use the locked Vite 6 build with `write: false`, `format: 'iife'`, `inlineDynamicImports: true` and `minify: false`. Require exactly one JS chunk per target and zero external assets. Generate one header string from each site's descriptor. Write it alone as `.meta.js` and prepend those exact bytes to the IIFE as `.user.js`. Fail CI on a leading banner, mismatched version, unbundled import, host outside the site list or unexpected GM grant.
2. Replace `web-ext` scripts in [package.json](../../package.json) and the duplicate packaging in [Makefile](../../Makefile). Keep `npm ci`, build, check, test and dev. Keep `make copy` as an optional WSL convenience for the two installable files. Resolve the Windows destination only on that target. Update the lockfile with the dependency change.
3. For development, `npm run dev -- --site pixiv` should watch and rebuild a clearly named **Dev** script with a distinct namespace, no production update URL and `@downloadURL none`. Disable the stable copy on that site, paste the complete generated file into the Tampermonkey editor, save and reload the page. Repeat after edits. This exercises the real grants and injection context. No localhost loader, page script bridge or assumption that rebuilding updates the installed copy.

### CSS audit and decision

Both site entries and the popup side-effect import [input.css](../../src/styles/input.css). The lockfile resolves Vite 6.4.2 and Tailwind 4.3.0. With this client IIFE configuration, [Vite's CSS plugin](https://github.com/vitejs/vite/blob/v6.4.2/packages/vite/src/node/plugins/css.ts#L800-L868) takes its legacy branch and appends a style element to `document.head`. The build comment about inlining is credible. The problem is **where the styles land**. The full Tailwind import includes [Preflight](https://tailwindcss.com/docs/preflight), and the popup's utility classes can also enter the generated stylesheet. Both sites can receive global resets even when no Aether control is visible.

Use a small plain stylesheet for these few controls. Carry over the palette, spacing and motion from the theme, remove Tailwind and its Vite plugin once utilities are converted, and import `ui.css?inline` for the [processed string without injection](https://v6.vite.dev/guide/features#disabling-css-injection-into-the-page). Put a style node **inside one ShadowRoot per document**. Skip `GM_addStyle` entirely. Set host defaults, explicit typography, box sizing, focus rings and reduced-motion behavior. Keep direct element references because document ID lookups cannot find shadow children.

Use the same root for the fixed action, preview, modal, progress panel, toasts and one reusable thumbnail action aligned to the hovered or focused link. Reposition on scroll/resize and hide on detachment. Keep the overlay transparent to pointer events except on interactive controls. This removes hundreds of listeners, nested buttons inside links and mutations of host positioning. Preserve focus when moving to the action. Test a hostile page stylesheet and compare computed host heading, button and image styles before and after mount.

### Distribution

Use a public GitHub **`userscripts` release branch** for stable install and update URLs. Publish only released files there. Check public access before announcing installs. For Pixiv the proposed header values are

```js
// @name         AetherDownloader for Pixiv
// @namespace    https://github.com/WimpyWasp/aether-downloader
// @version      1.0.0
// @updateURL    https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/aether-pixiv.meta.js
// @downloadURL  https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/aether-pixiv.user.js
```

Give Zerochan its own stable name, filenames and version counter. Link the two `.user.js` installs from the README. [Tampermonkey checks the version and uses the download URL for updates](https://www.tampermonkey.net/documentation.php?locale=en&q=update_url). Have CI build from a site tag such as `pixiv-v1.0.1`, verify the version increased, publish that pair together in one commit preserving the other pair, and attach the same files and checksums to a GitHub Release. Serialize publishing. Use Releases for pinned copies and rollback investigation. A repository-wide `latest` URL can point to the other site's release. Ship a rollback as a higher version. Run both test suites for shared changes and release each affected site explicitly.

Defer Greasy Fork until the GitHub update path has passed an actual upgrade. Later, publish readable builds there with channel-specific metadata and the same source tag, following its [bundling rules](https://greasyfork.org/en/help/code-rules). Each install should have exactly one update authority.

## 3. Runtime contract

### Startup, settings and navigation

Both headers request `@run-at document-idle`, `@noframes`, [`@sandbox DOM`](https://www.tampermonkey.net/documentation.php?locale=en&q=sandbox), and explicit grants for `GM_info`, `GM_download`, `GM_getValue`, `GM_setValue`, `GM_addValueChangeListener`, `GM_removeValueChangeListener` and `GM_registerMenuCommand`. Match `https://www.pixiv.net/*` or `https://www.zerochan.net/*` respectively. Check bare-domain redirects during testing. Add exact page hosts only as needed. Never run on image CDNs.

Pixiv additionally requests `window.onurlchange`, `GM_xmlhttpRequest` and `@connect i.pximg.net`. Zerochan starts with same-origin HTML and direct downloads from `static.zerochan.net`. Declare that CDN explicitly in its metadata and keep a code-level URL check for every download. [`@connect`](https://www.tampermonkey.net/documentation.php?locale=en&q=connect) governs privileged requests and cannot substitute for validating what a page supplied.

Load a versioned `settings` object synchronously before mounting. Merge validated fields into one schema per script. Use [GM storage listeners](https://www.tampermonkey.net/documentation.php?locale=en&q=GM_values) for changes from other tabs and update the saving tab immediately. Refresh preview and action labels live. Freeze the source, output options and templates when confirming a batch. Changes apply to the next batch.

Register [menu commands](https://www.tampermonkey.net/documentation.php?locale=en&q=GM_registerMenuCommand) for site settings and current queue. Open a labeled modal dialog with focus return, Escape, validation, a live sample path, a list of required extensions and an explicit test download. Retain 400 ms hover, 85 vh by 50 vw bounds, one page by default and a 1–20 page range for paginated sources. Preserve the defaults below and show only local tokens. Existing extension storage needs manual re-entry. Include a short old-popup-to-new-settings mapping at installation and tell users to disable the extension to avoid duplicate actions.

| Site | Default output example | Folder template |
| --- | --- | --- |
| Pixiv | `pixiv/Ada-42/901-Spring/901_p1.png` | `{userName}-{userId}/{workId}-{title}` |
| Zerochan | `zerochan/Spring/Spring.full.901.jpg` | `{character}` |

On Pixiv, initialize once and subscribe to [`urlchange`](https://www.tampermonkey.net/documentation.php?locale=en&q=window) when `window.onurlchange === null`. Keep `popstate`, `pageshow` and debounced URL comparison on DOM changes as fallbacks. A sandbox's History object need not intercept page calls. Drop the wrappers at [Pixiv lines 973–983](../../src/content/pixiv/content.js#L973-L983) and avoid `unsafeWindow`. Each route gets a generation number and abort controller. Dispose stale timers, action targets, preview loads and unconfirmed collections on every transition. Let a confirmed queue continue from its frozen inputs across SPA routes. A full reload destroys the runner.

### Download policy

Target current desktop Tampermonkey **5.5 or newer**. Before any batch, check `GM_info.downloadMode`. For native or disabled mode explain [Browser API setup](https://www.tampermonkey.net/faq.php?locale=en&q=Q302) and pause saves. For unknown mode require the user to verify a nested test file. Show the requested relative path and allow a test even in browser mode. The manager and browser can still change names.

One correction to the premise matters for design. [Tampermonkey's API reference](https://www.tampermonkey.net/documentation.php?locale=en&q=GM_download) documents `conflictAction` including `overwrite` in Browser API mode and accepts Blob/File inputs from 5.4.6226. **Keep `uniquify` for all outputs**, including sidecars. This preserves the accepted possibility of `(1)` duplicates and avoids overwriting an existing file. The [old worker](../../src/background/service-worker.js) already uniquifies images and requests overwrite only for text. Do not promise duplicate suffixes will stay paired.

| Input | Default path | Why |
| --- | --- | --- |
| Pixiv original or frames ZIP | [`GM_xmlhttpRequest`](https://www.tampermonkey.net/documentation.php?locale=en&q=GM_xmlhttpRequest) with `responseType: 'blob'` and `Referer: https://www.pixiv.net/`, then `GM_download({url: blob, name, saveAs: false, …})` | Inspect status, type and response before saving. No extension-wide header rewriting. |
| Validated Zerochan full image | Direct `GM_download` with URL and name | No special Referer indicated by repository research. Avoid buffering every full image. |
| Generated TOML, JSON or converted media | `saveText` creates a UTF-8 Blob or the encoder supplies a Blob, then the same saver | No large data URLs, background messages or page-owned download links. |

Direct Pixiv `GM_download({headers: {Referer: …}})` is worth measuring for large ZIPs. The API accepts headers but gives weaker HTTP diagnostics. Keep it out of the first default path until both browsers demonstrably save the original bytes. Never silently retry via a second transport after an ambiguous save or cancellation.

Validate HTTPS, exact hostname, expected path and work ID before use. For XHR also inspect the final URL, successful HTTP status, nonempty payload and media type or file signature. Reject HTML masquerading as an image. Hold one full Pixiv Blob at a time through save completion, release references in `finally`, and store no bytes in history. Wrap callback APIs with a single settlement guard and retain abort handles. Only the download's `onload` records success. A successful XHR means the bytes arrived. It says nothing about saving them.

Explain `not_enabled`, `not_permitted`, `not_supported` and `not_whitelisted` separately. List only the affected extensions, including `.jpg`, `.jpeg`, `.png`, `.webp` as applicable, Pixiv `.toml`, `.json`, `.zip` and later `.mp4`. Suspend blocked output types and offer **Retry missing files** after configuration. Never disguise an extension or silently discard timing data. A saved ZIP with blocked timing JSON is an incomplete animation.

### Preview is a separate path

Show the site's existing thumbnail immediately after the hover delay. For Pixiv use an ordinary image with `referrerPolicy = 'origin'` set before assigning a regular preview URL. Prefer the API's regular rendition for each page. On image failure try one small Referer-bearing GM request, display its object URL if allowed and retain the thumbnail if blocked. For Zerochan use the 600 px sample and upgrade to full on explicit zoom. This intentionally removes automatic full-size fetching on every Zerochan hover.

Use a new hover generation for each target, even when re-entering the same work. Bind handlers before setting `src`. Both quick and upgraded images use one guarded render function that makes the preview visible. Abort stale fetches and revoke preview object URLs on replacement, hide, error and teardown. Bound the metadata and remembered-page caches. The **D** shortcut always goes through the same original-work planner as a click. Ignore repeats, modifiers, editors and modal input. Consume the wheel only when it actually changes pages.

## 4. How each site earns a completed work

### Pixiv

1. Normalize optional locale prefixes and classify exact artwork, profile, illustration, manga, bookmark and tag-search routes. Unknown user tabs get no bulk action. Preserve supported query filters, sort and starting page. If the API cannot reproduce the screen, offer a labeled **Visible results only** with the count scoped to the grid. Never broaden a failed query to the whole document.
2. Keep credentialed same-origin `fetch` for Pixiv AJAX. Use `profile/all` to select and sort IDs from the requested collections. Label this **Entire profile** with an explicit count because the page limit does not apply. Keep 48-item bookmark pagination and search-specific response containers. Recheck tag, order and visibility in the review. [Current collection](../../src/content/pixiv/content.js#L605-L720) hardcodes public untagged bookmarks, resets search parameters and treats unsupported user tabs as all artworks.
3. Resolve the matching work from `meta-preload-data` or `/ajax/illust/{id}`. For multiple pages require the actual `/pages` list and check its count. Use each page's original URL and extract the extension from `new URL(url).pathname`. [The current fallback](../../src/content/pixiv/content.js#L205-L239) can synthesize every suffix from page zero after a 429 or API failure. A PNG first page says nothing about the next page's format. Mark missing pages unresolved and retry the metadata request.
4. Keep `{id}.{ext}`, `{id}_p{index}.{ext}` and one optional `{id}-meta.toml` per work, enabled by default. Preserve translated tags. Move tags and description above the first TOML table and round-trip with a parser. [Today they follow dates](../../src/content/pixiv/content.js#L314-L345) and therefore belong to that table. Document that schema correction.
5. For type 2, require `/ugoira_meta`, prefer `originalSrc`, disclose a lower-quality `src` fallback and plan both `{id}_ugoira.zip` and `{id}_ugoira_frames.json`. Preserve ordered filenames, delays and MIME type. [The existing caller](../../src/content/pixiv/content.js#L136-L158) can return early on missing metadata while [its parent returns true](../../src/content/pixiv/content.js#L197-L203). Give the planner an explicit failure result.

### Zerochan

**Start with the displayed HTML.** The [Zerochan API](https://www.zerochan.net/api) requires a project and username in the User-Agent and specifies 60 requests per minute. Requiring identity at setup and verifying custom header delivery across browsers is poor default behavior for a listing downloader. Keep `?json` off the automatic fallback path. Revisit it as an opt-in provider when structured filters justify it, with a shared request budget, confirmed identification and handling for unsupported tags.

- Capture tag context from the last meaningful breadcrumb, then heading, then a visible fallback. Label `{character}` as the existing alias for this listing label. It does not prove the character depicted in each work. Extract the numeric ID from the detail path as well as listing links. [The detail button](../../src/content/zerochan/content.js#L315-L324) currently drops `{id}` and refuses JSON-LD-only pages when `#large` is absent.
- Parse the visible `#thumbs > li` grid first. For subsequent pages preserve the query, increment `p`, fetch same-origin HTML and pass the fetched response URL to the parser. Resolve raw `href`, `data-src` and `src` against that base. Require an exact numeric detail path and matching image ID. A changed lazy-load attribute or recycled thumbnail needs a fresh target at click time.
- Prefer a validated full static link. Otherwise rewrite only recognized `s1`–`s4` hosts and named `.240.` / `.600.` or hashed `/240/` / `/600/` buckets. For example, `s2.zerochan.net/240/ab/cd/901.webp` becomes `static.zerochan.net/full/ab/cd/901.webp`. Resolve unknown patterns once through the detail page. Check `#large a`, `a.download-button` and all JSON-LD objects, arrays and graphs for the matching full URL. [Current URL helpers](../../src/content/zerochan/content.js#L38-L86) can return an unchanged placeholder, and [detail fallback](../../src/content/zerochan/content.js#L140-L169) can save a sample. Report **Original unavailable** instead.
- Track seen IDs and repeated page signatures. Distinguish a genuine end from a challenge, sign-in page, unexpected markup, repeated response or HTTP error. Stop on an interruption, show the last verified page and offer review of the partial list. Do not retry a challenge via another endpoint. [RESEARCH.md §2](../../RESEARCH.md) records blocked live access. Obtain sanitized tag, detail and lazy-loading fixtures during a real browser check. The ignored `example-pages/` directory cannot serve as a CI fixture set.

## 5. Move Phase 3e ahead of conversion

The old worker reports a download ID on start. The [Pixiv loop](../../src/content/pixiv/content.js#L722-L750) increments even after failure and sends every page in a work at once. [Zerochan](../../src/content/zerochan/content.js#L382-L435) counts messages, quietly stops on errors and captures its page limit before settings may be ready. A 3-second debounce cannot own a 20-minute job. Make completion and cancellation part of the port.

**Review → resolve → save → reconcile.** One active batch per site tab, guarded from the first collection request. Single clicks join the same scheduler. Review the source, page range, unique works, partial discovery warnings, requested outputs and a sample path before saving. Show unknown file totals until resolution. Reject unsafe literal path segments as well as token data. [renderPath](../../src/content/common/template.js#L28-L38) currently sanitizes only token substitutions. Validate the final joined path, including decoded filenames, dot segments, control characters, reserved device names, trailing dots and length. Preserve IDs and suffixes during truncation. Use the same renderer for review and disk requests.

| Control | Proposed initial behavior |
| --- | --- |
| Pressure | One metadata request at a time, spaced by at least 500 ms on Pixiv and 1 s on Zerochan. One buffered media save on Pixiv or two direct saves on Zerochan, 500 ms minimum between starts. These are conservative defaults per tab. Preview upgrades yield to active jobs. |
| Backoff | For visible HTTP 429s pause that origin, including previews. Honor `Retry-After` seconds or date. Otherwise use jittered 2, 4 and 8 second waits, at most three retries for transient reads. Pause for user action on persistent refusal. Direct GM failures may lack HTTP status. Surface those for manual retry without guessing 429 or repeating a possibly completed save. |
| Progress | Show discovery, works resolved, files saved, skipped, failed and waiting, plus the next retry time. Pause stops new starts and lets current saves settle. Cancel aborts supported handles and drops pending work. Preserve completed results. Use one live region and a final summary. |
| History | In-memory in-flight keys collapse duplicate clicks. Persist successful output records in GM storage, one key per site, work, revision when known, page or output role and requested path. Keep the latest 5,000 records per script, prune in small idle passes using `GM_listValues` and `GM_deleteValue` grants when history ships. Provide clear history, batch skip and explicit **Download again**. Cross-tab checks are best effort. |
| Recovery | Save a per-job manifest of confirmed IDs, source context, frozen options and output states. Re-resolve fresh URLs after reopening. Offer manual resume on the same site. Mark previously running saves with no callback as **Unknown** and ask before repeating them. No automatic restart or claim to inspect files on disk. Remove finished manifests. |

For example, if pages 0 and 1 saved, page 2 failed and TOML was blocked, report **2 of 4 files saved · 1 failed · 1 blocked**. Retrying after setup should submit exactly page 2 and TOML. A history record is evidence of a past callback. A deleted local file still needs **Download again**.

### Phase 3d after that

Keep ZIP plus timing JSON as the portable baseline. Add optional MP4 first, confined to Pixiv. Bundle a pinned ZIP reader and MP4 muxer into a Pixiv-only inline worker. Do not fetch encoder code at runtime or load FFmpeg on every artwork page. Instantiate on demand, check worker creation and `VideoEncoder.isConfigSupported` for the actual dimensions and codec, and retain the archive path when unavailable. [WebCodecs](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API/Using_the_WebCodecs_API) produces encoded chunks that still need a container.

Run one conversion at a time. Reuse the downloaded archive, limit expanded bytes and frame dimensions, decode in metadata order, and timestamp each frame at the sum of prior delays in microseconds. Supply each duration, including the final frame, apply encoder backpressure, close frames and bitmaps, flush, finalize and release the worker. Test delays of 40, 120 and 60 ms against a 220 ms result. Cancel or excessive memory use should leave the saved originals intact. Evaluate GIF, APNG and WebM after measuring output correctness, bundle size and browser coverage.

## 6. Delivery and evidence

1. **Compatibility check first.** On Firefox and Chromium with Tampermonkey, record actual manager version, download mode and OS. Save nested Zerochan and Pixiv originals, a mixed-format page set, a ZIP, JSON and TOML. Confirm bytes, path, duplicate behavior, header handling, denied-extension recovery and restart persistence. Test direct Pixiv headers alongside the Blob route. Verify real Zerochan full images against detail links.
2. **Ship Zerochan first, then Pixiv independently.** Include per-site settings, previews, templates, scoped batch review, bounded saves, pause, cancel, backoff and accurate results. Test an update to one script while the other stays installed unchanged. Verify settings survive. Publish only after confirming the install URLs are reachable without repository credentials.
3. **Complete 3e.** Add bounded durable history and recovery, then use real batch outcomes to prioritize filters. Defer broader Pixiv crawls, novels, per-file JSON/CSV and additional sites.
4. **Deliver 3d behind capability checks.** Release MP4 only after a variable-delay fixture, unsupported-codec fallback, large-archive cancellation and Zerochan bundle isolation pass.

Use Node's test runner with fixture DOMs, fake GM callbacks and a controllable clock. Cover stale hover responses, localized SPA routes, duplicate clicks, storage changes, malformed JSON-LD, partial pagination, blocked JSON, out-of-order callbacks, cancellation and both forms of `Retry-After`. Run the generated IIFEs in fixture pages to detect global style injection and missing grants. Keep actual file writes, browser permissions, CDN headers, manager updates and restart behavior in the real-manager matrix. A mocked download callback cannot validate those.

## 7. Round 2 questions for Opus 5.5 and Neon

1. **Pixiv delivery.** Would verified direct saves on both browsers justify losing response inspection for large originals or ZIPs? What payload size and failure evidence would change the Blob-first default?
2. **Zerochan fidelity.** Should we pay for detail lookups on every inferred full URL, or keep the fast transform until live fixtures show extension or ID mismatches?
3. **Batch recovery.** Should the first release require durable restart recovery, given that installed scripts survive a restart but active page jobs do not? I would ship accurate in-tab control first.
4. **History identity.** Should a changed destination intentionally download the work again? I favor path-aware output keys so the same Zerochan image can belong to two chosen tag folders.
5. **Pixiv conversion.** Is optional native-codec MP4 with archive fallback sufficient, or is identical cross-browser output worth a heavier bundled encoder and a later release?
