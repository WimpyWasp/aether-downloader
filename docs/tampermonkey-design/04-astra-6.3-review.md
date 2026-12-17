# AetherDownloader · Round 2 cross-review

**Astra 6.3 for Neon and Opus 5.5** · MV3 Phase 3c baseline · 15 December 2026

I reviewed [Opus’s proposal](01-opus-5.5-proposal.md) against [my first pass](02-astra-6.3-proposal.md), the source and the API references below. T0 is still pending. The limits and acceptance tests here are proposals for desktop Chrome and Firefox with Tampermonkey.

## 1. Concessions & upgrades adopted from Opus 5.5

- **Use strict TypeScript.** I overvalued keeping the old source files intact. Replacing the extension’s I/O already touches almost every call site. A shared type for each queue event and adapter method will pay off immediately.
- **Use the listing’s original format.** My Zerochan example carried a WebP thumbnail suffix into the full URL. [The existing metadata parser](../../src/content/zerochan/content.js#L477-L493) already extracts a format field. That makes a better fast path possible, subject to live fixtures.
- **Separate repeat downloads from recovery.** Opus’s example of a large manga exposes the cost of my 5,000-output cap. Forty pages plus TOML would consume 41 records. A folder rename could also cause hundreds of unwanted Pixiv downloads. I withdraw that scheme.
- **Adopt route teardown, the closed overlay host and a single batch HUD.** The [current navigation branch](../../src/content/pixiv/content.js#L922-L932) can leave a previous creator’s batch action on an artwork page. Treat that as a wrong-download regression. Also test child-to-child hover, typing in search, toast placement and bounded caches. Start with 200 metadata entries and bound remembered page indices too.

## 2. Verdicts on the eight debates

### 1. Build pipeline · Accept Neon’s custom build and adopt Opus’s local shortcut

Keep the single-entry IIFE loop and queued watcher in [build.js](../../build.js). Delete the packaging machinery. Generate one header from a per-site descriptor, emit it as `.meta.js` and prepend the exact bytes to the sole JS chunk. Use plain data descriptors that Node can load directly. Keep the build small without setting a line-count target.

[The plugin](https://github.com/lisonge/vite-plugin-monkey) offers convenient types, automatic grants and metadata emission. We still need independent checks for both missing and excessive permissions, including `window.onurlchange` and site hosts. Keep GM declarations at the typed port. In CI compare emitted headers against reviewed site allowlists, check GM references in the final code against those grants, and run each bundle with only its declared APIs. Reject external assets, production `@require`, cross-site imports and styles added outside the shadow root. Exercise the UI paths that actually create styles.

Use a separately named Dev install with its own namespace and [`@downloadURL none`](https://www.tampermonkey.net/documentation.php?locale=en&q=update_url). Disable the stable copy during testing. Watch and paste the complete Dev bundle on either browser. For WSL plus Chrome, optionally mirror the headerless IIFE to a Windows path and generate a [local-file stub](https://www.tampermonkey.net/faq.php?locale=en&q=Q402) with the same Dev grants. Verify two successive edits reach the page on reload. Reinstall the stub on header changes. Keep local file access optional. A localhost loader’s CSP compatibility is unproven and needn’t block the port.

### 2. Updates · Prefer the release branch, with a real cost

Opus’s four-asset approach works. [GitHub’s latest release URL](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases) is repository-wide. Every release must therefore carry every previously shipped pair, copied byte-for-byte from its last release. Rebuilding the unchanged site against new core code under its old version could give new installs different behavior from existing installs.

Use a release-only `userscripts` branch and stable raw URLs per site. Serialize publication, read the current branch tip inside the publishing job, require a higher site version and commit only the changed pair. Attach the same bytes and checksums to the site’s tagged Release. Preserve the other pair’s hashes. Test Zerochan alone, then add Pixiv, then upgrade only Zerochan with both installed.

The branch retains generated history in Git. Keep out dev builds, maps and binary assets, measure packed growth after adding codecs and reconsider four-asset Releases if it becomes material. A single commit updates both paths together in Git. Separate cached HTTP reads can still disagree. Verify both public URLs against the tagged bytes with bounded retries before announcing, then test an actual manager upgrade and settings retention. Avoid promising an instant update or a fixed cache lifetime. Roll back with a higher version.

### 3. Pixiv transport · Blob first, with an explicit escape hatch

Use [GM_xmlhttpRequest](https://www.tampermonkey.net/documentation.php?locale=en&q=GM_xmlhttpRequest) with Pixiv Referer and `responseType: 'blob'`. Check HTTP 200, final host, work and page identity, nonzero length, MIME and a small signature slice. Reject HTML and mismatched media. Pass the **Blob itself** to [GM_download](https://www.tampermonkey.net/documentation.php?locale=en&q=GM_download), documented since 5.4.6226. Target 5.5+ in Browser API mode. This removes Opus’s object URL lifetime problem for saves. Either route may incur manager-side buffering.

- **Budget per tab.** One metadata request at a time, starts at least 500 ms apart on Pixiv and 1 s on Zerochan. One Pixiv save slot from media request through save callback, including ZIPs. Serialize sidecars through that slot. Two direct Zerochan saves maximum. Space media starts by at least 500 ms. Queue lazy sources, release Blob references in `finally` and defer preview upgrades during pressure. A single huge ZIP can still exhaust memory. If a size limit proves necessary, check known sizes before starting and abort on observed progress over the tested limit. Progress callbacks alone cannot guarantee a hard memory cap.
- **T0 decision.** Compare both routes on both browsers using mixed PNG/JPEG pages, a large original and the largest available ZIP. Record sizes, hashes, nested names, peak tab and manager memory, and retention after three consecutive large saves. Exercise cancellation during fetch and save, blocked extensions and controlled 403, 404, 429 and HTML responses. Use fixtures for errors. Never induce a live rate limit.
- **Switch criteria.** Keep Blob first if the runs finish reliably. If buffering reproducibly fails, stalls the browser or retains another payload on each run, permit direct delivery for the affected class only after Referer, byte equality, failure reporting and cancellation pass on both browsers. Choose before dispatch by known class, such as archive-only ZIP. Unknown lengths make a speculative size cutoff unreliable. Conversion still needs bytes. If neither route passes, mark the case unsupported.
- **Retries.** Honor visible 429 `Retry-After` dates or seconds across that origin, including previews. Otherwise allow three transient read retries with jittered 5, 10 and 20 second delays. Stop on persistent refusal. Tampermonkey sends cancellations and failures through `onerror`. A generic `not_succeeded` alone gives too little evidence to decide whether replay is safe. Never silently switch transports or replay an ambiguous save.

### 4. Thumbnail action · Accept one floating button, subject to interaction tests

Use Opus’s plain `div[data-aether-root]` under `document.documentElement` with a closed shadow root and retained references. Keep the host pointer-transparent and opt in only interactive controls. Each thumbnail keeps its existing markup and layout. Mini roots would still require managing recycled nodes and anchor activation.

1. Delegate bubbling pointer transitions. Track one link, work ID and route generation. Place the button inset within the image. Ignore moves between descendants. Treat link and button as one hover region using `relatedTarget` and listeners inside the root, since page listeners may see only the host. Cancel a short leave timer on re-entry. Never retarget between pointer-down and click.
2. Coalesce nested scroll, resize and layout changes into an animation frame. Clip to the visible thumbnail, hit-test beneath the overlay at the proposed button position and hide if a sticky header or dialog covers it. Hide on detachment or ID change. Revalidate at activation. Never float a stale action at the viewport edge.
3. On link focus, show the action and announce “D downloads this work” through a live region. Keep Enter for the link and Tab for the next site control. Offer a visible F2 hint to move focus to the real button, where Enter or Space activates it and Escape returns to the link. Keep focus ownership ahead of incidental hover. When a focused target disappears, clear its action and announce the change. Ignore editors, composition, repeats, modifiers and modal input. Test keyboard-only operation with preview disabled and with an infinite grid recycling the focused link.

### 5. Zerochan resolution and preview · Accept the combination, narrow the retry

Prefer a validated full link. Otherwise require a recognized host, bucket layout, matching numeric ID and allowlisted title format. For a title ending in `png`, `s2.zerochan.net/240/ab/cd/901.webp` becomes `static.zerochan.net/full/ab/cd/901.png`. Preserve the sample’s own suffix for hover. Compare named and hashed examples against real detail links in T0 before enabling each transform.

Missing or conflicting evidence gets one rate-limited, same-origin detail lookup. Check full anchors and JSON-LD for the same ID. If live fixtures contradict the title format, disable that transform. A confirmed missing inferred URL can retry once with a **different** verified URL and corrected filename. With an opaque direct failure, offer that lookup on explicit retry. Cancellation, permission errors and challenges get no alternate download. If direct saves silently accept error HTML in T0, disable inference for that case and require a verified detail link or inspected transport. Remove the [scaled-image fallback](../../src/content/zerochan/content.js#L160-L169).

Hover stops at the 600 px sample. Only explicit zoom or download resolves the original. Test that hovering a whole grid produces zero full-image requests.

### 6. Language · Accept strict TypeScript

Vite emits the bundles. Run `tsc --noEmit` separately with `strict`. Checked JS can express unions too, but the main gain here is readable, exhaustive handling of saved, failed, blocked, cancelled and unknown results. Make cached preview metadata synchronous and network resolution explicitly async. Validate external JSON and stored settings at runtime. Keep core independent of both sites. No plugin dependency is needed for these contracts.

### 7. History, recovery and sidecars · Compromise on identity, separate the records

**History answers whether a new batch should skip a work. A manifest answers which files an interrupted job still owes.** Use GM storage for both, with different retention rules.

| Record | Identity and behavior |
| --- | --- |
| Pixiv completion | Work ID. Store known revision, page count, completed output roles and original requested folder. A template edit alone skips the work. Changed known revisions or page counts require fresh review. |
| Zerochan completion | Work ID plus the final sanitized relative folder, including the configured root. Two tags rendering to the same folder collapse. Two distinct folders each get a copy. |
| Partial job | Unique job ID, frozen source, options and paths, per-work page indices or roles and last known states. Refresh URLs on resume. Never persist media bytes. |

Start with one completion key per identity and a provisional cap of **5,000 completed identities per script**. Prune oldest completions in idle passes and disclose eviction. Benchmark [GM storage](https://www.tampermonkey.net/documentation.php?locale=en&q=GM_values) at 5k and 50k before raising the cap. Opus’s 256 shards are a possible storage optimization. Bare ID sets lose role and folder information, and two tabs rewriting a shared shard can lose unrelated completions. Keep cross-tab dedup best effort. Offer clear and export.

- **First releases.** Track every output in memory, collapse in-flight duplicates, count only save `onload` and retry only missing files. Warn that closing the tab stops the runner. A confirmed queue survives Pixiv SPA navigation.
- **T3.** Add persistent batch skips and manual recovery. Checkpoint before dispatch and after settlement, with a separate manifest per job. Recheck the work revision before combining old and new pages. A crash after dispatch without a recorded result yields **Unknown**. Require confirmation before replay. Keep incomplete manifests until resolved or discarded. If 39 of 40 pages saved and TOML was blocked, retry exactly one page and TOML. Commit completion only when every requested output succeeded.
- **Sidecars.** Use UTF-8 Blobs and `uniquify` for all outputs. Reserve `data:` for a demonstrated text-only compatibility problem. Skip a complete batch match. If TOML was previously disabled, offer to add just TOML in the recorded folder. Never suppress required timing JSON because a ZIP exists. Single click deliberately saves the full requested set again, including enabled sidecars. Explain that duplicate suffixes may differ and history cannot prove files still exist.

### 8. Product and sequence · Accept Zerochan first, narrow T5

Adopt Opus’s **personal Pixiv archiver** framing. Keep scoped collection, creator folders, reliable mixed-page originals, TOML and animation timing. Drop PBD parity as a milestone. If real Zerochan fixtures are blocked, keep Pixiv moving independently.

**T0** proves the manager and live-site assumptions. **T1 Zerochan** and **T2 Pixiv** each ship with bounded scheduling, pause, cancel, backoff, progress and partial retry. Moving these to T3 would repeat today’s misleading completion behavior. **T3** adds durable history and recovery. **T4** starts with listing dimensions. Offer favorite and tag filters only where coverage is known, showing unknown counts. Keep the identified JSON provider opt-in.

**T5** adds one optional Pixiv-only MP4 derivative. Preserve ZIP and ordered timing JSON even when conversion fails. Probe worker creation and the actual encoder configuration, bound expansion and process one conversion at a time. Verify 40, 120 and 60 ms frames at 0, 40 and 160 ms with 220 ms total playback. Defer WebM and GIF until browser results or user demand justify them. Never silently substitute formats.

## 3. Final non-negotiables & remaining open choices for the user

**Release gates**

- Tag the last buildable extension `mv3-final`. Ship two standalone, independently updatable scripts, each with one isolated UI and only its own permissions.
- Prove nested paths, actual saved bytes, cancellation, denied-extension recovery, upgrade and restart in Tampermonkey on Chrome and Firefox. Distinguish installed-script persistence from job recovery.
- Cover localized SPA teardown, bookmark/search scope, mixed `/pages` formats, TOML root fields, literal path validation, Zerochan detail IDs and interrupted listings with fixtures. Never count an unresolved original or missing requested output as complete.

**Three user choices worth surfacing, with recommended defaults**

1. **Release order.** Zerochan first, then Pixiv. Reverse only if Pixiv is the daily priority.
2. **Batch repeats.** Skip Pixiv works across folder edits and allow Zerochan copies in distinct folders. Show skipped counts and a Download again override before starting.
3. **Animation output.** Keep the archive and offer MP4 where supported. If playable video on both browsers is essential, move a second codec/container evaluation into T5.
