import { describe, expect, it, vi } from 'vitest';
import { PixivApi, type IllustBody } from '../../src/sites/pixiv/api.ts';
import { collectBatch, collectIds, resolveWork, thumbToRegular, toPixivMeta, visibleIds } from '../../src/sites/pixiv/collect.ts';
import { classify } from '../../src/sites/pixiv/routes.ts';

const u = (path: string): URL => new URL(path, 'https://www.pixiv.net');
const ORIG = 'https://i.pximg.net/img-original/img/2024/01/02/03/04/05';

describe('locale-aware routes', () => {
  it.each([
    ['/en/artworks/123', { kind: 'artwork', id: '123' }],
    ['/artworks/123/', { kind: 'artwork', id: '123' }],
    ['/en/users/5', { kind: 'user', userId: '5', tab: 'artworks', tag: null }],
    ['/ja/users/5/manga', { kind: 'user', userId: '5', tab: 'manga', tag: null }],
    ['/users/5/illustrations/%E7%8C%AB', { kind: 'user', userId: '5', tab: 'illustrations', tag: '猫' }],
    ['/zh-tw/users/5/bookmarks/artworks', { kind: 'bookmarks', userId: '5', tag: '', rest: 'show' }],
  ])('%s', (path, want) => {
    expect(classify(u(path))).toEqual(want);
  });

  it('preserves bookmark tag and private visibility', () => {
    expect(classify(u('/en/users/5/bookmarks/artworks?tag=%E7%8C%AB&rest=hide'))).toEqual({ kind: 'bookmarks', userId: '5', tag: '猫', rest: 'hide' });
    expect(classify(u('/users/5/bookmarks/artworks/Original'))).toMatchObject({ tag: 'Original', rest: 'show' });
  });

  it('preserves search params and the starting page', () => {
    expect(classify(u('/en/tags/%E7%8C%AB/illustrations?order=popular_d&mode=r18&s_mode=s_tc&type=illust_and_ugoira&p=3'))).toEqual({
      kind: 'search',
      word: '猫',
      mode: 'illustrations',
      params: { order: 'popular_d', mode: 'r18', s_mode: 's_tc', type: 'illust_and_ugoira' },
      startPage: 3,
    });
  });

  it.each(['/users/5/novels', '/users/5/following', '/users/5/bookmarks/novels', '/en/tags/x', '/novel/show.php', '/'])('no bulk action on %s', (path) => {
    expect(classify(u(path))).toBeNull();
  });
});

function apiWith(routes: Record<string, unknown>): { api: PixivApi; paths: string[] } {
  const paths: string[] = [];
  const api = new PixivApi(async (path) => {
    paths.push(path);
    const key = Object.keys(routes).find((k) => path === k || path.startsWith(k + '?'));
    if (!key) throw new Error(`404 ${path}`);
    const v = routes[key];
    if (v instanceof Error) throw v;
    return { error: false, body: v };
  });
  return { api, paths };
}

const illust = (patch: Partial<IllustBody> = {}): IllustBody => ({
  id: '111',
  title: 'Title',
  illustType: 0,
  userId: '5',
  userName: 'artist',
  pageCount: 1,
  width: 1000,
  height: 1400,
  urls: { original: `${ORIG}/111_p0.png`, regular: 'https://i.pximg.net/img-master/img/2024/01/02/03/04/05/111_p0_master1200.jpg' },
  ...patch,
});

describe('batch collection', () => {
  it('bookmarks keep tag + rest across pages', async () => {
    const { api, paths } = apiWith({
      '/ajax/user/5/illusts/bookmarks': { works: Array.from({ length: 48 }, (_, i) => ({ id: 1000 + i })), total: 60 },
    });
    const ids = await collectIds({ kind: 'bookmarks', userId: '5', tag: '猫', rest: 'hide' }, api, 2);
    expect(paths).toHaveLength(2);
    const q = new URLSearchParams(paths[1]!.split('?')[1]);
    expect(Object.fromEntries(q)).toEqual({ tag: '猫', offset: '48', limit: '48', rest: 'hide' });
    expect(ids).toHaveLength(48); // deduped
  });

  it('search forwards order/mode/s_mode and pages from the starting p', async () => {
    const { api, paths } = apiWith({ '/ajax/search/illustrations/%E7%8C%AB': { illust: { data: [{ id: '7' }, { id: '8' }] } } });
    const ids = await collectIds({ kind: 'search', word: '猫', mode: 'illustrations', params: { order: 'popular_d', mode: 'r18', s_mode: 's_tc' }, startPage: 3 }, api, 2);
    expect(ids).toEqual(['7', '8']);
    const pages = paths.map((p) => Object.fromEntries(new URLSearchParams(p.split('?')[1])));
    expect(pages[0]).toEqual({ order: 'popular_d', mode: 'r18', s_mode: 's_tc', word: '猫', p: '3' });
    expect(pages[1]!['p']).toBe('4');
  });

  it('user tabs pick illusts/manga from profile/all, newest first', async () => {
    const { api } = apiWith({ '/ajax/user/5/profile/all': { illusts: { '10': null, '30': null }, manga: { '20': null } } });
    expect(await collectIds({ kind: 'user', userId: '5', tab: 'artworks', tag: null }, api, 1)).toEqual(['30', '20', '10']);
    expect(await collectIds({ kind: 'user', userId: '5', tab: 'manga', tag: null }, api, 1)).toEqual(['20']);
  });

  it('ignores larger sidebar grids and nested recommendations', () => {
    document.body.innerHTML = `<main>
      <div class="sidebar"><ul><li><a href="/artworks/1"></a></li><li><a href="/artworks/2"></a></li></ul></div>
      <ul><li><a href="/artworks/3"></a><aside><a href="/artworks/4"></a></aside></li></ul>
    </main>`;
    expect(visibleIds(document)).toEqual(['3']);
  });

  it('falls back to a labelled "visible results only" set scoped to the result grid', async () => {
    document.body.innerHTML = `
      <header><a href="/artworks/1"><img></a></header>
      <main>
        <aside><ul><li><a href="/artworks/2"><img></a></li></ul></aside>
        <section><ul>
          <li><a href="/en/artworks/30"><img></a></li><li><a href="/artworks/31"><img></a></li><li><a href="/artworks/32?x"><img></a></li>
        </ul></section>
      </main>`;
    expect(visibleIds(document)).toEqual(['30', '31', '32']);
    const { api } = apiWith({});
    const got = await collectBatch({ kind: 'user', userId: '5', tab: 'illustrations', tag: '猫' }, api, 1, document);
    expect(got).toEqual({ ids: ['30', '31', '32'], source: 'visible' });
  });
});

describe('work resolution', () => {
  it('multi-page works use /pages exactly (mixed PNG/JPG)', async () => {
    const { api } = apiWith({
      '/ajax/illust/111': illust({ illustType: 1, pageCount: 2 }),
      '/ajax/illust/111/pages': [{ urls: { original: `${ORIG}/111_p0.png` } }, { urls: { original: `${ORIG}/111_p1.jpg` } }],
    });
    const r = await resolveWork('111', api);
    expect(r.ok && r.work.outputs).toEqual([
      { page: 0, url: `${ORIG}/111_p0.png` },
      { page: 1, url: `${ORIG}/111_p1.jpg` },
    ]);
  });

  it('a /pages failure is an explicit failure — extensions are never guessed from page 0', async () => {
    const { api } = apiWith({ '/ajax/illust/111': illust({ illustType: 1, pageCount: 3 }), '/ajax/illust/111/pages': new Error('HTTP 500') });
    const r = await resolveWork('111', api);
    expect(r).toMatchObject({ ok: false, workId: '111', reason: 'pages_unavailable' });
  });

  it('short /pages responses are incomplete, not padded', async () => {
    const { api } = apiWith({ '/ajax/illust/111': illust({ pageCount: 3 }), '/ajax/illust/111/pages': [{ urls: { original: `${ORIG}/111_p0.png` } }] });
    expect(await resolveWork('111', api)).toMatchObject({ ok: false, reason: 'pages_incomplete' });
  });

  it('ugoira requires ugoira_meta.originalSrc and propagates its absence', async () => {
    const zip = 'https://i.pximg.net/img-zip-ugoira/img/2024/01/02/03/04/05/111_ugoira1920x1080.zip';
    const ok = apiWith({
      '/ajax/illust/111': illust({ illustType: 2 }),
      '/ajax/illust/111/ugoira_meta': { src: zip.replace('1920x1080', '600x600'), originalSrc: zip, mime_type: 'image/jpeg', frames: [{ file: '000000.jpg', delay: 40 }, { file: '000001.jpg', delay: 120 }] },
    });
    const r = await resolveWork('111', ok.api);
    expect(r.ok && r.work.outputs).toEqual([{ page: 0, url: zip }]);
    expect(r.ok && r.work.pixiv?.ugoira).toEqual({ mime_type: 'image/jpeg', frames: [{ file: '000000.jpg', delay: 40 }, { file: '000001.jpg', delay: 120 }] });
    expect(r.ok && r.work.pixiv?.type).toBe('ugoira');

    const empty = apiWith({ '/ajax/illust/111': illust({ illustType: 2 }), '/ajax/illust/111/ugoira_meta': { originalSrc: zip, frames: [] } });
    expect(await resolveWork('111', empty.api)).toMatchObject({ ok: false, reason: 'ugoira_frames_missing' });
    const missing = apiWith({ '/ajax/illust/111': illust({ illustType: 2 }), '/ajax/illust/111/ugoira_meta': { src: zip, frames: [] } });
    expect(await resolveWork('111', missing.api)).toMatchObject({ ok: false, reason: 'ugoira_original_missing' });
    const broken = apiWith({ '/ajax/illust/111': illust({ illustType: 2 }), '/ajax/illust/111/ugoira_meta': new Error('403') });
    expect(await resolveWork('111', broken.api)).toMatchObject({ ok: false, reason: 'ugoira_meta_unavailable' });
  });

  it('maps illust bodies to WorkFacts', async () => {
    const b = illust({
      aiType: 2,
      description: 'hello<br>world',
      bookmarkCount: 3,
      likeCount: 2,
      viewCount: 9,
      createDate: '2024-01-02T03:04:05+00:00',
      uploadDate: '2024-01-03T00:00:00+00:00',
      tags: { tags: [{ tag: 'オリジナル', translation: { en: 'original' } }, { tag: '猫' }] },
    });
    expect(toPixivMeta(b)).toEqual({
      userId: '5',
      userName: 'artist',
      type: 'illustration',
      aiGenerated: true,
      tags: ['オリジナル', '猫'],
      tagsTranslated: ['original', '猫'],
      description: 'hello<br>world',
      width: 1000,
      height: 1400,
      pageCount: 1,
      bookmarks: 3,
      likes: 2,
      views: 9,
      createDate: '2024-01-02T03:04:05+00:00',
      uploadDate: '2024-01-03T00:00:00+00:00',
    });
    const { api } = apiWith({ '/ajax/illust/111': b });
    const r = await resolveWork('111', api);
    expect(r).toMatchObject({ ok: true, work: { workId: '111', title: 'Title', outputs: [{ page: 0, url: `${ORIG}/111_p0.png` }], pixiv: { userId: '5', type: 'illustration' } } });
    expect(await resolveWork('112', apiWith({ '/ajax/illust/112': illust({ urls: { original: null } }) }).api)).toMatchObject({ ok: false, reason: 'original_unavailable' });
  });

  it('caches illust bodies in a bounded LRU for synchronous hover metadata', async () => {
    const fetchJson = vi.fn(async (path: string) => ({ error: false, body: illust({ id: path.split('/').pop()! }) }));
    const api = new PixivApi(fetchJson);
    await api.illust('1');
    await api.illust('1');
    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(api.artworkCache.peek('1')?.width).toBe(1000);
    for (let i = 2; i <= 205; i++) await api.illust(String(i));
    expect(api.artworkCache.size).toBe(200);
    expect(api.artworkCache.peek('1')).toBeUndefined();
  });

  it('preserves the Pixiv hash and page in a thumbnail preview', () => {
    const name = '111-0123456789abcdef0123456789abcdef_p3';
    const path = 'img-master/img/2024/01/02/03/04/05/';
    expect(thumbToRegular(`https://i.pximg.net/c/250x250_80_a2/${path}${name}_square1200.jpg`))
      .toBe(`https://i.pximg.net/${path}${name}_master1200.jpg`);
  });

  it('hover preview uses the regular 1200 px master', () => {
    expect(thumbToRegular('https://i.pximg.net/c/250x250_80_a2/img-master/img/2024/01/02/03/04/05/111_p0_square1200.jpg')).toBe(
      'https://i.pximg.net/img-master/img/2024/01/02/03/04/05/111_p0_master1200.jpg',
    );
    expect(thumbToRegular('https://i.pximg.net/c/250x250_80_a2/custom-thumb/img/2024/01/02/03/04/05/111_p0_custom1200.jpg')).toContain('/img-master/img/2024/01/02/03/04/05/111_p0_master1200.jpg');
  });
});

describe('single-click failure detail (v1.1.1)', () => {
  it('a 429 is a result for the batch crawl and a RateLimitedError for a single click', async () => {
    const { RateLimitedError } = await import('../../src/core/net/http.ts');
    const { singleError } = await import('../../src/sites/pixiv/collect.ts');
    const until = Date.now() + 60_000;
    let n = 0;
    const api = new PixivApi(async (path) => {
      n++;
      if (path === '/ajax/illust/111') throw new RateLimitedError(until);
      return { error: false, body: illust({ id: path.split('/').pop()!, urls: { original: `${ORIG}/${path.split('/').pop()}_p0.png` } }) };
    });
    // batch: keeps going past the rate-limited work
    const results = [];
    for (const id of ['111', '112']) results.push(await resolveWork(id, api));
    expect(results[0]).toMatchObject({ ok: false, reason: 'illust_unavailable', status: 429, rateLimitedUntil: until });
    expect(results[1]).toMatchObject({ ok: true });
    expect(n).toBe(2);
    // single: the same result becomes a RateLimitedError with the cooldown end
    const err = singleError(results[0] as Parameters<typeof singleError>[0]);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as InstanceType<typeof RateLimitedError>).until).toBe(until);
  });

  it('keeps the HTTP status and Pixiv message, without guessing the cause', async () => {
    const { PixivApiError } = await import('../../src/sites/pixiv/api.ts');
    const { singleError } = await import('../../src/sites/pixiv/collect.ts');
    const api = new PixivApi(async () => {
      throw new PixivApiError('/ajax/illust/111', 404, 'HTTP 404: 該当作品は削除されたか、存在しない作品IDです。', '該当作品は削除されたか、存在しない作品IDです。');
    });
    const r = await resolveWork('111', api);
    expect(r).toMatchObject({ ok: false, status: 404, message: '該当作品は削除されたか、存在しない作品IDです。' });
    const msg = singleError(r as Parameters<typeof singleError>[0]).message;
    expect(msg).toContain('HTTP 404');
    expect(msg).toContain('Pixiv: 該当作品');
  });
});
