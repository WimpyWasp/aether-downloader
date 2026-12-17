// Zerochan collection: same-origin HTML pagination with explicit stop reasons,
// work → WorkFacts mapping, one-shot detail lookups, and needs_browser repair.
import type { CollectedPage } from '../../core/app.ts';
import type { DaemonClient } from '../../core/daemon/client.ts';
import { repairOutput } from '../../core/daemon/submit.ts';
import type { Job, WorkFacts } from '../../core/daemon/types.ts';
import { siteFetch } from '../../core/net/http.ts';
import { RateLimiter } from '../../core/net/rate-limit.ts';
import { classifyListingPage, pageUrl, parseDetail, type DetailInfo, type ListingItem, type StopReason } from './parse.ts';

export const HOST = 'www.zerochan.net';
export const ORIGIN = `https://${HOST}`;
/** Browser metadata spacing for www.zerochan.net (≥ 1,000 ms). */
export const SPACING_MS = 1000;
export const MAX_PAGES_CAP = 50;

export function createLimiter(): RateLimiter {
  return new RateLimiter(HOST, SPACING_MS);
}

export function toWorkFacts(workId: string, url: string, inferred: boolean, character: string, extra: { tags?: string[]; width?: number; height?: number } = {}): WorkFacts {
  return {
    workId,
    outputs: [{ page: 0, url, ...(inferred ? { inferred: true } : {}) }],
    zerochan: {
      ...(character ? { character, tag: character } : {}),
      ...(extra.tags?.length ? { tags: extra.tags } : {}),
      ...(extra.width ? { width: extra.width } : {}),
      ...(extra.height ? { height: extra.height } : {}),
    },
  };
}

/** One rate-limited same-origin fetch of `/<workId>` → verified original. */
export async function fetchDetail(workId: string, limiter: RateLimiter, signal?: AbortSignal): Promise<DetailInfo | null> {
  const url = `${ORIGIN}/${workId}`;
  const res = await siteFetch(url, limiter, signal);
  if (res.status !== 200) return null;
  return parseDetail(new DOMParser().parseFromString(res.text, 'text/html'), url);
}

export type Resolved = { ok: true; work: WorkFacts } | { ok: false; workId: string; reason: 'original_unavailable' };

/** Listing item → facts; unresolved items cost one detail lookup. */
export async function resolveItem(item: ListingItem, character: string, limiter: RateLimiter, signal?: AbortSignal): Promise<Resolved> {
  const dims = item.meta ? { width: item.meta.width, height: item.meta.height } : {};
  if (item.fullUrl) return { ok: true, work: toWorkFacts(item.workId, item.fullUrl, item.inferred, character, dims) };
  const d = await fetchDetail(item.workId, limiter, signal);
  if (!d?.fullUrl) return { ok: false, workId: item.workId, reason: 'original_unavailable' };
  return { ok: true, work: toWorkFacts(item.workId, d.fullUrl, false, character, { ...dims, tags: d.tags }) };
}

export interface PageFetcher {
  (url: string, signal?: AbortSignal): Promise<{ status: number; url: string; text: string }>;
}

/**
 * Pages after the current one (the review already covered page 1 from the
 * live DOM). Stops on the first explicit reason and remembers it.
 */
export class ListingCrawler implements AsyncIterable<CollectedPage> {
  stopReason: StopReason | null = null;
  lastPage: number;
  unavailable: string[] = [];
  private readonly seen: Set<string>;

  constructor(
    private readonly startUrl: string,
    private readonly startPage: number,
    private readonly maxPages: number,
    firstPageIds: Iterable<string>,
    private readonly character: string,
    private readonly limiter: RateLimiter,
    private readonly fetchPage: PageFetcher,
    private readonly signal?: AbortSignal,
    private readonly checkpoint?: () => Promise<void>,
  ) {
    this.lastPage = startPage;
    this.seen = new Set(firstPageIds);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<CollectedPage> {
    for (let i = 1; i < this.maxPages; i++) {
      const p = this.startPage + i;
      await this.checkpoint?.();
      const res = await this.fetchPage(pageUrl(this.startUrl, p), this.signal);
      const cls = classifyListingPage(res.status, res.url, res.text, this.seen);
      if (cls.stop) {
        this.stopReason = cls.stop;
        return;
      }
      const works: WorkFacts[] = [];
      for (const it of cls.items) {
        if (this.seen.has(it.workId)) continue;
        this.seen.add(it.workId);
        await this.checkpoint?.();
        const r = await resolveItem(it, this.character, this.limiter, this.signal);
        if (r.ok) works.push(r.work);
        else this.unavailable.push(r.workId);
      }
      this.lastPage = p;
      yield { works, cursor: { page: p } };
    }
  }
}

export function limitedFetcher(limiter: RateLimiter): PageFetcher {
  return (url, signal) => siteFetch(url, limiter, signal);
}

/**
 * needs_browser repair: for each output the daemon could not fetch from an
 * inferred URL, one rate-limited detail lookup, then `repair` with the
 * verified original. Each output is attempted at most once per tab.
 */
export async function repairNeedsBrowser(job: Job, client: DaemonClient, limiter: RateLimiter, attempted: Set<number>, signal?: AbortSignal): Promise<{ repaired: number; unavailable: number }> {
  let repaired = 0;
  let unavailable = 0;
  for (const need of job.needsBrowser ?? []) {
    if (attempted.has(need.outputId)) continue;
    attempted.add(need.outputId);
    const d = await fetchDetail(need.workId, limiter, signal);
    if (!d?.fullUrl) {
      unavailable++;
      continue;
    }
    await repairOutput(client, job.id, need.outputId, d.fullUrl);
    repaired++;
  }
  return { repaired, unavailable };
}
