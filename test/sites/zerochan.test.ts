import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RateLimiter } from '../../src/core/net/rate-limit.ts';
import { ListingCrawler, repairNeedsBrowser, resolveItem, toWorkFacts } from '../../src/sites/zerochan/collect.ts';
import {
  classifyListingPage,
  isDetailDocument,
  pageUrl,
  parseDetail,
  parseImgTitle,
  parseListing,
  thumbToFull,
  thumbToSample,
} from '../../src/sites/zerochan/parse.ts';
import { fakeTransport, job, readyClient, res } from '../helpers/daemon.ts';
import { installGm, type GmStub } from '../helpers/gm.ts';

const BASE = 'https://www.zerochan.net/Hatsune+Miku?s=fav&p=1';
const doc = (html: string): Document => new DOMParser().parseFromString(html, 'text/html');

const LISTING = `<!doctype html><html><head><title>Hatsune Miku</title></head><body>
<nav class="breadcrumbs"><a href="/">Zerochan</a><a href="/VOCALOID">VOCALOID</a><a href="/Hatsune+Miku">Hatsune Miku</a></nav>
<ul id="thumbs" class="medium-thumbs">
  <li data-id="3912345"><a class="thumb" href="/3912345"><img src="https://s1.zerochan.net/Hatsune.Miku.240.3912345.jpg" title="2649x3808 3301 KB png"></a></li>
  <li data-id="3912346"><a class="thumb" href="/3912346"><img data-src="https://s3.zerochan.net/240/12/34/3912346.jpg" src="data:image/gif;base64,R0lGOD" title="1200x1800 800 KB webp"></a></li>
  <li data-id="3912347"><a class="thumb" href="/3912347"><img src="https://s2.zerochan.net/Kuroko,.Tetsuya.600.3912347.jpg" title="900x900 200 KB jpg"></a>
      <a href="https://static.zerochan.net/Kuroko,.Tetsuya.full.3912347.jpeg" class="download">dl</a></li>
  <li data-id="3912348"><a class="thumb" href="/3912348"><img src="https://s9.zerochan.net/Odd.240.3912348.jpg" title="10x10 1 KB png"></a></li>
  <li data-id="3912349"><a class="thumb" href="/3912349"><img src="https://s1.zerochan.net/NoTitle.240.3912349.jpg"></a></li>
  <li class="ad"><a href="https://ads.example/x"><img src="https://ads.example/x.png"></a></li>
</ul></body></html>`;

describe('format-aware thumbnail transform', () => {
  it.each([
    ['https://s1.zerochan.net/Hatsune.Miku.240.3912345.jpg', 'png', 'https://static.zerochan.net/Hatsune.Miku.full.3912345.png'],
    ['https://s4.zerochan.net/Hatsune.Miku.600.3912345.jpg', 'webp', 'https://static.zerochan.net/Hatsune.Miku.full.3912345.webp'],
    ['https://s2.zerochan.net/Perth.%28Kantai.Collection%29.240.3912345.png', 'jpg', 'https://static.zerochan.net/Perth.%28Kantai.Collection%29.full.3912345.jpg'],
    ['https://s3.zerochan.net/240/12/34/3912345.jpg', 'png', 'https://static.zerochan.net/full/12/34/3912345.png'],
    ['https://s1.zerochan.net/600/1/2/3912345.webp', 'jpg', 'https://static.zerochan.net/full/1/2/3912345.jpg'],
  ] as const)('%s + %s', (thumb, fmt, want) => {
    expect(thumbToFull(thumb, fmt, '3912345')).toBe(want);
  });

  it.each([
    'https://s5.zerochan.net/Hatsune.Miku.240.3912345.jpg', // unknown shard
    'https://static.zerochan.net/Hatsune.Miku.240.3912345.jpg', // not a thumb host
    'https://s1.zerochan.net/Hatsune.Miku.480.3912345.jpg', // unknown bucket
    'http://s1.zerochan.net/Hatsune.Miku.240.3912345.jpg',
  ])('rejects unrecognised family %s', (thumb) => {
    expect(thumbToFull(thumb, 'png')).toBeNull();
  });

  it('rejects a thumbnail of another work id', () => {
    expect(thumbToFull('https://s1.zerochan.net/X.240.111.jpg', 'png', '222')).toBeNull();
  });

  it('parses img[title] formats and refuses unknown formats', () => {
    expect(parseImgTitle('2649x3808 3301 KB png')).toEqual({ width: 2649, height: 3808, fileSize: '3301KB', format: 'png' });
    expect(parseImgTitle('1200×1800 1.2 MB WEBP')?.format).toBe('webp');
    expect(parseImgTitle('1200x1800 1 MB svg')).toBeNull();
    expect(parseImgTitle(null)).toBeNull();
  });

  it('hover sample is the 600 bucket, never full-res', () => {
    expect(thumbToSample('https://s1.zerochan.net/Hatsune.Miku.240.3912345.jpg')).toBe('https://s1.zerochan.net/Hatsune.Miku.600.3912345.jpg');
    expect(thumbToSample('https://s3.zerochan.net/240/12/34/3912345.jpg')).toBe('https://s3.zerochan.net/600/12/34/3912345.jpg');
  });

  it('listing: explicit static link wins (not inferred), transform is inferred, unknown stays unresolved', () => {
    const items = parseListing(doc(LISTING), BASE);
    const by = Object.fromEntries(items.map((i) => [i.workId, i]));
    expect(items.map((i) => i.workId)).toEqual(['3912345', '3912346', '3912347', '3912348', '3912349']);
    expect(by['3912345']).toMatchObject({ fullUrl: 'https://static.zerochan.net/Hatsune.Miku.full.3912345.png', inferred: true });
    expect(by['3912346']).toMatchObject({ fullUrl: 'https://static.zerochan.net/full/12/34/3912346.webp', inferred: true });
    expect(by['3912347']).toMatchObject({ fullUrl: 'https://static.zerochan.net/Kuroko,.Tetsuya.full.3912347.jpeg', inferred: false });
    expect(by['3912348']!.fullUrl).toBeNull(); // s9: unrecognised
    expect(by['3912349']!.fullUrl).toBeNull(); // no title → format unknown
    const w = toWorkFacts('3912345', by['3912345']!.fullUrl!, true, 'Hatsune Miku', { width: 2649, height: 3808 });
    expect(w).toEqual({
      workId: '3912345',
      outputs: [{ page: 0, url: 'https://static.zerochan.net/Hatsune.Miku.full.3912345.png', inferred: true }],
      zerochan: { character: 'Hatsune Miku', tag: 'Hatsune Miku', width: 2649, height: 3808 },
    });
  });
});

describe('detail page', () => {
  const detailUrl = 'https://www.zerochan.net/3912345';
  const crumbs = '<nav class="breadcrumbs"><a href="/">Z</a><a href="/Hatsune+Miku">Hatsune Miku</a></nav>';

  it('extracts the numeric work id and the #large original', () => {
    const d = parseDetail(doc(`${crumbs}<div id="large"><a href="https://static.zerochan.net/Hatsune.Miku.full.3912345.png"><img src="https://s1.zerochan.net/Hatsune.Miku.600.3912345.jpg" title="2649x3808 3301 KB png"></a></div>`), detailUrl);
    expect(d).toMatchObject({ workId: '3912345', fullUrl: 'https://static.zerochan.net/Hatsune.Miku.full.3912345.png', character: 'Hatsune Miku', width: 2649, height: 3808 });
  });

  it('falls back to JSON-LD @graph', () => {
    const ld = { '@context': 'https://schema.org', '@graph': [{ '@type': 'WebPage' }, { '@type': 'ImageObject', contentUrl: 'https://static.zerochan.net/full/12/34/3912345.webp' }] };
    const d = parseDetail(doc(`<script type="application/ld+json">${JSON.stringify(ld)}</script>`), detailUrl);
    expect(d?.fullUrl).toBe('https://static.zerochan.net/full/12/34/3912345.webp');
  });

  it('falls back to a JSON-LD array (and survives a malformed block)', () => {
    const arr = [{ '@type': 'BreadcrumbList' }, { '@type': 'ImageObject', contentUrl: 'https://static.zerochan.net/Hatsune.Miku.full.3912345.jpg' }];
    const d = parseDetail(doc(`<script type="application/ld+json">{oops</script><script type="application/ld+json">${JSON.stringify(arr)}</script>`), detailUrl);
    expect(d?.fullUrl).toBe('https://static.zerochan.net/Hatsune.Miku.full.3912345.jpg');
    expect(isDetailDocument(doc(`<script type="application/ld+json">${JSON.stringify(arr)}</script>`), detailUrl)).toBe(true);
  });

  it('accepts a.download-button and rejects another work’s URL', () => {
    const d = parseDetail(doc('<a class="download-button" href="https://static.zerochan.net/X.full.999.png">x</a><a class="download-button" href="https://static.zerochan.net/X.full.3912345.png">y</a>'), detailUrl);
    expect(d?.fullUrl).toBe('https://static.zerochan.net/X.full.3912345.png');
  });

  it('never falls back to the scaled preview image', () => {
    const d = parseDetail(doc('<div id="large"><img src="https://s1.zerochan.net/Hatsune.Miku.600.3912345.jpg"></div>'), detailUrl);
    expect(d?.workId).toBe('3912345');
    expect(d?.fullUrl).toBeNull();
  });

  it('is not a detail page off a numeric path', () => {
    expect(parseDetail(doc('<div id="large"></div>'), 'https://www.zerochan.net/Hatsune+Miku')).toBeNull();
  });
});

describe('listing crawl stop reasons', () => {
  const seen = new Set(['3912345']);
  it.each([
    ['cloudflare challenge', 503, '<html><head><title>Just a moment...</title></head><body><div id="challenge-platform"></div></body></html>', 'cloudflare_challenge'],
    ['http error', 500, '<html></html>', 'http_error'],
    ['unexpected markup', 200, '<html><body><div id="content">maintenance</div></body></html>', 'unexpected_markup'],
    ['unparsed items', 200, '<ul id="thumbs"><li>changed</li></ul>', 'unexpected_markup'],
    ['changed grid', 200, '<div id="thumbs"><article>changed</article></div>', 'unexpected_markup'],
    ['end', 200, '<ul id="thumbs"></ul>', 'end'],
    ['repeated page', 200, '<ul id="thumbs"><li><a href="/3912345"><img src="https://s1.zerochan.net/A.240.3912345.jpg" title="1x1 1 KB png"></a></li></ul>', 'repeated_page'],
  ] as const)('%s', (_n, status, html, want) => {
    expect(classifyListingPage(status, 'https://www.zerochan.net/Hatsune+Miku?p=2', html, seen).stop).toBe(want);
  });

  it('login redirect', () => {
    expect(classifyListingPage(200, 'https://www.zerochan.net/login?ref=%2FX', '<form></form>', seen).stop).toBe('login_required');
  });

  it('crawls following pages, preserving every query param, until an explicit stop', async () => {
    const urls: string[] = [];
    const pages: Record<string, string> = {
      'https://www.zerochan.net/Hatsune+Miku?s=fav&p=2': '<ul id="thumbs"><li><a href="/500"><img src="https://s1.zerochan.net/A.240.500.jpg" title="1x1 1 KB png"></a></li></ul>',
      'https://www.zerochan.net/Hatsune+Miku?s=fav&p=3': '<html><title>Just a moment...</title><div id="challenge-platform"></div></html>',
    };
    const limiter = new RateLimiter('www.zerochan.net', 1000, { wait: async () => {} });
    const crawler = new ListingCrawler(BASE, 1, 5, ['3912345'], 'Hatsune Miku', limiter, async (url) => {
      urls.push(url);
      return { status: 200, url, text: pages[url] ?? '' };
    });
    const got = [];
    for await (const p of crawler) got.push(p);
    expect(urls).toEqual(['https://www.zerochan.net/Hatsune+Miku?s=fav&p=2', 'https://www.zerochan.net/Hatsune+Miku?s=fav&p=3']);
    expect(got).toHaveLength(1);
    expect(got[0]!.works[0]!.outputs[0]!.url).toBe('https://static.zerochan.net/A.full.500.png');
    expect(crawler.stopReason).toBe('cloudflare_challenge');
    expect(crawler.lastPage).toBe(2);
    expect(pageUrl('https://www.zerochan.net/Tag?q=a%20b&s=id#x', 4)).toBe('https://www.zerochan.net/Tag?q=a+b&s=id&p=4');
  });
});

describe('browser-side requests', () => {
  let gm: GmStub;
  beforeEach(() => {
    gm = installGm();
  });
  afterEach(() => {
    gm.uninstall();
    vi.unstubAllGlobals();
  });

  it('spaces metadata requests ≥ 1,000 ms and honours a cross-tab 429 cooldown', async () => {
    let now = 10_000;
    const waits: number[] = [];
    const limiter = new RateLimiter('www.zerochan.net', 1000, { now: () => now, wait: async (ms) => void (waits.push(ms), (now += ms)) });
    await limiter.acquire();
    await limiter.acquire();
    expect(waits).toEqual([1000]);
    limiter.noteTooManyRequests('30');
    expect(gm.store.get('cooldown:www.zerochan.net')).toBe(now + 30_000);
    await limiter.acquire();
    expect(waits.at(-1)).toBe(30_000);
  });

  it('unresolved listing items cost one detail lookup', async () => {
    const fetchSpy = vi.fn(async () => new Response('<div id="large"><a href="https://static.zerochan.net/Odd.full.3912348.gif">x</a></div>', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const limiter = new RateLimiter('www.zerochan.net', 1000, { wait: async () => {} });
    const item = parseListing(doc(LISTING), BASE).find((i) => i.workId === '3912348')!;
    const r = await resolveItem(item, 'Hatsune Miku', limiter);
    expect(fetchSpy).toHaveBeenCalledWith('https://www.zerochan.net/3912348', expect.objectContaining({ credentials: 'include' }));
    expect(r).toMatchObject({ ok: true, work: { outputs: [{ page: 0, url: 'https://static.zerochan.net/Odd.full.3912348.gif' }] } });
    expect((r as { work: { outputs: Array<{ inferred?: boolean }> } }).work.outputs[0]!.inferred).toBeUndefined();
  });

  it('repairs needs_browser outputs from the detail page', async () => {
    const fetchSpy = vi.fn(async (url: string) =>
      url.endsWith('/100')
        ? new Response('<div id="large"><a href="https://static.zerochan.net/Hatsune.Miku.full.100.jpg">x</a></div>', { status: 200 })
        : new Response('<div id="large"><img src="https://s1.zerochan.net/X.600.101.jpg"></div>', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    const t = fakeTransport(() => res(200, { jobId: 'j', action: 'repair', affected: 1, status: 'running', replayed: false }));
    const client = await readyClient(t);
    const limiter = new RateLimiter('www.zerochan.net', 1000, { wait: async () => {} });
    const attempted = new Set<number>();
    const j = job('j', { sealed: true, status: 'done', needsBrowser: [{ outputId: 7, workId: '100', page: 0 }, { outputId: 8, workId: '101', page: 0 }] });
    const r = await repairNeedsBrowser(j, client, limiter, attempted);
    expect(r).toEqual({ repaired: 1, unavailable: 1 });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.url).toBe('http://127.0.0.1:17841/v1/jobs/j/actions');
    const body = JSON.parse(t.calls[0]!.body!);
    expect(body).toMatchObject({ action: 'repair', outputId: 7, url: 'https://static.zerochan.net/Hatsune.Miku.full.100.jpg' });
    expect(body.opId).toMatch(/^repair-7-[0-9a-f]{8}$/);
    // At most once per output per tab.
    await repairNeedsBrowser(j, client, limiter, attempted);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
