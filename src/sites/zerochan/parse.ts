// Pure Zerochan parsers. No network, no GM, no UI: everything here is
// deterministic over a Document / string so it is fixture-testable.
import type { WorkMeta } from '../../core/ui/preview.ts';

export const FORMATS = ['jpg', 'jpeg', 'png', 'gif', 'webp'] as const;
export type Format = (typeof FORMATS)[number];

// Mirror of the daemon policy (daemon/internal/sites/sites.go). A URL the
// daemon would reject is treated as "no URL" here and resolved from the
// detail page instead.
const STATIC_NAME_RE = /^https:\/\/static\.zerochan\.net\/[A-Za-z0-9._~%+()!',;&@=$-]{0,220}\.full\.([1-9]\d{0,11})\.(jpg|jpeg|png|gif|webp)$/;
const STATIC_HASH_RE = /^https:\/\/static\.zerochan\.net\/full\/\d{1,4}\/\d{1,4}\/([1-9]\d{0,11})\.(jpg|jpeg|png|gif|webp)$/;
// Recognised thumbnail families ONLY: s1..s4 + .240./.600. or /240/ /600/.
const THUMB_NAME_RE = /^https:\/\/s[1-4]\.zerochan\.net\/([A-Za-z0-9._~%+()!',;&@=$-]{0,220})\.(240|600)\.([1-9]\d{0,11})\.(jpg|jpeg|png|gif|webp)$/;
const THUMB_HASH_RE = /^https:\/\/s[1-4]\.zerochan\.net\/(240|600)\/(\d{1,4})\/(\d{1,4})\/([1-9]\d{0,11})\.(jpg|jpeg|png|gif|webp)$/;

export const WORK_ID_RE = /^[1-9]\d{0,11}$/;

/** Is `url` an allowlisted full-size static URL belonging to `workId`? */
export function isValidStaticUrl(url: string, workId: string): boolean {
  const m = STATIC_NAME_RE.exec(url) ?? STATIC_HASH_RE.exec(url);
  return m !== null && m[1] === workId;
}

export interface TitleMeta {
  width: number;
  height: number;
  fileSize: string;
  format: Format;
}

/** `img[title]` such as "2649x3808 3301 KB png" → dimensions, size and format. */
export function parseImgTitle(title: string | null | undefined): TitleMeta | null {
  if (!title) return null;
  const m = /(\d+)\s*[x×✕]\s*(\d+)\s+([\d.]+\s*[kmg]?b)\s+([a-z]+)\b/i.exec(title);
  if (!m) return null;
  const fmt = m[4]!.toLowerCase();
  if (!(FORMATS as readonly string[]).includes(fmt)) return null;
  return {
    width: Number.parseInt(m[1]!, 10),
    height: Number.parseInt(m[2]!, 10),
    fileSize: m[3]!.replace(/\s+/g, ''),
    format: fmt as Format,
  };
}

/**
 * Format-aware thumbnail → full transform (MV3 bug #11). Recognised families
 * only; the extension comes from the real format, never from the thumbnail.
 */
export function thumbToFull(thumbUrl: string, format: Format, workId?: string): string | null {
  let out: string | null = null;
  const n = THUMB_NAME_RE.exec(thumbUrl);
  if (n) out = `https://static.zerochan.net/${n[1]}.full.${n[3]}.${format}`;
  const hm = THUMB_HASH_RE.exec(thumbUrl);
  if (hm) out = `https://static.zerochan.net/full/${hm[2]}/${hm[3]}/${hm[4]}.${format}`;
  if (!out) return null;
  const id = (n?.[3] ?? hm?.[4])!;
  if (workId !== undefined && id !== workId) return null;
  return isValidStaticUrl(out, id) ? out : null;
}

/** 240 → 600 "sample" bucket for hover previews (no full-res fetch on hover). */
export function thumbToSample(thumbUrl: string): string | null {
  const n = THUMB_NAME_RE.exec(thumbUrl);
  if (n) return thumbUrl.replace(/\.240\.(?=\d+\.[a-z]+$)/, '.600.');
  const hm = THUMB_HASH_RE.exec(thumbUrl);
  if (hm) return thumbUrl.replace(/\/240\//, '/600/');
  return null;
}

function absolute(href: string | null | undefined, base: string): string | null {
  if (!href) return null;
  try {
    return new URL(href, base).href;
  } catch {
    return null;
  }
}

/** Numeric work id from a detail link (`/3912345`). */
export function workIdFromHref(href: string | null | undefined, base: string): string | null {
  const abs = absolute(href, base);
  if (!abs) return null;
  const u = new URL(abs);
  if (u.hostname !== 'www.zerochan.net') return null;
  const m = /^\/([1-9]\d{0,11})$/.exec(u.pathname);
  return m ? m[1]! : null;
}

export function thumbSrc(li: Element): string | null {
  const img = li.querySelector('img');
  if (!img) return null;
  return img.getAttribute('data-src') || img.getAttribute('src') || null;
}

export interface ListingItem {
  workId: string;
  thumbUrl: string | null;
  /** Full URL when resolvable without a detail fetch. */
  fullUrl: string | null;
  inferred: boolean;
  meta: TitleMeta | null;
}

export function itemWorkId(li: Element, base: string): string | null {
  for (const a of li.querySelectorAll('a[href]')) {
    const id = workIdFromHref(a.getAttribute('href'), base);
    if (id) return id;
  }
  const d = li.getAttribute('data-id');
  return d && WORK_ID_RE.test(d) ? d : null;
}

/** Parse one `#thumbs > li`. Order: validated static anchor → format-aware transform → unresolved. */
export function parseListingItem(li: Element, base: string): ListingItem | null {
  const workId = itemWorkId(li, base);
  if (!workId) return null;
  const thumbUrl = absolute(thumbSrc(li), base);
  const meta = parseImgTitle(li.querySelector('img')?.getAttribute('title'));
  for (const a of li.querySelectorAll('a[href*="static.zerochan.net"]')) {
    const href = absolute(a.getAttribute('href'), base);
    if (href && isValidStaticUrl(href, workId)) return { workId, thumbUrl, fullUrl: href, inferred: false, meta };
  }
  const fullUrl = thumbUrl && meta ? thumbToFull(thumbUrl, meta.format, workId) : null;
  return { workId, thumbUrl, fullUrl, inferred: fullUrl !== null, meta };
}

/** All listing items of a (live or fetched) document, `#thumbs > li` only. */
export function parseListing(doc: Document, base: string): ListingItem[] {
  const out: ListingItem[] = [];
  const seen = new Set<string>();
  for (const li of doc.querySelectorAll('#thumbs > li')) {
    const it = parseListingItem(li, base);
    if (it && !seen.has(it.workId)) {
      seen.add(it.workId);
      out.push(it);
    }
  }
  return out;
}

export function metaToWorkMeta(m: TitleMeta | null): WorkMeta | null {
  return m ? { width: m.width, height: m.height, fileSize: m.fileSize, format: m.format } : null;
}

// ─── Detail page ─────────────────────────────────────────────────────

function jsonLdContentUrls(doc: Document): string[] {
  const urls: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === 'object') {
      const o = node as Record<string, unknown>;
      if (typeof o['contentUrl'] === 'string') urls.push(o['contentUrl']);
      if (o['@graph']) visit(o['@graph']);
    }
  };
  for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      visit(JSON.parse(s.textContent ?? ''));
    } catch {
      /* malformed JSON-LD: ignore this block */
    }
  }
  return urls;
}

export interface DetailInfo {
  workId: string;
  /** Verified original, or null → "Original unavailable" (no scaled fallback). */
  fullUrl: string | null;
  character: string;
  tags: string[];
  width?: number;
  height?: number;
}

/** Detail page `/<id>`: `#large a`, `a.download-button`, then JSON-LD (object, array, @graph). */
export function parseDetail(doc: Document, url: string): DetailInfo | null {
  const m = /^\/([1-9]\d{0,11})$/.exec(new URL(url).pathname);
  if (!m) return null;
  const workId = m[1]!;
  const candidates: string[] = [];
  for (const a of doc.querySelectorAll('#large a[href], a.download-button[href]')) {
    const href = absolute(a.getAttribute('href'), url);
    if (href) candidates.push(href);
  }
  candidates.push(...jsonLdContentUrls(doc));
  const fullUrl = candidates.find((c) => isValidStaticUrl(c, workId)) ?? null;
  const largeImg = doc.querySelector('#large img');
  const meta = parseImgTitle(largeImg?.getAttribute('title') ?? largeImg?.getAttribute('alt'));
  const tags = [...doc.querySelectorAll('#tags li a, ul#tags a')]
    .map((a) => a.textContent?.trim() ?? '')
    .filter((t, i, all) => t && all.indexOf(t) === i);
  return {
    workId,
    fullUrl,
    character: extractCharacter(doc),
    tags,
    ...(meta ? { width: meta.width, height: meta.height } : {}),
  };
}

/** Is this document a detail page (path + any of the three markers)? */
export function isDetailDocument(doc: Document, url: string): boolean {
  if (!/^\/[1-9]\d{0,11}$/.test(new URL(url).pathname)) return false;
  return !!doc.querySelector('#large, a.download-button, script[type="application/ld+json"]');
}

/** The most specific tag (last breadcrumb), else the heading. Raw text: the daemon sanitises paths. */
export function extractCharacter(doc: Document): string {
  const crumbs = doc.querySelectorAll('nav.breadcrumbs a, .breadcrumbs a, #breadcrumbs a');
  const last = crumbs[crumbs.length - 1]?.textContent?.trim();
  if (last) return last;
  const h1 = doc.querySelector('#content h1, h1')?.textContent?.trim();
  return h1 ?? '';
}

// ─── Crawl stop reasons ──────────────────────────────────────────────

export type StopReason = 'end' | 'cloudflare_challenge' | 'login_required' | 'unexpected_markup' | 'repeated_page' | 'http_error';

export interface PageClass {
  stop: StopReason | null;
  items: ListingItem[];
}

/** Classify a fetched listing page; `seen` = work ids from earlier pages. */
export function classifyListingPage(status: number, finalUrl: string, html: string, seen: ReadonlySet<string>): PageClass {
  const challenge = /cf-chl-|challenge-platform|cf_chl_opt|<title>\s*Just a moment/i.test(html);
  if (challenge || ((status === 403 || status === 503) && /cloudflare/i.test(html))) return { stop: 'cloudflare_challenge', items: [] };
  let path = '';
  try {
    path = new URL(finalUrl).pathname;
  } catch {
    /* keep empty */
  }
  if (/^\/(login|register)\b/.test(path)) return { stop: 'login_required', items: [] };
  if (status !== 200) return { stop: 'http_error', items: [] };
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const grid = doc.querySelector('#thumbs');
  if (!grid) {
    if (doc.querySelector('form[action*="login"] input[type="password"]')) return { stop: 'login_required', items: [] };
    return { stop: 'unexpected_markup', items: [] };
  }
  const items = parseListing(doc, finalUrl);
  if (items.length === 0) {
    // A populated grid that yields no valid work is a markup change, not the
    // end of the listing; only a genuinely empty grid means "no more pages".
    if (grid.childElementCount || grid.textContent?.trim()) return { stop: 'unexpected_markup', items: [] };
    return { stop: 'end', items };
  }
  if (items.every((i) => seen.has(i.workId))) return { stop: 'repeated_page', items: [] };
  return { stop: null, items };
}

/** Page `p` of the current listing, preserving every other query param. */
export function pageUrl(current: string, p: number): string {
  const u = new URL(current);
  u.searchParams.set('p', String(p));
  u.hash = '';
  return u.href;
}

export function currentPage(url: string): number {
  const p = Number.parseInt(new URL(url).searchParams.get('p') ?? '1', 10);
  return Number.isFinite(p) && p > 0 ? p : 1;
}
