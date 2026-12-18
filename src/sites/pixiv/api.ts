// Same-origin Pixiv /ajax/* client (cookies via page fetch, paced ≥ 500 ms,
// cross-tab 429 cooldown). Illust bodies are cached in a bounded LRU so the
// hover preview can read metadata synchronously.
import { LRU } from '../../core/lru.ts';
import { siteFetch } from '../../core/net/http.ts';
import { RateLimiter } from '../../core/net/rate-limit.ts';

export const HOST = 'www.pixiv.net';
export const ORIGIN = `https://${HOST}`;
export const SPACING_MS = 500;
export const ARTWORK_CACHE_SIZE = 200;

export interface PixivTag {
  tag: string;
  translation?: { en?: string };
}

export interface IllustBody {
  id?: string;
  illustId?: string;
  title?: string;
  illustTitle?: string;
  description?: string;
  illustComment?: string;
  illustType: number;
  createDate?: string;
  uploadDate?: string;
  urls?: { mini?: string | null; thumb?: string | null; small?: string | null; regular?: string | null; original?: string | null };
  tags?: { tags?: PixivTag[] };
  userId: string;
  userName: string;
  width?: number;
  height?: number;
  pageCount?: number;
  bookmarkCount?: number;
  likeCount?: number;
  viewCount?: number;
  aiType?: number;
}

export interface PageBody {
  urls: { original?: string | null; regular?: string | null };
  width?: number;
  height?: number;
}

export interface UgoiraMetaBody {
  src?: string | null;
  originalSrc?: string | null;
  mime_type?: string;
  frames?: Array<{ file: string; delay: number }>;
}

export class PixivApiError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
    message: string,
    /** Pixiv's own error text from the JSON body ('' when none). */
    readonly pixivMessage = '',
  ) {
    super(`${path}: ${message}`);
    this.name = 'PixivApiError';
  }
}

export type JsonFetcher = (path: string, signal?: AbortSignal) => Promise<unknown>;

/** Pixiv's own short error text from a JSON body ({error, message}), if any. */
function pixivMessage(text: string): string {
  try {
    const j = JSON.parse(text) as { message?: unknown } | null;
    return j && typeof j.message === 'string' ? j.message.slice(0, 200) : '';
  } catch {
    return '';
  }
}

export function limitedJsonFetcher(limiter: RateLimiter): JsonFetcher {
  return async (path, signal) => {
    const res = await siteFetch(ORIGIN + path, limiter, signal, 'application/json');
    if (res.status !== 200) {
      const msg = pixivMessage(res.text);
      throw new PixivApiError(path, res.status, msg ? `HTTP ${res.status}: ${msg}` : `HTTP ${res.status}`, msg);
    }
    try {
      return JSON.parse(res.text) as unknown;
    } catch {
      throw new PixivApiError(path, res.status, 'invalid JSON');
    }
  };
}

export function createLimiter(): RateLimiter {
  return new RateLimiter(HOST, SPACING_MS);
}

export class PixivApi {
  readonly artworkCache = new LRU<string, IllustBody>(ARTWORK_CACHE_SIZE);

  constructor(private readonly fetchJson: JsonFetcher) {}

  private async body<T>(path: string, signal?: AbortSignal): Promise<T> {
    const json = (await this.fetchJson(path, signal)) as { error?: boolean; message?: string; body?: T } | null;
    if (!json || json.error || json.body === undefined || json.body === null) {
      throw new PixivApiError(path, 200, json?.message || 'error response', typeof json?.message === 'string' ? json.message.slice(0, 200) : '');
    }
    return json.body;
  }

  async illust(id: string, signal?: AbortSignal): Promise<IllustBody> {
    const hit = this.artworkCache.get(id);
    if (hit) return hit;
    const b = await this.body<IllustBody>(`/ajax/illust/${id}`, signal);
    this.artworkCache.set(id, b);
    return b;
  }

  pages(id: string, signal?: AbortSignal): Promise<PageBody[]> {
    return this.body<PageBody[]>(`/ajax/illust/${id}/pages`, signal);
  }

  ugoiraMeta(id: string, signal?: AbortSignal): Promise<UgoiraMetaBody> {
    return this.body<UgoiraMetaBody>(`/ajax/illust/${id}/ugoira_meta`, signal);
  }

  profileAll(userId: string, signal?: AbortSignal): Promise<{ illusts?: Record<string, unknown> | unknown[]; manga?: Record<string, unknown> | unknown[] }> {
    return this.body(`/ajax/user/${userId}/profile/all`, signal);
  }

  bookmarks(userId: string, tag: string, rest: 'show' | 'hide', offset: number, limit: number, signal?: AbortSignal): Promise<{ works: Array<{ id: string | number }>; total: number }> {
    const q = new URLSearchParams({ tag, offset: String(offset), limit: String(limit), rest });
    return this.body(`/ajax/user/${userId}/illusts/bookmarks?${q}`, signal);
  }

  search(word: string, mode: string, params: Record<string, string>, p: number, signal?: AbortSignal): Promise<Record<string, { data?: Array<{ id: string | number }>; total?: number } | undefined>> {
    const q = new URLSearchParams({ ...params, word, p: String(p) });
    return this.body(`/ajax/search/${mode}/${encodeURIComponent(word)}?${q}`, signal);
  }
}
