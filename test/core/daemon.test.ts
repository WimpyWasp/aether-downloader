import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient, DaemonError } from '../../src/core/daemon/client.ts';
import { LOOKUP_BACKOFF_MIN_MS, LOOKUP_CACHE_KEY, WorkLookup } from '../../src/core/daemon/lookup.ts';
import { JobPoller } from '../../src/core/daemon/poll.ts';
import { MAX_BATCH_BYTES, JobSubmitter, type JobStore, type PersistedJob } from '../../src/core/daemon/submit.ts';
import type { ChunkRequest, WorkFacts } from '../../src/core/daemon/types.ts';
import { runWithDaemon, triggerWakeSync, waitUntilReady, WAKE_URL } from '../../src/core/daemon/wake.ts';
import { gmRequest, GmRequestError, type GmRequest } from '../../src/core/gm.ts';
import { fakeTransport, job, makeClient, ping, readyClient, refused, res, timedOut } from '../helpers/daemon.ts';
import { installGm, type GmStub } from '../helpers/gm.ts';

let gm: GmStub;
beforeEach(() => {
  gm = installGm();
});
afterEach(() => {
  gm.uninstall();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('gmRequest', () => {
  it('enforces a JS-side deadline: aborts the handle, rejects once, ignores late callbacks', async () => {
    vi.useFakeTimers();
    const abort = vi.fn(() => details.onabort());
    let details: Record<string, any> = {};
    gm.xhr.mockImplementation((d: Record<string, any>) => {
      details = d;
      return { abort };
    });
    const p = gmRequest({ method: 'GET', url: 'http://127.0.0.1:1/v1/ping', timeoutMs: 1500 });
    const settled = vi.fn();
    p.then(settled, settled);
    expect(details['anonymous']).toBe(true);
    expect(details['redirect']).toBe('error');
    await vi.advanceTimersByTimeAsync(1499);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).rejects.toMatchObject({ kind: 'timeout' });
    expect(abort).toHaveBeenCalledTimes(1);
    // A late onload (Chrome fetch mode ignoring details.timeout) changes nothing.
    details['onload']({ status: 200, responseHeaders: '', responseText: '{}', finalUrl: '' });
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('parses headers and settles on the first callback only', async () => {
    gm.xhr.mockImplementation((d: Record<string, any>) => {
      d.onload({ status: 503, responseHeaders: 'X-Aether-State: draining\r\nRetry-After: 1\r\n', responseText: '', finalUrl: d.url });
      d.onerror({});
      return { abort: vi.fn() };
    });
    const r = await gmRequest({ method: 'GET', url: 'http://127.0.0.1:1/x', timeoutMs: 1000 });
    expect(r.status).toBe(503);
    expect(r.headers['x-aether-state']).toBe('draining');
  });
});

describe('page-load /v1/ping state machine', () => {
  it.each([
    ['refused', refused(), 'sleeping'],
    ['timeout', timedOut(), 'sleeping'],
    ['401', res(401), 'auth_error'],
    ['503 starting', res(503, undefined, { 'retry-after': '1', 'x-aether-state': 'starting' }), 'starting'],
    ['503 draining', res(503, undefined, { 'x-aether-state': 'draining' }), 'sleeping'],
    ['ready:false', ping(false), 'starting'],
    ['ready:true', ping(true), 'ready'],
    ['api mismatch', ping(true, 'x', 2), 'version_mismatch'],
  ] as const)('%s → %s', async (_name, reply, want) => {
    const t = fakeTransport(() => reply);
    const c = makeClient(t);
    expect(await c.ping()).toBe(want);
    expect(c.state).toBe(want);
    expect(t.calls[0]!.timeoutMs).toBe(1500);
    expect(t.calls[0]!.url).toBe('http://127.0.0.1:17841/v1/ping');
    expect(t.calls[0]!.headers?.['X-Aether-Token']).toBe('tok');
  });

  it.each(['other', '', undefined])('rejects a ping for site %s before sending job data', async (site) => {
    const t = fakeTransport(() => res(200, { api: 1, ready: true, site }));
    const client = makeClient(t);
    expect(await client.ping()).toBe('auth_error');
    await expect(client.plan({ works: [], options: {} })).rejects.toMatchObject({ kind: 'auth' });
    expect(t.calls).toHaveLength(1);
  });

  it('ignores a stale ping and checks a changed pairing before posting', async () => {
    let token = 'old';
    const t = fakeTransport((_, n) => n === 1 ? ping(true) : res(200, { api: 1, site: 'other', ready: true }));
    const c = new DaemonClient('testsite', () => ({ token, port: 17841 }), t);
    const pending = c.ping();
    token = 'new';
    c.pairingChanged();
    await pending;
    expect(c.state).toBe('sleeping');
    await expect(c.plan({ works: [], options: {} })).rejects.toMatchObject({ kind: 'auth' });
    expect(t.calls.map((r) => r.method)).toEqual(['GET', 'GET']);
  });

  it('caches the incarnation on ready', async () => {
    const c = makeClient(fakeTransport(() => ping(true, 'inc-42')));
    await c.ping();
    expect(c.incarnation).toBe('inc-42');
  });

  it('unpaired scripts never send the automatic ping', async () => {
    const t = fakeTransport(() => ping(true));
    const c = makeClient(t, '');
    expect(c.state).toBe('unpaired');
    expect(await c.ping()).toBe('unpaired');
    expect(t.calls).toHaveLength(0);
  });
});

describe('gesture-bound aether://wake', () => {
  it('clicks an aether://wake anchor inside the shadow root synchronously, then polls to ready', async () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.append(host);
    const shadow = host.attachShadow({ mode: 'closed' });
    const clicks: string[] = [];
    const spy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(this.getAttribute('href') ?? '');
      expect(shadow.contains(this)).toBe(true);
    });
    const replies = [refused(), refused(), ping(false), ping(true)];
    const t = fakeTransport((_r, n) => replies[Math.min(n - 1, replies.length - 1)]!);
    const c = makeClient(t);
    expect(c.state).toBe('sleeping');
    const task = vi.fn(async () => 'done');

    const p = runWithDaemon(c, shadow, { onNeedsPairing: vi.fn() }, task);
    // Zero awaits before the wake: the anchor was clicked before runWithDaemon returned.
    expect(clicks).toEqual([WAKE_URL]);
    expect(c.state).toBe('waking');
    expect(task).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    await expect(p).resolves.toBe('done');
    expect(c.state).toBe('ready');
    expect(task).toHaveBeenCalledTimes(1);
    expect(t.calls.length).toBe(4);
    spy.mockRestore();
  });

  it('gives up after the 10 s budget with "unreachable"', async () => {
    let now = 0;
    const t = fakeTransport(() => refused());
    const c = makeClient(t);
    const outcome = await waitUntilReady(c, {
      now: () => now,
      wait: async (ms) => {
        now += ms;
      },
    });
    expect(outcome).toBe('unreachable');
    expect(c.state).toBe('unreachable');
    expect(now).toBeGreaterThanOrEqual(10_000);
    expect(t.calls.length).toBeGreaterThan(50); // every 150 ms
  });

  it('stops immediately on 401 and asks to re-pair', async () => {
    const shadow = document.createElement('div').attachShadow({ mode: 'closed' });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const t = fakeTransport(() => res(401));
    const c = makeClient(t);
    const pair = vi.fn();
    const task = vi.fn(async () => 1);
    await runWithDaemon(c, shadow, { onNeedsPairing: pair }, task);
    expect(t.calls).toHaveLength(1);
    expect(pair).toHaveBeenCalled();
    expect(task).not.toHaveBeenCalled();
  });

  it('unpaired: opens pairing without any wake', async () => {
    const shadow = document.createElement('div').attachShadow({ mode: 'closed' });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const pair = vi.fn();
    await runWithDaemon(makeClient(fakeTransport(() => ping(true)), ''), shadow, { onNeedsPairing: pair }, async () => 1);
    expect(pair).toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it('reuses one hidden anchor', () => {
    const shadow = document.createElement('div').attachShadow({ mode: 'open' });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    triggerWakeSync(shadow);
    triggerWakeSync(shadow);
    expect(shadow.querySelectorAll('a[data-aether-wake]')).toHaveLength(1);
  });
});

describe('503 draining recovery', () => {
  it('maps draining to sleeping + needsWake and never wakes from a timer', async () => {
    vi.useFakeTimers();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const t = fakeTransport((req) => (req.url.endsWith('/v1/ping') ? ping(true) : res(503, undefined, { 'x-aether-state': 'draining', 'retry-after': '1' })));
    const c = makeClient(t);
    await c.ping();
    const err = await c.listJobs(0).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonError);
    expect((err as DaemonError).kind).toBe('draining');
    expect((err as DaemonError).needsWake).toBe(true);
    expect(c.state).toBe('sleeping');

    // The poller surfaces "Wake & Retry" and stops; nothing fires aether://wake.
    const onAsleep = vi.fn();
    const poller = new JobPoller(c, { onJobs: vi.fn(), onAsleep });
    poller.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onAsleep).toHaveBeenCalledTimes(1);
    expect(poller.active).toBe(false);
    expect(click).not.toHaveBeenCalled();
  });
});

describe('1 s visible poll', () => {
  it('polls every second with one request in flight, follows rev, resets since on a new incarnation, stops when idle', async () => {
    vi.useFakeTimers();
    let incarnation = 'inc-1';
    let round = 0;
    const t = fakeTransport(async () => {
      round++;
      if (round === 1) return res(200, { rev: 5, incarnation, jobs: [job('a', { rev: 5 })] });
      if (round === 2) return res(200, { rev: 7, incarnation, jobs: [job('a', { rev: 7 })] });
      if (round === 3) {
        incarnation = 'inc-2'; // daemon restarted
        return res(200, { rev: 1, incarnation, jobs: [] });
      }
      if (round === 4) return res(200, { rev: 2, incarnation, jobs: [job('a', { rev: 2, status: 'done', sealed: true })] });
      return res(200, { rev: 2, incarnation, jobs: [] });
    });
    const c = await readyClient(t);
    const seen: string[] = [];
    const poller = new JobPoller(c, { onJobs: (jobs) => seen.push(...jobs.map((j) => `${j.id}@${j.rev}:${j.status}`)) });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls.map((r) => r.url.split('?')[1])).toEqual(['since=0']);
    // No timer fires before the interval.
    await vi.advanceTimersByTimeAsync(999);
    expect(t.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.calls[1]!.url).toContain('since=5');
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.calls[2]!.url).toContain('since=7');
    // Incarnation changed → immediate re-poll from since=0 (well before the next 1 s slot).
    await vi.advanceTimersByTimeAsync(10);
    expect(t.calls[3]!.url).toContain('since=0');
    expect(seen).toEqual(['a@5:running', 'a@7:running', 'a@2:done']);
    // No active jobs remain → polling stops.
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.calls).toHaveLength(4);
    expect(poller.active).toBe(false);
  });

  it('coalesces refreshes during an idle response into one immediate follow-up', async () => {
    vi.useFakeTimers();
    const t = fakeTransport(() => res(200, { rev: 1, incarnation: 'i', jobs: [] }));
    const poller = new JobPoller(await readyClient(t), { onJobs: vi.fn() });
    poller.start();
    poller.refresh();
    poller.nudge();
    expect(t.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.calls).toHaveLength(2);
    expect(poller.active).toBe(false);
  });

  it('pauses while hidden and refreshes immediately when visible again', async () => {
    vi.useFakeTimers();
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    const t = fakeTransport(() => res(200, { rev: 1, incarnation: 'i', jobs: [job('a')] }));
    const poller = new JobPoller(await readyClient(t), { onJobs: vi.fn() });
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.calls).toHaveLength(1);
    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls).toHaveLength(2);
    poller.stop();
    delete (document as { hidden?: boolean }).hidden;
  });
});

describe('idempotent submission', () => {
  const work = (i: number): WorkFacts => ({ workId: String(1000 + i), outputs: [{ page: 0, url: `https://cdn.example/${1000 + i}.png` }] });
  const memStore = (): JobStore & { saved: PersistedJob[] } => {
    let cur: PersistedJob | null = null;
    const saved: PersistedJob[] = [];
    return {
      saved,
      load: () => cur,
      save: (j) => {
        cur = JSON.parse(JSON.stringify(j));
        saved.push(cur!);
      },
      clear: () => (cur = null),
    };
  };

  it('persists the client UUID only after successful creation, chunks by 25 and seals with finalSeq', async () => {
    const store = memStore();
    const order: string[] = [];
    const t = fakeTransport((req) => {
      order.push(`${req.method} ${req.url.replace('http://127.0.0.1:17841', '')}`);
      if (req.method === 'PUT' && /\/v1\/jobs\/[^/]+$/.test(req.url)) {
        expect(store.saved).toHaveLength(0);
        return res(201, { job: job('x'), created: true });
      }
      if (req.url.includes('/chunks/')) {
        const body = JSON.parse(req.body!) as ChunkRequest;
        return res(200, { jobId: 'x', seq: Number(req.url.split('/').pop()), works: body.works.length, outputs: body.works.length, skipped: 0, replayed: false });
      }
      return res(200, { jobId: 'x', action: 'seal', affected: 0, status: 'running', replayed: false });
    });
    const sub = new JobSubmitter(await readyClient(t), store, () => '11111111-2222-4333-8444-555555555555');
    await sub.begin({ kind: 'collection', source: { q: 1 }, persist: true });
    expect(store.saved[0]!.id).toBe('11111111-2222-4333-8444-555555555555');
    await sub.add(Array.from({ length: 30 }, (_, i) => work(i)), { page: 1 });
    await sub.add(Array.from({ length: 30 }, (_, i) => work(30 + i)), { page: 2 });
    await sub.seal();
    expect(order).toEqual([
      'PUT /v1/jobs/11111111-2222-4333-8444-555555555555',
      'PUT /v1/jobs/11111111-2222-4333-8444-555555555555/chunks/0',
      'PUT /v1/jobs/11111111-2222-4333-8444-555555555555/chunks/1',
      'PUT /v1/jobs/11111111-2222-4333-8444-555555555555/chunks/2',
      'POST /v1/jobs/11111111-2222-4333-8444-555555555555/actions',
    ]);
    const sizes = t.calls.filter((c) => c.url.includes('/chunks/')).map((c) => (JSON.parse(c.body!) as ChunkRequest).works.length);
    expect(sizes).toEqual([25, 25, 10]);
    const seal = JSON.parse(t.calls.at(-1)!.body!);
    expect(seal).toMatchObject({ action: 'seal', finalSeq: 2 });
    expect(store.load()).toBeNull(); // sealed → local record cleared
  });

  it('packs UTF-8 chunk and plan bodies including cursor and options', async () => {
    const t = fakeTransport(() => res(200, { job: job('a') }));
    const client = await readyClient(t);
    const sub = new JobSubmitter(client);
    await sub.begin({ kind: 'collection' });
    const works = [0, 1, 2].map((i) => ({ ...work(i), title: '猫'.repeat(34000) }));
    await sub.add(works, { page: 'x'.repeat(1000) });
    await sub.flush();
    await client.plan({ works, options: {} });
    const bodies = t.calls.slice(1).map((call) => call.body!);
    expect(bodies.map((b) => JSON.parse(b).works.length)).toEqual([1, 1, 1, 2]);
    for (const body of bodies) expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    const huge = { ...work(9), title: '猫'.repeat(70000) };
    await expect(sub.add([huge])).rejects.toThrow(/1009.*200 KiB/);
    await expect(client.plan({ works: [huge], options: {} })).rejects.toThrow(/200 KiB/);
    expect(t.calls).toHaveLength(5);
  });

  it('replays a lost creation using the original UUID and reviewed options', async () => {
    const store = memStore();
    const t = fakeTransport((_, n) => n === 1 ? timedOut() : res(200, { job: job('a'), created: false }));
    const newId = vi.fn(() => 'a');
    const sub = new JobSubmitter(await readyClient(t), store, newId);
    const options = { template: 'reviewed', skipScope: 'folder' as const };
    await expect(sub.begin({ kind: 'collection', options, persist: true })).rejects.toMatchObject({ kind: 'asleep' });
    expect(store.load()).toBeNull();
    options.template = 'changed';
    await sub.ensureCreated();
    expect(newId).toHaveBeenCalledTimes(1);
    expect(t.calls[1]).toEqual(t.calls[0]);
    expect(store.load()?.options).toEqual({ template: 'reviewed', skipScope: 'folder' });
  });

  it('retries a failed chunk with the same seq and identical bytes', async () => {
    let failOnce = true;
    const t = fakeTransport((req) => {
      if (req.url.includes('/chunks/')) {
        if (failOnce) {
          failOnce = false;
          return refused();
        }
        return res(200, { jobId: 'x', seq: 0, works: 25, outputs: 25, skipped: 0, replayed: true });
      }
      return res(201, { job: job('x'), created: true });
    });
    const sub = new JobSubmitter(await readyClient(t), null, () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    await sub.begin({ kind: 'collection' });
    const err = await sub.add(Array.from({ length: 25 }, (_, i) => work(i)), { page: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonError);
    expect((err as DaemonError).needsWake).toBe(true);
    expect(sub.buffered).toBe(25);
    await sub.drain();
    const chunks = t.calls.filter((c) => c.url.includes('/chunks/'));
    expect(chunks.map((c) => c.url.split('/').pop())).toEqual(['0', '0']);
    expect(chunks[0]!.body).toBe(chunks[1]!.body);
    expect(sub.nextSeq).toBe(1);
  });

  it('cancels instead of sealing a job that never received a chunk', async () => {
    const t = fakeTransport((req) => (req.method === 'POST' ? res(200, { jobId: 'x', action: 'cancel', affected: 0, status: 'canceled', replayed: false }) : res(201, { job: job('x'), created: true })));
    const sub = new JobSubmitter(await readyClient(t));
    await sub.begin({ kind: 'collection' });
    await sub.seal();
    expect(JSON.parse(t.calls.at(-1)!.body!)).toMatchObject({ action: 'cancel' });
  });

  it('reports a second open collection with its job id', async () => {
    const t = fakeTransport(() => res(409, { error: 'collecting_job_exists', jobId: 'other' }));
    const store = memStore();
    store.save({ id: 'other', kind: 'collection', site: 'testsite', nextSeq: 7, cursor: null, source: {}, sealed: false, createdAt: 0 });
    const sub = new JobSubmitter(await readyClient(t), store);
    await expect(sub.begin({ kind: 'collection', persist: true })).rejects.toMatchObject({ name: 'CollectingJobExistsError', jobId: 'other' });
    expect(store.saved).toHaveLength(1);
    expect(store.load()).toMatchObject({ id: 'other', nextSeq: 7 });
  });

  it('daemon transport errors surface as GmRequestError only for aborts', async () => {
    const c = await readyClient(fakeTransport(() => new GmRequestError('abort', 'aborted')));
    await expect(c.capabilities()).rejects.toBeInstanceOf(GmRequestError);
  });
});

describe('passive status and archive lookup', () => {
  const lookupReq = (r: GmRequest) => r.url.endsWith('/v1/works/lookup');
  const pings = (calls: GmRequest[]) => calls.filter((r) => r.url.includes('/v1/ping')).map((r) => r.url.replace('http://127.0.0.1:17841', ''));

  it('pairingChanged() clears version and incarnation and notifies', async () => {
    let token = 'a';
    const c = new DaemonClient('testsite', () => ({ token, port: 17841 }), fakeTransport(() => res(200, { ok: true, ready: true, site: 'testsite', incarnation: 'i', api: 1, version: '1.1.0', rev: 0 })));
    await c.ping();
    expect([c.version, c.incarnation, c.identityVerified]).toEqual(['1.1.0', 'i', true]);
    const seen = vi.fn();
    c.onPairing(seen);
    token = 'b';
    c.pairingChanged();
    expect([c.version, c.incarnation, c.identityVerified]).toEqual([null, null, false]);
    expect(seen).toHaveBeenCalled();
  });

  it('an older probe cannot overwrite a newer result', async () => {
    let releaseOld!: (r: ReturnType<typeof ping>) => void;
    const t = fakeTransport((_, n) => n === 1 ? new Promise((r) => (releaseOld = r)) : res(401));
    const c = makeClient(t);
    const old = c.ping({ passive: true });
    expect(await c.ping({ passive: true })).toBe('auth_error');
    releaseOld(ping(true));
    await old;
    expect(c.state).toBe('auth_error');
    expect(c.identityVerified).toBe(false);
  });

  it('a newer passive ping does not supersede an in-flight active ping', async () => {
    let releaseActive!: (r: ReturnType<typeof ping>) => void;
    const t = fakeTransport((_, n) => n === 1 ? new Promise((r) => (releaseActive = r)) : refused());
    const c = makeClient(t);
    const active = c.ping();
    expect(await c.ping({ passive: true })).toBe('sleeping');
    releaseActive(ping(true));
    // The active caller (call(), waitUntilReady) needs its result applied.
    expect(await active).toBe('ready');
    expect(c.state).toBe('ready');
    expect(c.identityVerified).toBe(true);
  });

  it('a passive ping does not move waking back to sleeping', async () => {
    const t = fakeTransport(() => refused());
    const c = makeClient(t);
    c.setState('waking');
    await c.ping({ passive: true });
    expect(c.state).toBe('waking');
    expect(pings(t.calls)).toEqual(['/v1/ping?passive=1']);
  });

  it('peek() never wakes or sets state itself; a network error sends exactly one passive ping', async () => {
    const replies = [ping(true), refused(), refused()];
    const t = fakeTransport((_, n) => replies[n - 1]!);
    const c = makeClient(t);
    const states = vi.fn();
    expect(await c.peek(['1'])).toEqual({ ok: false, kind: 'not_ready' });
    expect(t.calls).toHaveLength(0);
    await c.ping({ passive: true });
    c.onState(states);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    expect(await c.peek(['1'])).toEqual({ ok: false, kind: 'transient' });
    expect(t.calls.filter(lookupReq)).toHaveLength(1);
    expect(pings(t.calls)).toEqual(['/v1/ping?passive=1', '/v1/ping?passive=1']);
    // The state change came from the passive ping, not from peek().
    expect(states.mock.calls).toEqual([['sleeping']]);
    expect(click).not.toHaveBeenCalled();
    expect(await c.peek(['1'])).toEqual({ ok: false, kind: 'not_ready' });
    expect(t.calls).toHaveLength(3);
  });

  function lookupHarness(handler: (req: GmRequest, n: number) => ReturnType<typeof res> | Error, token = 'tok') {
    let tok = token;
    const t = fakeTransport((req, n) => req.url.includes('/v1/ping') ? ping(true) : handler(req, n));
    const client = new DaemonClient('testsite', () => ({ token: tok, port: 17841 }), t);
    const lookup = new WorkLookup({ client, enabled: () => true });
    const seen: string[] = [];
    lookup.addSource(() => seen);
    return { t, client, lookup, seen, setToken: (v: string) => {
      tok = v;
      client.pairingChanged();
    } };
  }

  it('peek(): transient failures back off and re-arm on a ready ping; 404 stays off', async () => {
    vi.useFakeTimers();
    let reply: ReturnType<typeof res> | Error = res(503);
    const h = lookupHarness(() => reply);
    await h.client.ping({ passive: true });
    h.seen.push('5');
    h.lookup.want(['5']);
    await vi.advanceTimersByTimeAsync(200);
    expect(h.t.calls.filter(lookupReq)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(LOOKUP_BACKOFF_MIN_MS - 500);
    expect(h.t.calls.filter(lookupReq)).toHaveLength(1); // still backing off
    reply = res(200, { works: { 5: { saved: 1, total: 2 } } });
    await h.client.ping({ passive: true }); // any ready ping re-arms at once
    await vi.advanceTimersByTimeAsync(1);
    expect(h.t.calls.filter(lookupReq)).toHaveLength(2);
    expect(h.lookup.status('5')).toEqual({ saved: 1, total: 2 });

    reply = res(404);
    h.seen.push('6');
    h.lookup.want(['6']);
    await vi.advanceTimersByTimeAsync(200);
    expect(h.t.calls.filter(lookupReq)).toHaveLength(3);
    h.seen.push('7');
    h.lookup.want(['7']);
    await h.client.ping({ passive: true });
    await vi.advanceTimersByTimeAsync(LOOKUP_BACKOFF_MIN_MS * 20);
    expect(h.t.calls.filter(lookupReq)).toHaveLength(3); // sticky off until pairing/version/incarnation changes
    h.lookup.destroy();
  });

  it('peek(): its own recovery ping does not reset the backoff (lookup 500, ping ready)', async () => {
    vi.useFakeTimers();
    const h = lookupHarness((req) => (lookupReq(req) ? res(500) : ping(true)));
    await h.client.ping({ passive: true });
    h.seen.push('5');
    h.lookup.want(['5']);
    await vi.advanceTimersByTimeAsync(200);
    expect(h.t.calls.filter(lookupReq)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(LOOKUP_BACKOFF_MIN_MS + 100);
    expect(h.t.calls.filter(lookupReq)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(LOOKUP_BACKOFF_MIN_MS + 100);
    expect(h.t.calls.filter(lookupReq)).toHaveLength(2); // second delay doubled
    await vi.advanceTimersByTimeAsync(LOOKUP_BACKOFF_MIN_MS);
    expect(h.t.calls.filter(lookupReq)).toHaveLength(3);
    h.lookup.destroy();
  });

  it('persists positive results in GM storage keyed by pairing', async () => {
    vi.useFakeTimers();
    const h = lookupHarness((req) => res(200, { works: JSON.parse(req.body!).ids.includes('9') ? { 9: { saved: 3, total: 3 } } : {} }));
    await h.client.ping({ passive: true });
    h.seen.push('9', '10');
    h.lookup.want(['9', '10']);
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.lookup.status('9')).toEqual({ saved: 3, total: 3 });
    expect(h.lookup.status('10')).toBeNull();
    const stored = gm.store.get(LOOKUP_CACHE_KEY) as { pairing: string; works: unknown[] };
    expect(Object.keys(stored).sort()).toEqual(['pairing', 'v', 'works']);
    expect(stored.pairing).toBe(h.client.pairing.id); // the hash, never the token
    expect(stored.works).toEqual([['9', 3, 3, 0]]); // negatives are not persisted
    h.lookup.destroy();

    // A new tab with the same pairing renders it before any lookup (daemon asleep).
    const same = lookupHarness(() => refused());
    expect(same.client.state).toBe('sleeping');
    expect(same.lookup.status('9')).toEqual({ saved: 3, total: 3 });
    // Another pairing never sees it.
    same.setToken('other');
    expect(same.lookup.status('9')).toBeUndefined();
    const other = lookupHarness(() => refused(), 'other');
    expect(other.lookup.status('9')).toBeUndefined();
    same.lookup.destroy();
    other.lookup.destroy();
  });
});
