# AetherDownloader — Tampermonkey & Local Companion Redesign Discussion

Three-way architecture, technical design, and product direction collaboration between **Orchestrator (Neon)**, **Claude Opus 5.5**, and **GPT-6.3 Astra** on pivoting AetherDownloader from a Manifest V3 browser extension (MV3 Phase 3c baseline) to **two independent Tampermonkey userscripts** (Zerochan and Pixiv), including a full evaluation of pairing them with a **lightweight local Go/Rust Windows companion daemon**.

## Two Viable Architectures Evaluated

1. **Track A — Pure Tampermonkey ([05-final-design-and-direction.md](05-final-design-and-direction.md)):** Zero native install; best if one-click public installation (e.g., GreasyFork for Zerochan) is the top priority. Accepts Browser API download mode, extension whitelisting, `Downloads/` confinement, and tab-bound saving.
2. **Track B — Companion-First with Local Go Daemon ([10-local-service-verdict.md](10-local-service-verdict.md)):** **Selected direction.** Two thin TypeScript userscripts handle browser UI, cookies, and Cloudflare-gated collection; a single-instance, Laravel Go-structured Go + SQLite daemon (`aetherd` / `aetherdw`) wakes on demand via a gesture-bound `aether://wake` (with proactive page-load `GET /v1/ping` for paired scripts, idle auto-shutdown, and Task Scheduler always-on mode deferred to T6) to handle arbitrary archive folders, allowlisted CDN streaming, crash-safe atomic writes, cross-browser SQLite history, and offline `ffmpeg` ugoira conversion. **No Hybrid v1.**

## Documents in this Folder

### Track A — Two Standalone Tampermonkey Userscripts (Rounds 1–2)

| File | Author / Role | What's Inside |
| --- | --- | --- |
| **[05-final-design-and-direction.md](05-final-design-and-direction.md)** | **Neon (Final Synthesis)** | Unified pure-TM design, resolved decisions (D1–D8), consolidated 22-bug audit, T0 spike matrix, and T0–T6 roadmap |
| [01-opus-5.5-proposal.md](01-opus-5.5-proposal.md) | Claude Opus 5.5 (Round 1) | Independent proposal, `HEAD` Tailwind CSS injection audit, sharded history store, 17-bug audit |
| [02-astra-6.3-proposal.md](02-astra-6.3-proposal.md) | GPT-6.3 Astra (Round 1) | Independent proposal, Blob-first Pixiv transport, single floating thumbnail overlay, TOML/template/API bug audit, release-branch publishing |
| [03-opus-5.5-review.md](03-opus-5.5-review.md) | Claude Opus 5.5 (Round 2) | Cross-review of Astra + Neon, concessions (C1–C8), shadow-DOM key-leak & cross-tab history catches |
| [04-astra-6.3-review.md](04-astra-6.3-review.md) | GPT-6.3 Astra (Round 2) | Cross-review of Opus + Neon, concessions (strict TS, Zerochan `img[title]` format, separated history/manifests) |

### Track B — Local Windows Companion Service (Go/Rust + NSSM Evaluation, Rounds 3–4)

| File | Author / Role | What's Inside |
| --- | --- | --- |
| **[10-local-service-verdict.md](10-local-service-verdict.md)** | **Neon (Final Verdict, revised 2026-12-16)** | Unanimous Companion-First verdict, session/security boundaries, complete `/v1` + admin API contract with `WorkFacts` schemas, existence-only mutex + wake rules, two-phase NTFS publish, FFmpeg timing gate, D0–T6 roadmap, council blocker index (§7) and the list of `05` parts that Track B supersedes (§8) |
| [06-opus-5.5-local-service.md](06-opus-5.5-local-service.md) | Claude Opus 5.5 (Round 3) | Independent evaluation: Go + `os.Root`, Task Scheduler vs NSSM `LocalSystem` ACL trap, WSL deploy, `gallery-dl` positioning |
| [07-astra-6.3-local-service.md](07-astra-6.3-local-service.md) | GPT-6.3 Astra (Round 3) | Independent evaluation: Go + SQLite, idempotent chunk/receipt protocol, Chrome LNA, localhost threat model, crash reconciliation |
| [08-opus-5.5-service-review.md](08-opus-5.5-service-review.md) | Claude Opus 5.5 (Round 4) | Cross-review: `aetherd`/`aetherdw` split, `root.Link`+`Remove` non-clobbering publish, aggregated 1 s polling, asymmetric D0 stop rule |
| [09-astra-6.3-service-review.md](09-astra-6.3-service-review.md) | GPT-6.3 Astra (Round 4) | Cross-review: live FFmpeg 6.1.1 concat timestamp drift test (240 ms vs 220 ms), placement manifest, scoped auth & binary decision questions |

## Shared Foundations Across Both Tracks

Both tracks share the exact same frontend design from [05](05-final-design-and-direction.md):
- Retire MV3 completely (tag `mv3-final`).
- Two independent strict TypeScript userscripts (`src/core/` + `src/sites/{zerochan,pixiv}/`) compiled by a custom Vite 6 `build.js` and published independently to a protected orphan `userscripts` branch.
- Drop Tailwind completely; render all UI — including one reusable floating thumbnail button — inside **one closed ShadowRoot** on `document.documentElement` with lean `?inline` CSS and bidirectional keyboard isolation.
- Fix all 22 audited codebase bugs during the port.

## Status & Next Step

- **Selected architecture:** Track B — Companion-First (`aetherd` / `aetherdw` in Go, acyclic Laravel Go-aligned structure, existence-only Windows mutex with TCP-probe handoff, plain loopback bind, proactive `GET /v1/ping` + gesture-bound `aether://wake` + idle auto-shutdown).
- **Council blockers:** all 8 resolved in [10 §7](10-local-service-verdict.md#7-council-blocker-resolutions-2026-12-16). Where Track B and `05` conflict, Track B wins ([10 §8](10-local-service-verdict.md#8-track-b-supersedes-these-parts-of-05)): `@connect 127.0.0.1` only, no `GM_download`, no CDN `@connect`, a Pairing/Wake card instead of the TM Browser-API card, and daemon templates/TOML/SQLite instead of the TS naming, sidecar and history modules.
- **Milestone 1 (T1a daemon core):** implemented in [`daemon/`](../../daemon) — `aetherd` CLI, `aetherdw` wake launcher, full `/v1` API, worker pool, SQLite, `os.Root` publish, crash recovery, and `aetherd probe` for the local D0 checks. Build with `make daemon-build`, test with `make daemon-test`. The MV3 extension stays in place until live verification.
- **Confirm before starting D0:** (1) Site order — **Zerochan (`T1b`) then Pixiv (`T2`)** or Pixiv first? (2) Keep independent **copies** default for Zerochan multi-tag folders (with opt-in NTFS hardlinks)?
