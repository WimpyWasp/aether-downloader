// Pixiv work resolution and batch id collection. Resolution never guesses:
// multi-page works require /pages (MV3 bug #7), ugoira requires ugoira_meta
// with originalSrc (bug #9), and every failure is an explicit result.
import type { PixivMeta, UgoiraFrame, WorkFacts } from '../../core/daemon/types.ts';
import { RateLimitedError } from '../../core/net/http.ts';
import { PixivApiError, type IllustBody, type PixivApi } from './api.ts';
import type { PixivRoute } from './routes.ts';

export type FailReason =
  | 'illust_unavailable'
  | 'original_unavailable'
  | 'pages_unavailable'
  | 'pages_incomplete'
  | 'ugoira_meta_unavailable'
  | 'ugoira_original_missing'
  | 'ugoira_frames_missing';

export interface WorkFailure {
  ok: false;
  workId: string;
  reason: FailReason;
  detail?: string;
  /** HTTP status of the failed Pixiv request (200 for an {error:true} body). */
  status?: number;
  /** Pixiv's own error text, verbatim (short; no guessing of the cause). */
  message?: string;
  /** Set when Pixiv answered 429: the shared cooldown ends at this epoch ms. */
  rateLimitedUntil?: number;
}

export type WorkResult = { ok: true; work: WorkFacts } | WorkFailure;

/**
 * A failed single-click resolution as an error: a 429 becomes a
 * RateLimitedError (the batch crawl keeps getting a plain result and goes
 * on), anything else carries the HTTP status and Pixiv's own message.
 */
export function singleError(r: WorkFailure): Error {
  if (r.rateLimitedUntil) return new RateLimitedError(r.rateLimitedUntil);
  const parts = [r.reason.replace(/_/g, ' ')];
  if (r.status && r.status !== 200) parts.push(`HTTP ${r.status}`);
  if (r.message) parts.push(`Pixiv: ${r.message}`);
  else if (r.detail && !r.status) parts.push(r.detail);
  return new Error(`#${r.workId}: ${parts.join(' — ')}`);
}

export function workType(illustType: number): PixivMeta['type'] {
  return illustType === 2 ? 'ugoira' : illustType === 1 ? 'manga' : 'illustration';
}

/** Pixiv illust body → daemon facts (everything except outputs/ugoira). */
export function toPixivMeta(b: IllustBody): PixivMeta {
  const tags = b.tags?.tags ?? [];
  return {
    userId: String(b.userId),
    userName: b.userName ?? '',
    type: workType(b.illustType),
    ...(b.aiType === 2 ? { aiGenerated: true } : {}),
    ...(tags.length ? { tags: tags.map((t) => t.tag), tagsTranslated: tags.map((t) => t.translation?.en || t.tag) } : {}),
    ...((b.description ?? b.illustComment) ? { description: b.description ?? b.illustComment } : {}),
    ...(b.width ? { width: b.width } : {}),
    ...(b.height ? { height: b.height } : {}),
    pageCount: b.pageCount ?? 1,
    ...(b.bookmarkCount ? { bookmarks: b.bookmarkCount } : {}),
    ...(b.likeCount ? { likes: b.likeCount } : {}),
    ...(b.viewCount ? { views: b.viewCount } : {}),
    ...(b.createDate ? { createDate: b.createDate } : {}),
    ...(b.uploadDate ? { uploadDate: b.uploadDate } : {}),
  };
}

function errDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Failure result for a caught Pixiv request error (never rethrows). */
function failure(id: string, reason: FailReason, err: unknown): WorkFailure {
  const f: WorkFailure = { ok: false, workId: id, reason, detail: errDetail(err) };
  if (err instanceof RateLimitedError) {
    f.status = 429;
    f.rateLimitedUntil = err.until;
  } else if (err instanceof PixivApiError) {
    f.status = err.status;
    if (err.pixivMessage) f.message = err.pixivMessage;
  }
  return f;
}

/** A non-empty frame table of {file, delay} entries, or null. */
function validFrames(raw: unknown): UgoiraFrame[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10000) return null;
  const out: UgoiraFrame[] = [];
  for (const f of raw as unknown[]) {
    if (!f || typeof f !== 'object') return null;
    const { file, delay } = f as { file?: unknown; delay?: unknown };
    if (typeof file !== 'string' || file === '' || typeof delay !== 'number' || !Number.isSafeInteger(delay) || delay < 0) return null;
    out.push({ file, delay });
  }
  return out;
}

export async function resolveWork(id: string, api: PixivApi, signal?: AbortSignal): Promise<WorkResult> {
  let b: IllustBody;
  try {
    b = await api.illust(id, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    return failure(id, 'illust_unavailable', err);
  }
  const meta = toPixivMeta(b);
  const title = b.title ?? b.illustTitle ?? '';
  const base = { workId: id, ...(title ? { title } : {}) };

  if (meta.type === 'ugoira') {
    let u;
    try {
      u = await api.ugoiraMeta(id, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      return failure(id, 'ugoira_meta_unavailable', err);
    }
    if (!u.originalSrc) return { ok: false, workId: id, reason: 'ugoira_original_missing' };
    // The daemon cannot rebuild an animation without its frame table: never
    // substitute an empty one.
    const frames = validFrames(u.frames);
    if (!frames) return { ok: false, workId: id, reason: 'ugoira_frames_missing' };
    return {
      ok: true,
      work: {
        ...base,
        outputs: [{ page: 0, url: u.originalSrc }],
        pixiv: { ...meta, pageCount: 1, ugoira: { mime_type: u.mime_type ?? 'image/jpeg', frames } },
      },
    };
  }

  const count = b.pageCount ?? 1;
  if (count > 1) {
    let pages;
    try {
      pages = await api.pages(id, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      return failure(id, 'pages_unavailable', err);
    }
    const urls = pages.map((p) => p.urls.original ?? null);
    if (urls.length < count || urls.some((u) => !u)) return { ok: false, workId: id, reason: 'pages_incomplete', detail: `${urls.filter(Boolean).length}/${count}` };
    return { ok: true, work: { ...base, outputs: urls.map((url, page) => ({ page, url: url! })), pixiv: { ...meta, pageCount: urls.length } } };
  }

  const original = b.urls?.original;
  if (!original) return { ok: false, workId: id, reason: 'original_unavailable' };
  return { ok: true, work: { ...base, outputs: [{ page: 0, url: original }], pixiv: meta } };
}

// ─── Batch id collection ─────────────────────────────────────────────

export const BOOKMARK_PAGE = 48;

export interface IdCollection {
  ids: string[];
  /** 'api' = reproduces the screen; 'visible' = labelled DOM fallback. */
  source: 'api' | 'visible';
}

function keysOf(v: Record<string, unknown> | unknown[] | undefined): string[] {
  if (!v || Array.isArray(v)) return [];
  return Object.keys(v);
}

/** Ids for a batch route through the API. Throws when the API cannot serve it. */
export async function collectIds(route: Exclude<PixivRoute, { kind: 'artwork' }>, api: PixivApi, maxPages: number, signal?: AbortSignal): Promise<string[]> {
  const ids: string[] = [];
  const push = (id: unknown): void => {
    const s = String(id);
    if (/^[1-9]\d{0,11}$/.test(s) && !ids.includes(s)) ids.push(s);
  };
  switch (route.kind) {
    case 'user': {
      if (route.tag) throw new Error('tag-filtered user tab');
      const all = await api.profileAll(route.userId, signal);
      const want = route.tab === 'illustrations' ? keysOf(all.illusts) : route.tab === 'manga' ? keysOf(all.manga) : [...keysOf(all.illusts), ...keysOf(all.manga)];
      want.sort((a, b) => Number(b) - Number(a)).forEach(push);
      return ids;
    }
    case 'bookmarks': {
      for (let p = 0; p < maxPages; p++) {
        const offset = p * BOOKMARK_PAGE;
        const body = await api.bookmarks(route.userId, route.tag, route.rest, offset, BOOKMARK_PAGE, signal);
        if (!body.works.length) break;
        body.works.forEach((w) => push(w.id));
        if (offset + BOOKMARK_PAGE >= body.total) break;
      }
      return ids;
    }
    case 'search': {
      const key = route.mode === 'artworks' ? 'illustManga' : route.mode === 'illustrations' ? 'illust' : 'manga';
      for (let i = 0; i < maxPages; i++) {
        const body = await api.search(route.word, route.mode, route.params, route.startPage + i, signal);
        const data = body[key]?.data ?? [];
        if (!data.length) break;
        data.forEach((w) => push(w.id));
      }
      return ids;
    }
  }
}

// Regions that are never the result grid: chrome, sidebars and recommendation
// / related-works rails (by tag, role, id, class, aria-label or test id).
const EXCLUDED_TAGS = new Set(['NAV', 'ASIDE', 'HEADER', 'FOOTER', 'DIALOG']);
const EXCLUDED_ROLES = new Set(['navigation', 'complementary', 'banner', 'contentinfo', 'dialog']);
const EXCLUDED_HINT = /recommend|related|similar|popular|ranking|sidebar|おすすめ|関連/i;

function isExcludedRegion(el: Element): boolean {
  if (EXCLUDED_TAGS.has(el.tagName)) return true;
  const role = el.getAttribute('role');
  if (role && EXCLUDED_ROLES.has(role)) return true;
  const hints = [el.id, el.getAttribute('class'), el.getAttribute('aria-label'), el.getAttribute('data-testid'), el.getAttribute('data-gtm-label')];
  return hints.some((v) => !!v && EXCLUDED_HINT.test(v));
}

/** True when `el` (or an ancestor up to, not including, `scope`) is excluded. */
function inExcludedRegion(el: Element, scope: Element): boolean {
  for (let n: Element | null = el; n && n !== scope; n = n.parentElement) if (isExcludedRegion(n)) return true;
  return false;
}

const ARTWORK_ID_RE = /\/artworks\/([1-9]\d{0,11})(?:[/?#]|$)/;

/**
 * "Visible results only": artwork ids rendered in the main result grid — the
 * list with the most artwork links inside <main>, outside nav / aside /
 * header / footer and recommendation or related-works regions. Returns []
 * (decline the bulk action) when no <main> exists or no single grid can be
 * identified confidently; it never falls back to the whole document.
 */
export function visibleIds(doc: Document): string[] {
  const scope = doc.querySelector('main');
  if (!scope || inExcludedRegion(scope, doc.documentElement)) return [];
  let best: Element | null = null;
  let bestCount = 0;
  let tie = false;
  for (const ul of scope.querySelectorAll('ul')) {
    if (inExcludedRegion(ul, scope)) continue;
    // Direct items only, so a wrapper list does not out-count its grid.
    const n = [...ul.querySelectorAll(':scope > li a[href*="/artworks/"]')].filter((a) => !inExcludedRegion(a, ul)).length;
    if (n === 0) continue;
    if (n > bestCount) {
      best = ul;
      bestCount = n;
      tie = false;
    } else if (n === bestCount && !best?.contains(ul) && !ul.contains(best)) {
      tie = true;
    }
  }
  if (!best || tie) return [];
  const ids: string[] = [];
  for (const a of best.querySelectorAll(':scope > li a[href*="/artworks/"]')) {
    if (inExcludedRegion(a, best)) continue;
    const m = ARTWORK_ID_RE.exec(a.getAttribute('href') ?? '');
    if (m && !ids.includes(m[1]!)) ids.push(m[1]!);
  }
  return ids;
}

export async function collectBatch(route: Exclude<PixivRoute, { kind: 'artwork' }>, api: PixivApi, maxPages: number, doc: Document, signal?: AbortSignal): Promise<IdCollection> {
  try {
    const ids = await collectIds(route, api, maxPages, signal);
    if (ids.length) return { ids, source: 'api' };
  } catch (err) {
    if (signal?.aborted) throw err;
  }
  return { ids: visibleIds(doc), source: 'visible' };
}

// ─── Thumbnail helpers ───────────────────────────────────────────────

const THUMB_RE = /\/img\/(\d{4}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d{2})\/([1-9]\d{0,11}(?:-[0-9a-f]{32})?)_p(\d+)/;

/** Any pximg thumbnail → the regular 1200 px master of the same page. */
export function thumbToRegular(src: string): string | null {
  const m = THUMB_RE.exec(src);
  return m ? `https://i.pximg.net/img-master/img/${m[1]}/${m[2]}_p${m[3]}_master1200.jpg` : null;
}

export function artworkIdFromHref(href: string | null | undefined): string | null {
  const m = /\/artworks\/([1-9]\d{0,11})(?:[/?#]|$)/.exec(href ?? '');
  return m ? m[1]! : null;
}
