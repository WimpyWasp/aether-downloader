// Locale-aware Pixiv route classification (MV3 bugs #5 and #8). Paths are
// already locale-stripped by the core router; classify() strips again so it
// is safe to call with any URL.
import { stripLocale } from '../../core/nav/router.ts';

export type UserTab = 'artworks' | 'illustrations' | 'manga';
export type SearchMode = 'artworks' | 'illustrations' | 'manga';

export type PixivRoute =
  | { kind: 'artwork'; id: string }
  /** `tag` set → filtered tab the API cannot reproduce: visible results only. */
  | { kind: 'user'; userId: string; tab: UserTab; tag: string | null }
  | { kind: 'bookmarks'; userId: string; tag: string; rest: 'show' | 'hide' }
  | { kind: 'search'; word: string; mode: SearchMode; params: Record<string, string>; startPage: number };

const ID = '([1-9]\\d{0,11})';

function seg(s: string | undefined): string {
  if (!s) return '';
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function classify(url: URL): PixivRoute | null {
  const path = stripLocale(url.pathname).replace(/\/+$/, '') || '/';
  let m = new RegExp(`^/artworks/${ID}$`).exec(path);
  if (m) return { kind: 'artwork', id: m[1]! };

  m = new RegExp(`^/users/${ID}(?:/(artworks|illustrations|manga)(?:/([^/]+))?)?$`).exec(path);
  if (m) return { kind: 'user', userId: m[1]!, tab: (m[2] as UserTab | undefined) ?? 'artworks', tag: m[3] ? seg(m[3]) : null };

  m = new RegExp(`^/users/${ID}/bookmarks/artworks(?:/([^/]+))?$`).exec(path);
  if (m) {
    const tag = m[2] ? seg(m[2]) : (url.searchParams.get('tag') ?? '');
    return { kind: 'bookmarks', userId: m[1]!, tag, rest: url.searchParams.get('rest') === 'hide' ? 'hide' : 'show' };
  }

  m = /^\/tags\/([^/]+)\/(artworks|illustrations|manga)$/.exec(path);
  if (m) {
    const params: Record<string, string> = {};
    url.searchParams.forEach((v, k) => {
      if (k !== 'p') params[k] = v;
    });
    const p = Number.parseInt(url.searchParams.get('p') ?? '1', 10);
    return { kind: 'search', word: seg(m[1]), mode: m[2] as SearchMode, params, startPage: Number.isFinite(p) && p > 0 ? p : 1 };
  }
  // Anything else (novels, following, bookmarks/novels, request, …) gets no bulk action.
  return null;
}

export function routeLabel(r: PixivRoute): string {
  switch (r.kind) {
    case 'artwork':
      return `artwork ${r.id}`;
    case 'user':
      return r.tag ? `user ${r.userId} ${r.tab} #${r.tag}` : `user ${r.userId} ${r.tab}`;
    case 'bookmarks':
      return `bookmarks of ${r.userId}${r.tag ? ` #${r.tag}` : ''}${r.rest === 'hide' ? ' (private)' : ''}`;
    case 'search':
      return `search “${r.word}” (${r.mode})`;
  }
}
