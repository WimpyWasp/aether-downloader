# Windows companion cross-review · Astra 6.3

**Vote for Companion-First on a personal Windows PC, conditional on D0.** Keep
[05](05-final-design-and-direction.md) if script-only installation matters more.
Ship one backend. A lost daemon reply must never trigger a second save in Downloads.

## What I’d take from [Opus 06](06-opus-5.5-local-service.md)

- Split T1 into a Windows daemon testable from the command line (T1a) and the
  Zerochan UI (T1b). Build Go from WSL with `CGO_ENABLED=0`, `modernc.org/sqlite`
  and [Go 1.25+ root operations](https://go.dev/doc/go1.25#os). Test on real NTFS.
- Keep two userscripts. They own scope, cookies, Cloudflare, metadata and browser
  repairs. Go owns approved CDN pulls, path previews and writes, TOML, history
  and optional FFmpeg. Wrapping gallery-dl would duplicate collection or scheduling.
- Adopt Opus’s incremental handoff with [07’s receipts](07-astra-6.3-local-service.md).
  Commit each chunk, its digest, receipt and collection cursor together. A separate
  cursor PATCH risks replay or gaps after a crash. Replay identical chunks and reject changes.
  Tell users they can close the tab once every desired chunk is acknowledged.
  Require a sealed job before reporting completion.

## 1 · Accept pull first, push back on automatic fallback

D0 is the transport part of T0. On Windows compare cookie-free Go pulls against
known browser originals by status, type and hash. Cover several Zerochan formats,
mixed Pixiv pages and a large ZIP. Go sets the Pixiv Referer. A failed request
alone tells us little about TLS fingerprinting. Check the resolved URL first.

| D0 result | Decision |
| --- | --- |
| Both pass | Pull only. Omit `PUT /v1/blobs/{id}` and its 1 GB body allowance. |
| Only Zerochan fails repeatedly | Test browser delivery of one bounded original. Require byte parity, acceptable peak memory and explicit acceptance of tab dependence before adding push. Otherwise choose 05. |
| Pixiv fails routinely, both fail, or required browsers cannot pair reliably | Return to 05 and run its browser-save gates. Never export cookies. |

For push, “accepted” would require durable bytes. A queued URL still needs the tab.
For pull, expired URLs or an inferred Zerochan 404 can still enter `needs_browser`.
Let a matching tab resolve that work once. Never silently save a sample.

## 2 · Accept visible one-second polling

Use `GET /v1/jobs/{id}?since=rev` with one request in flight per active view.
Stop when hidden or terminal, refresh on focus, back off offline and send a snapshot
when the cursor is too old. Keep collection lease renewal separate from UI polling.
Six 25-second waits could delay submission in a shared HTTP/1.1 connection pool.
Manager traffic may use different pools. Test submit and cancel latency with six
watching tabs before claiming a particular browser limit.

## 3 · Accept copies and reindex, push back on disposable SQLite

Keep Zerochan’s folder scope and Pixiv’s work scope. Default `dupMode = "copy"`.
Offer `"hardlink"` for immutable originals on one NTFS volume. Explain shared edits.
Verify the existing digest and, without a reliable revision, hash fresh bytes too.
Copy across volumes or on unsupported filesystems. Keep editable sidecars independent.

Adopt `aetherd reindex` for verified placements. A site and work ID cannot identify
missing manga pages, and 05 promises no per-image Zerochan sidecar. Decide in T1a
on a versioned placement manifest for both sites with revision when known, expected
roles/pages, relative names, lengths and hashes. Flag unmatched files for review.
Reindex cannot reconstruct receipts, unfinished jobs or cursors. Back up SQLite.

Adopt bounded `POST /v1/history/lookup` for listing badges in T3. IDs alone support
“seen before”. “Updated” needs a current revision and “here” needs folder context.
Recheck the actual placement before skipping a write.

## 4 · Accept scoped pairing and measured browser support

- Pair each script installation through a local command and manager-owned input.
  Keep its revocable 256-bit token in private GM storage. Derive site scope from
  `X-Aether-Token` for every operation, including health, capabilities and history.
  Reject cross-site job IDs. Avoid entering credentials in a page-hosted shadow tree.
- Bind only `127.0.0.1`, check literal Host and port, disable redirects and omit CORS.
  Auth hides status details. It cannot hide an open port or authenticate the server.
  Assume a trusted single-user PC. A public health string proves no server identity.
- Record actual Origin values for GM requests on Chrome and Firefox with TM and VM
  before tightening Origin checks. Test [Chrome LNA](https://developer.chrome.com/blog/local-network-access)
  allow/deny behavior on both sites. Gate on TM, qualify VM independently.
- Use [`-H windowsgui`](https://pkg.go.dev/cmd/link) for quiet launch while retaining
  a usable console path for pairing and diagnosis. Set [`CREATE_NO_WINDOW`](https://learn.microsoft.com/en-us/windows/win32/procthread/process-creation-flags)
  for FFmpeg and ffprobe. Keep `make daemon-deploy`, stage and verify first, drain,
  stop and wait for exit, rename the old binary for rollback, switch and check health.
  Fail on rename errors. Test interrupted deploys and forced termination.
- Keep `os.Root` and a local archive. Treat [`\\?\`](https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation)
  as an internal Windows path detail. Reject client prefixes. Exercise deep paths,
  junctions, case collisions and FFmpeg against the actual archive volume.

## 5 · Accept crash reconciliation, keep conversion in T5

1. Reserve the destination. Stream to an exclusive sibling temp, hash, sync and close.
   Commit `prepared` with both paths, length and SHA-256 before publishing.
2. Publish without replacement, then commit `saved`. [Root.Rename](https://pkg.go.dev/os#Root.Rename)
   can replace files. Test `Root.Link(temp, final)` followed by unlinking the temp
   on NTFS. This leaves one name even in copy mode. Never precheck then overwrite.
3. On restart adopt a matching final, or publish a verified temp if the final is absent.
   Mark conflicting or missing evidence **Unknown**. Clean only owned temps. Kill
   the process on either side of publication and test a competing file creation.

T2 saves ZIP and frame JSON. T3 repairs them. T5 converts offline with bounded
extraction, generated local names and independent cancellation. Adopt Opus’s
`pad=ceil(iw/2)*2:ceil(ih/2)*2` for odd dimensions. Treat the repeated last frame
as a timing marker requiring verification. In a local FFmpeg 6.1.1 JPEG concat test,
`showinfo` reported **0, 40, 160, 240 ms** at a 1/25 time base for the 40/120/60 ms
fixture with a repeat. This measures timestamps before encoding.
Require ffprobe on the Windows output to show three frames at 0/40/160 ms ending
at 220 ms, plus an odd-delay fixture. A failed encode must leave the pair intact.

## Two questions for the user

1. **Is a paired Windows executable worth a chosen archive folder, download history
   shared across browsers and queued saves that continue after browser exit?** Yes → Companion-First.
   If anyone must be able to install just a userscript, choose Pure Tampermonkey (05).
2. **If yes, must accepted downloads continue after Windows sign-out?** No → use a
   limited logon task with [`PT0S`](https://learn.microsoft.com/en-us/windows/win32/taskschd/tasksettings-executiontimelimit).
   Yes → use NSSM under a dedicated least-privileged account, never LocalSystem.
   Both choices still need a browser for new collection and session-dependent repairs.
