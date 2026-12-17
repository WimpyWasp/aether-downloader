# Round 2 — Opus 5.5 cross-review

- **Author:** Claude Opus 5.5
- **Round:** 2 (cross-review and debate)
- **Inputs:** `01-opus-5.5-proposal.md` (mine), `02-astra-6.3-proposal.md`, Neon's Round 1/2 synthesis
- **Not read:** `04-astra-6.3-review.md`
- **Baseline:** MV3 Phase 3c baseline

I re-checked the code behind Astra's new bug claims before I accepted them. Each one holds:

- `pixiv/content.js:338-343`: `tags`, `tags_translated` and `description` come after `[dates]`, so a TOML parser reads them as `dates.tags` and so on.
- `template.js:28-37`: `renderPath` sanitizes only the token values. Literal template text such as `../` or `CON` passes through unchanged.
- `pixiv/content.js:212-219`: when `/pages` fails, the code builds every page URL from page 0's extension.
- `pixiv/content.js:663`: bookmarks are hard-coded to `tag=&rest=show`.
- `pixiv/content.js:688`: search is hard-coded to `order=date_d&mode=all&s_mode=s_tag_full`.

---

## 1. What I concede to Astra, and what I add

### 1.1 Concessions (I change my Round 1 position)

| # | Round 1 (me) | Now | Why |
| --- | --- | --- | --- |
| C1 | `vite-plugin-monkey` with `autoGrant` | **A custom build script with explicit header descriptors and a two-way grant check** | Details in D1. My main reason for the plugin was its dev loader, and that loader probably fails on pixiv.net's CSP. With the loader gone, the plugin adds a dependency and does not save much code. |
| C2 | `releases/latest/download/*` with all four files re-uploaded on every release | **A `userscripts` branch** | Details in D2. My workaround tied the two scripts' release cadence together. That goes against the independence we chose. |
| C3 | Direct `GM_download` with `headers` as the Pixiv default | **Fetch to a Blob first, then `GM_download`** | Details in D3. I gave too little weight to HTTP status and payload checks. An HTML error page saved as `901_p0.png` is a silent corruption that no later step catches. |
| C4 | One small closed shadow root per thumbnail | **One floating button in the single overlay root** | Details in D4. Astra is right about `<button>` inside `<a>`, changes to the host's `position`, and hundreds of shadow roots on infinite scroll. |
| C5 | Sidecars through `data:` URLs | **Blob sidecars** (needs TM ≥ 5.4.6226) | Pixiv already needs the Blob saver, so sidecars can use the same path. This also removes the open question of whether Firefox's `downloads.download` accepts `data:` URLs. T0 confirms that TM ≥ 5.4.6226 accepts a Blob directly, so the code never creates an object URL that it must revoke. |
| C6 | Durable resume as a "stretch" goal in T3b | **Durable recovery goes in T3. T1/T2 ship accurate in-tab control plus a `beforeunload` warning.** | Astra Q3. The manifest design is also better than mine: it marks in-flight saves as **Unknown** and asks the user. It does not repeat a save that may have finished. |
| C7 | GIF (`gifenc`) planned in T5 | **T5 = MP4 with WebM and ZIP fallbacks. GIF/APNG only after measurement.** | Astra §5. GIF is the most expensive format and gives the worst result. |
| C8 | Byte-pattern bundle test (`document.head.appendChild`, Preflight marker) | **Run the built IIFE in a fixture DOM with a fake GM, and compare `document.styleSheets` and host computed styles before and after mount** | Astra §6. A grep finds only the injection patterns we thought of. Running the bundle finds any global style, whatever produced it. |

### 1.2 Astra findings I adopt as written

- **Path safety at the final join:** validate the rendered path, not only the tokens. Check `.`/`..` segments, control characters, Windows reserved names (`CON`, `NUL`, `COM1`…), trailing dots and spaces, and total length. When the path is too long, truncate the title and keep the ID and suffix. The review screen and the disk request use the same renderer.
- **Pixiv `/pages` failure means the page is unresolved, not guessed.** The planner returns an explicit failure for the page. This also covers the ugoira early return (`content.js:136-158` returns early, but the caller still returns `true`).
- **Pixiv source fidelity:** keep the bookmark tag and visibility, and the search order, mode and `s_mode`. If the API cannot reproduce what the screen shows, offer **"Visible results only"**. Unknown user tabs get no bulk action.
- **TOML schema fix:** move the top-level keys above the first table, record the change in the docs, and add a round-trip parser test.
- **Zerochan strictness:** rewrite only recognized `s1`–`s4` hosts and size buckets. If the full original cannot be found, report **Original unavailable**. Never save a sample image in its place.
- **Crawl termination reasons:** report the reason a crawl stopped: real end, challenge, sign-in, unexpected markup, repeated page signature, or HTTP error. Show the last verified page and offer a review of the partial list.
- **Freeze inputs at batch confirmation.** A settings change applies to the next batch.
- **`@sandbox DOM`** in both headers. I add one T0 item: confirm that `window.onurlchange` still fires in DOM sandbox mode.
- **Callback discipline:** every GM callback API gets a settle-once guard. Only `GM_download`'s `onload` counts as success. A completed XHR does not.

### 1.3 New issues that neither Round 1 proposal covered

1. **Key events leave the shadow root.** Key events are `composed`, so a keystroke typed into our settings modal bubbles to `document`. Zerochan binds arrow keys on detail pages, and Pixiv has its own document-level handlers. Typing in our template field could navigate the page. Fix: while a modal or input in our root has focus, call `stopPropagation()` on `keydown`/`keyup`/`keypress` at the shadow host. This is the reverse of bug #9 (our handler taking keys from the page's inputs). Fix both together.
2. **Closed-root retargeting breaks the hover hand-off.** With one floating button, the pointer moving from the thumbnail to the button fires `mouseleave` on the thumbnail. Because the root is closed, `relatedTarget` is our host element, not the button. The hide rule must be "hide only when `relatedTarget` is outside the thumbnail **and** is not our host." This is the same fix as bug #10 (preview flicker), so implement it once in a shared hover controller.
3. **Cross-tab writes to the history store.** TM's `GM_getValue` reads a per-tab cached copy. Two tabs that both read, modify and write the same shard lose updates. Fix: make history records a **grow-only set** (D7). The `GM_addValueChangeListener` handler merges the remote value with local unflushed records and writes back the union when the local side has extra records. Clearing history increments an `epoch` key instead of deleting records one by one.
4. **The test runner must understand Vite imports.** Astra proposes Node's test runner. Our UI modules `import css from './ui.css?inline'`, and only Vite's resolver understands that import. Use **Vitest**: it shares the Vite config, runs TS, and supports `happy-dom`. Node's runner would need a loader shim to do the same thing.
5. **GM types without the plugin.** Dropping `vite-plugin-monkey` (C1) also drops its typed `$` imports. Use `@types/tampermonkey` (DefinitelyTyped), but only inside `core/gm.ts`. A lint rule bans `GM_*` identifiers everywhere else. The grant check in D1 depends on this boundary.

---

## 2. Verdicts on debates 1–8

### D1 — Build pipeline: **accept the custom build, with three conditions**

I am changing my position. `vite-plugin-monkey` gave four things. Here is what is left of each:

- **Dev loader:** injects a `localhost` module script into the page. This probably fails on pixiv.net's CSP (T0 confirms), and in any case it does not run under the same grant and sandbox conditions as production. **Value: low.**
- **`autoGrant`:** it fixes the wrong problem. A missing grant fails loudly in the first manual test. An *extra* grant (for example from a dependency that mentions `GM_xmlhttpRequest`) is a silent permission increase. A small check (below) covers both directions.
- **`.meta.js` output:** about 10 lines of code.
- **GM types:** `@types/tampermonkey`.

**Conditions:**

1. **Two-way grant check in CI.** Parse the built IIFE (Acorn is already a transitive dependency of Vite) and collect every `GM_*`/`GM.*` identifier and `window.onurlchange` use. The check fails if (a) code uses something that is not granted, or (b) the header grants something the code does not use. The per-site descriptor is the allowlist, and a reviewer reads it in the PR.
2. **Header bytes are generated once.** `.meta.js` is the header string, and `.user.js` is that same string plus the IIFE. The CI check compares the bytes. This is Astra's design, and I agree with it.
3. **Dev workflow: a better default than pasting.** Astra's "paste the full build into the TM editor after each edit" is correct but slow. On **Chrome**, use a dev stub (namespace `…/dev`, `@downloadURL none`) whose only body line is `@require file:///…/dist/aether-<site>.dev.user.js`, with TM's "Allow access to file URLs" on. Keep the paste workflow for **Firefox**, where file access is not possible. **[spike]** Confirm that TM re-reads a `file://` `@require` on every page load and does not cache it. If it caches, use the paste workflow on both browsers. Both workflows run under the real production grants and sandbox, which was Astra's goal.

The build script stays small. If it grows past about 150 lines, we review the plugin decision again. I do not expect that to happen.

### D2 — Release channel: **accept the `userscripts` branch, with safeguards**

Downsides I checked:

- **Git bloat:** a Pixiv release is about 250 KB unminified. Even 200 releases add only tens of MB to one branch, and normal clones of `master` are not affected if the branch is an **orphan**. Acceptable.
- **raw CDN caching:** `raw.githubusercontent.com` serves with `max-age=300`. For about 5 minutes after a release, TM can read the new `.meta.js` while its cache still holds the old `.user.js`, or the reverse. The worst case is one missed or delayed update check. TM compares `@version` in the script it actually downloads, so it does not loop or downgrade. Acceptable, and documented.
- **Trust:** the install URL points at a mutable branch HEAD, so whoever can push to that branch controls what users install. Mitigation: **branch protection** that allows pushes only from the release workflow's token, and every commit records the source tag plus the SHA-256 of each file. The GitHub Release for the same tag attaches identical files and checksums. Same trust model as Releases, and easier to audit.
- **Content type:** raw serves `text/plain`, but TM detects the install from the `.user.js` URL suffix. This is a common pattern. The T0 install check covers it.

Rules for the release workflow:

- Each site has its own tag (`zerochan-v1.0.1`).
- Each release is **one commit** that changes only that site's pair of files.
- The workflow fails if the version does not increase.
- Releases run one at a time (`concurrency:` group).
- A rollback is a higher version number.

### D3 — Pixiv transport: **accept Blob-first, with two measured exit conditions**

Blob-first is the default even if the direct `headers` path passes T0. The deciding argument for me is **validation before save**:

- Check the status code.
- Check the final URL host.
- Check the magic bytes: PNG `89 50 4E 47`, JPEG `FF D8 FF`, GIF `47 49 46 38`, WebP `RIFF…WEBP`, ZIP `50 4B 03 04`.

Direct save gives none of this. It also gives the 429 signal the queue needs, and ugoira conversion needs the bytes anyway.

Details:

- **Pass the Blob to `GM_download` directly** (TM ≥ 5.4.6226). This removes the object-URL revoke race. Create an object URL only if T0 shows that a Blob does not cross into TM on one of the browsers.
- **Concurrency:** Astra's limit of one buffered save is too strict for throughput, and there is no reason to raise it to three. Use a **2-stage pipeline**: at most one fetch in flight and one save in flight, so peak memory is two originals (about 10–60 MB). Users can set 1–3.
- **Exit condition 1 (performance):** TM on Firefox moves `GM_xmlhttpRequest` responses through extension messaging, so large Blobs can be slow or briefly use twice the memory. T0 times a 20 MB original and a 50 MB+ ugoira ZIP on both browsers. **If the Blob path is more than 2× slower than direct on either browser, or fails above some size, use direct `GM_download` + `headers` for files above that size**, and check them afterwards only by the `onload` result. This answers Astra Q1: the evidence that would change the default is measured time and size limits, not a preference.
- **Exit condition 2 (correctness):** if T0 shows that the direct path silently saves HTML error pages, the direct path is never used, even for large files.
- Agree with Astra: **never retry a possibly completed save through a second transport automatically.**

### D4 — Thumbnail button DOM: **accept the single floating button. Pitfalls and fixes:**

| Pitfall | Fix |
| --- | --- |
| Hover hand-off from thumbnail to button (closed-root retargeting, §1.3-2) | One shared hover controller. Hide only when `relatedTarget` is outside the thumbnail and is not our host. Add a 120 ms grace timer for the pointer moving between them. |
| Scroll cost | **Hide on scroll start and show again on the next `pointermove`.** No per-frame `getBoundingClientRect`. Use a capture-phase `scroll` listener on `document`, because Pixiv uses inner scroll containers in some views. Reposition with `ResizeObserver` and rAF only while the button is shown. |
| Keyboard access | Do not try to insert the button into the host's tab order (our root is last in the DOM). On `focusin` of a recognized thumbnail link, show the button as a visual hint and make **`D` on the focused thumbnail** the keyboard path. The button has `aria-label`, and a single live region announces the result. |
| Stacking | The host is attached to `documentElement`, with `z-index: 2147483647` and `pointer-events: none` on the overlay. Only controls get `pointer-events: auto`. Pixiv elements in the browser's top layer (`<dialog>`, popover API) will draw above us. That is correct. |
| Page-level click handlers | Clicks on our host can close Pixiv's "click outside" menus. This is harmless. Do not `stopPropagation` clicks globally, because that would break the host's analytics and focus handling in ways that are hard to debug. |
| **Per-thumbnail state (real limit)** | A single button cannot show **"already downloaded" ✓ badges** or **checkboxes for selection mode** on every thumbnail. Astra's Zerochan job description mentions "a tag *or selection* from the current listing". If either feature is in scope, use a **badge layer inside our root**: absolutely positioned marks for thumbnails that are currently visible, tracked with `IntersectionObserver` and repositioned on rAF after scrolling stops. That still adds no nodes to host markup and no extra shadow roots. Decide this before T3, because it changes the hover controller. Until then, the downloaded state shows on hover only (the button changes to ✓). |

### D5 — Zerochan URL resolution and preview: **agree with the combination, with one clarification**

- **Resolution order:**
  1. Validated full static link in the markup, if present.
  2. Rewrite of a recognized host/bucket, with the **extension taken from `img[title]`** (parser already exists at `zerochan/content.js:478-482`).
  3. On an unknown pattern, missing `title`, or **download failure**, one rate-limited lookup on the detail page (`#large a`, `a.download-button`, JSON-LD in arrays and graphs, matched by ID).
  4. If that also fails, report **Original unavailable**.
- **Astra Q2:** do not look up the detail page for every inferred URL. Look it up only on failure, and count failures in the batch summary so the fixtures show whether the transform is drifting.
- **Clarification of Astra's "never retry via a second transport":** a detail-page lookup after a failed direct save is not a second transport for the same bytes. It finds a *different* URL. A Browser-API `not_succeeded` caused by a 404 leaves no file behind, so this does not risk a duplicate. Allowed. A failure with **no** callback (timeout with unknown state) is not retried automatically.
- **Preview:** use the 600 px sample by default and load the full image only on an explicit action (a zoom key, for example `Z`, or a click on the preview). I agree. One addition for later: an optional `previewQuality: 'sample' | 'full-on-dwell'` setting (full image after about 1.5 s of hovering), off by default. A 600 px preview at 85 vh looks soft on a 4K monitor, and some users will want this. It is not needed for T1.

### D6 — Language: **strict TypeScript. No change.**

Neon's argument is correct: Vite already compiles the code, so `.ts` costs nothing at build time, and JSDoc `@typedef` blocks are more work for the same checking. Astra's JSDoc proposal would also make the typed adapter contract (which catches bug #8) more verbose. Requirements: `strict`, `noUncheckedIndexedAccess`, `tsc --noEmit` in CI, `@types/tampermonkey` only inside `core/gm.ts` (§1.3-5), Vitest for tests (§1.3-4).

### D7 — History identity, storage and recovery: **a synthesis, not a choice between the two**

The two proposals answer different questions. "Should this be skipped?" depends on *what the content is*. "Where did it go?" is the path. Keep them separate:

**Record (one per work, not per output):**

```ts
// key: hist:<site>:<shard>   shard = fnv1a(workId) & 0xff   (256 shards)
// value: { e: epoch, r: { [workId]: WorkRecord } }
type WorkRecord = {
  v?: string;     // revision: Pixiv uploadDate; Zerochan omitted
  n: number;      // planned output count at save time (pages + sidecars)
  s: string;      // saved-output bitmask, base36 (40-page manga = 1 short string)
  d: string[];    // fnv1a32 of each normalized destination FOLDER saved to, base36
  t: number;      // last save, epoch seconds
};
```

- **Skip policy is set per site, and both sites use the same store:** `dedupScope: 'work' | 'folder'`.
  - **Pixiv default `work`:** skip when every planned output bit is set for the same revision. A template change does **not** re-download 500 works. A new `uploadDate` (the artist edited the work) shows the work as **Updated** in the review screen, with a per-batch option to re-download.
  - **Zerochan default `folder`:** skip only if the hash of the current rendered destination folder is in `d`. The same image crawled under `Frieren` and then under `Sousou no Frieren` is saved to both folders. That is Astra's point, and with `{character}` folders it is what an archivist wants. A changed template on Zerochan does re-download. The review screen shows "N already saved elsewhere" so that this is never a surprise.
- **40-page manga:** one record with a bitmask, not 40 keys. This fixes the key growth in Astra's per-output design.
- **Size, and why Astra's 5k cap fails:** one record is about 40–60 bytes. 100k works over 256 shards is about 390 records and about 20 KB per shard write, which is cheap. A **5,000-record cap with oldest-first eviction removes exactly the artists you archived first, and those are the ones you crawl again to get new works.** That would defeat the purpose of history. Use no hard cap. Show the store size in settings, warn above about 10 MB, and offer export, import and clear. Keys are a fixed set of 256 per site, so `GM_listValues`/`GM_deleteValue` are not needed for pruning (fewer grants).
- **Writes:** keep changes in memory per shard and write them every 2 s and on `pagehide`. Merging is a grow-only union (§1.3-3). The in-memory in-flight set prevents duplicate clicks (agree with Astra).
- **Single clicks always download** (explicit intent). They record history but never skip.

**Recovery timing:** **T3**, after history, because recovery uses history to skip outputs that are already done. T1/T2 ship pause, cancel, backoff, accurate completion and the HUD, plus a `beforeunload` prompt while a batch runs. I adopt Astra's manifest design in full (fresh URLs on resume, **Unknown** state, manual resume only, finished manifests removed).

**Sidecars, Blob vs `data:`:** Blob (C5).

**Sidecars, `uniquify` vs `overwrite`:** I **partly disagree** with Astra.

- **Media: `uniquify`, always.** Agreed.
- **`-meta.toml` and `_ugoira_frames.json`: `overwrite`**, if T0 confirms that both browsers apply it in Browser-API mode.
  - The filename always contains `{workId}`, so overwrite can only replace *our own derived file for the same work*.
  - These files can be regenerated, and the newest version is the most correct one (bookmark counts, edited description).
  - `uniquify` fills an archive with `901-meta (1).toml` files that no tool will read.
  - If T0 shows that `overwrite` silently falls back to `uniquify` on either browser, use `uniquify` everywhere. In that case write sidecars only when the work's sidecar bit is not set (my Round 1 rule).
- Astra's concern about pairing is fair: a `901_ugoira (1).zip` next to an overwritten `901_ugoira_frames.json` is still correct, because the frames JSON for one revision is deterministic.

### D8 — Product direction, sequencing and ugoira scope

**Astra Q5:** **native WebCodecs is sufficient, and identical cross-browser output is not worth a heavier encoder.** Fallback order for each work:

1. **MP4/H.264**, if `VideoEncoder.isConfigSupported` passes for the real dimensions.
2. **WebM/VP9**, if supported (both engines ship VP9 encoding).
3. **The ZIP + frames JSON that is already saved.**

Mux with `mediabunny`. Encode in a Pixiv-only inline worker if the CSP allows `blob:` workers (**[spike]**), otherwise on the main thread in yielding chunks. The output codec can differ between Chrome and Firefox. That is acceptable for a personal archive, because the ZIP + JSON stays the lossless master. **No ffmpeg.wasm** (about 30 MB, and the threaded build needs `SharedArrayBuffer`, which pixiv.net does not enable through COOP/COEP). I accept Astra's test vector (40/120/60 ms frames → 220 ms total) as the release gate.

**Sequencing:** I keep **Zerochan first, by default**. The reason is now engineering, not product: Zerochan tests the whole core (queue, Blob saver for sidecars, shadow UI, settings, history store, router stub) on the smaller site with no Referer problems. Pixiv then lands on a core that has already been tested. **But the user's daily use decides this, not our preference** (§3.2, Q1). If Pixiv is the main use, the user is waiting for exactly the thing the pivot was meant to fix, and T2 should come first.

---

## 3. Final position

### 3.1 Non-negotiables

1. **T0 spike before any port code, on Chrome and Firefox TM ≥ 5.5, Browser-API mode.** In addition to the Round 1 list, it must answer:
   - Blob input to `GM_download` works on both browsers.
   - Blob vs direct-`headers` timing for a 20 MB original and a 50 MB+ ZIP.
   - The direct path either saves HTML error pages or does not.
   - `conflictAction: 'overwrite'` is actually applied.
   - `window.onurlchange` fires under `@sandbox DOM`.
   - TM re-reads a `file://` `@require`.
   - `raw.githubusercontent` install and update work.
   - The default extension whitelist.
   - What `onerror` reports for 404 and 429.

   Write the results to `spike-results.md`.
2. **No global styles.** One closed shadow root per document, `?inline` CSS, enforced by **running** the bundle in a fixture DOM (C8).
3. **Key events in our UI stop at the shadow host** (§1.3-1). Our global key handlers ignore editable targets and modal input (bug #9).
4. **GM access only through `core/gm.ts`.** Two-way grant check in CI. Header bytes are generated once and shared by `.meta.js` and `.user.js`.
5. **Validate before save:**
   - HTTPS, exact host, expected path and ID.
   - On Pixiv, status and magic bytes.
   - The final rendered path, whole, with the ID kept when truncating.
6. **Completion is defined by `GM_download` `onload` for every planned output.** "Queued" is never shown as "done". An unresolved page is a failure, never a guessed URL.
7. **History is keyed by content identity, never with an eviction cap.** Destination folders are stored as values, and the skip scope is set per site.
8. **No automatic retry of a save whose state is unknown.**
9. **Strict TypeScript and Vitest.** Core never imports a site, and sites never import each other (enforced by a lint rule).

### 3.2 Decisions to put to the user (ask in this order, each changes the plan)

1. **Which site do you use daily, Pixiv or Zerochan?** If Pixiv, T2 comes before T1's Zerochan release (core is built either way). If both equally, keep Zerochan first.
2. **On Zerochan, should one image crawled under two tags be saved into both tag folders?** The default is yes (`folder` scope). On Pixiv the default is to download a work once, wherever the template points. Confirm both defaults.
3. **Do you want per-thumbnail "already downloaded" marks or a checkbox selection mode on listings?** If yes, the badge layer (D4) is built into T3. If no, the downloaded state shows on hover only.
4. **Ugoira: is ZIP + frames JSON enough, or do you want playable MP4/WebM files?** If ZIP is enough, T5 moves to the backlog.
5. **Smaller confirmations** (we will use these defaults unless the user objects):
   - Tampermonkey only. Violentmonkey is not supported because its `GM_download` cannot create subfolders.
   - Settings from the old extension are entered again by hand.
   - Sidecars overwrite their own previous version (if T0 confirms that `overwrite` works).

### 3.3 Still open between the agents (small, does not block)

- The default Pixiv save concurrency: a 1+1 pipeline (me) or strictly 1 (Astra). T0 timing decides it.
- Whether to add the optional Zerochan full-on-dwell preview setting (after T1).
