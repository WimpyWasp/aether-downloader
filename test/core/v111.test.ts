// v1.1.1 regressions: idle deadline, wake gate, pending single clicks,
// activity log, hover press handling, archived toast, toasts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIVITY_MAX, ActivityLog, sanitizeDetail } from '../../src/core/activity.ts';
import { AetherApp, PENDING_TTL_MS } from '../../src/core/app.ts';
import { DaemonError, IDLE_MARGIN_MS, LEGACY_IDLE_MS } from '../../src/core/daemon/client.ts';
import type { WorkFacts } from '../../src/core/daemon/types.ts';
import { runWithDaemon } from '../../src/core/daemon/wake.ts';
import { RateLimitedError } from '../../src/core/net/http.ts';
import { BASE_DEFAULTS } from '../../src/core/settings.ts';
import * as dom from '../../src/core/ui/dom.ts';
import { HoverButton } from '../../src/core/ui/hover.ts';
import { createUiRoot, type UiRoot } from '../../src/core/ui/root.ts';
import { Toaster } from '../../src/core/ui/toast.ts';
import { fakeTransport, job, makeClient, ping, refused, res } from '../helpers/daemon.ts';
import { installGm, type GmStub } from '../helpers/gm.ts';

let gm: GmStub;
beforeEach(() => {
  gm = installGm();
});
afterEach(() => {
  gm.uninstall();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

const idle = (ms: number | 'off') => ({ 'x-aether-idle-remaining': String(ms) });

describe('idle deadline tracking', () => {
  it('follows the daemon header on active and passive answers, including "off"', async () => {
    let now = 1_000_000;
    let header: Record<string, string> = idle(600_000);
    const t = fakeTransport((req) => req.url.includes('/v1/ping') ? { ...ping(true), headers: header } : res(200, { rev: 0, incarnation: 'inc-1', jobs: [] }, header));
    const c = makeClient(t);
    (c as unknown as { now: () => number }).now = () => now;
    await c.ping({ passive: true });
    expect(c.idleDeadline).toBe(now + 600_000);
    header = idle(30_000); // another tab went quiet; a passive answer still reports it
    await c.listJobs(0);
    expect(c.idleDeadline).toBe(now + 30_000);
    expect(c.idleStale()).toBe(true); // inside the 60 s margin
    header = idle('off');
    await c.ping({ passive: true });
    now += 365 * 24 * 3600_000;
    expect(c.idleStale()).toBe(false);
  });

  it('older daemon (no header): only idle-resetting successes and active jobs move the deadline', async () => {
    let now = 5_000_000;
    let jobs: unknown[] = [];
    const t = fakeTransport((req) => {
      if (req.url.includes('/v1/ping')) return ping(true);
      if (req.url.includes('/v1/works/lookup')) return res(200, { works: {} });
      return res(200, { rev: 1, incarnation: 'inc-1', jobs });
    });
    const c = makeClient(t);
    (c as unknown as { now: () => number }).now = () => now;
    await c.ping({ passive: true });
    expect(c.idleDeadline).toBeNull();
    expect(c.idleStale()).toBe(true); // unknown: wake before work
    await c.ping();
    const active = now + LEGACY_IDLE_MS;
    expect(c.idleDeadline).toBe(active);
    now += 60_000;
    await c.ping({ passive: true });
    await c.peek(['1']);
    await c.listJobs(0);
    expect(c.idleDeadline).toBe(active); // passive calls never refresh it
    now = active - IDLE_MARGIN_MS;
    expect(c.idleStale()).toBe(true);
    jobs = [job('j', { status: 'running' })];
    await c.listJobs(0);
    expect(c.idleDeadline).toBe(now + LEGACY_IDLE_MS); // active jobs keep it awake
  });
});

describe('wake gate', () => {
  it('a stale "ready" wakes in the gesture and waits for ready', async () => {
    const shadow = document.createElement('div').attachShadow({ mode: 'closed' });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const replies = [refused(), ping(true)];
    let n = 0;
    const t = fakeTransport(() => replies[Math.min(n++, replies.length - 1)]!);
    const c = makeClient(t);
    c.setState('ready'); // no idle info: may have idle-exited
    const task = vi.fn(async () => 'ok');
    const p = runWithDaemon(c, shadow, { onNeedsPairing: vi.fn(), intervalMs: 1 }, task);
    expect(click).toHaveBeenCalledTimes(1);
    expect(c.state).toBe('waking');
    await expect(p).resolves.toBe('ok');
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('a second click while waking joins the same poll (one wake, one loop)', async () => {
    const shadow = document.createElement('div').attachShadow({ mode: 'closed' });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = fakeTransport(async () => {
      await gate;
      return ping(true);
    });
    const c = makeClient(t);
    const a = runWithDaemon(c, shadow, { onNeedsPairing: vi.fn() }, async () => 'a');
    const b = runWithDaemon(c, shadow, { onNeedsPairing: vi.fn() }, async () => 'b');
    release();
    await expect(Promise.all([a, b])).resolves.toEqual(['a', 'b']);
    expect(click).toHaveBeenCalledTimes(1);
    expect(t.calls).toHaveLength(1);
  });

  it('reports the outcome on the re-pair path too', async () => {
    const shadow = document.createElement('div').attachShadow({ mode: 'closed' });
    const c = makeClient(fakeTransport(() => res(401)));
    c.setState('auth_error');
    const onOutcome = vi.fn();
    await runWithDaemon(c, shadow, { onNeedsPairing: vi.fn(), onOutcome }, async () => 1);
    expect(onOutcome).toHaveBeenCalledWith('auth_error');
  });
});

describe('activity log', () => {
  it('sanitizes details and keeps a bounded ring', () => {
    expect(sanitizeDetail('url not allowed: https://me:pw@x.test/a/b.png?token=S#f')).toBe('url not allowed: https://x.test/a/b.png');
    expect(sanitizeDetail('open C:\\Users\\Alice\\x and /home/bob/y')).toBe('open C:\\Users\\<user>\\x and /home/<user>/y');
    expect(sanitizeDetail('x'.repeat(500))).toHaveLength(300);
    const log = new ActivityLog('testsite');
    for (let i = 0; i < ACTIVITY_MAX + 5; i++) log.add({ workId: String(i), action: 'download', outcome: 'started' });
    const all = log.list();
    expect(all).toHaveLength(ACTIVITY_MAX);
    expect(all[0]!.workId).toBe('5');
    log.update(all.at(-1)!.id, { outcome: 'failed', detail: 'https://x.test/p?q=1' });
    expect(log.list().at(-1)).toMatchObject({ outcome: 'failed', detail: 'https://x.test/p' });
  });
});

describe('app flows', () => {
  let app: AetherApp;
  const work = (id: string): WorkFacts => ({ workId: id, outputs: [{ page: 0, url: `https://example.org/${id}.jpg` }] });
  const button = (label: string) => [...app.root.shadow.querySelectorAll('button')].find((b) => b.textContent === label);
  const toasts = () => [...app.root.shadow.querySelectorAll('.toast:not(.leaving) .toast-msg')].map((e) => e.textContent);
  let current = job('none');

  beforeEach(() => {
    vi.useFakeTimers();
    gm.store.set('settings', { daemonToken: 'token' });
    vi.spyOn(dom, 'isUserActivation').mockReturnValue(true);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    app = new AetherApp({ site: 'testsite', defaults: BASE_DEFAULTS });
    vi.spyOn(app.client, 'createJob').mockImplementation(async (id) => {
      current = job(id, { kind: 'single', status: 'collecting' });
      return { job: current, created: true };
    });
    vi.spyOn(app.client, 'putChunk').mockImplementation(async (jobId, seq) => ({ jobId, seq, works: 1, outputs: 2, skipped: 2, replayed: false }));
    vi.spyOn(app.client, 'action').mockImplementation(async (jobId, { action }) => ({ jobId, action, status: 'running', affected: 0, replayed: false }));
    vi.spyOn(app.client, 'listJobs').mockImplementation(async () => ({ rev: 1, incarnation: 'x', jobs: [current] }));
  });
  afterEach(() => {
    app.poller.stop();
    app.hud.destroy();
    app.root.destroy();
  });

  it('auth_error leaves no stuck "Waking" toast and logs the click', async () => {
    app.client.setState('auth_error');
    app.submitSingle('One', async () => work('1'), { workId: '1' });
    await vi.advanceTimersByTimeAsync(1);
    expect(toasts()).not.toContain('Waking aetherd…');
    expect(app.activity.list().at(-1)).toMatchObject({ workId: '1', outcome: 'failed', code: 'not_paired' });
  });

  it('holds clicks while asleep and runs each once the daemon is ready', async () => {
    app.client.setState('ready');
    app.client.noteIdleRemaining(600_000);
    let asleep = true;
    const create = vi.mocked(app.client.createJob).getMockImplementation()!;
    vi.mocked(app.client.createJob).mockImplementation(async (id, req) => {
      if (!asleep) return create(id, req);
      app.client.setState('sleeping');
      throw new DaemonError('asleep', 'gone');
    });
    const r1 = vi.fn(async () => work('1'));
    app.submitSingle('One', r1, { workId: '1' });
    app.submitSingle('Two', async () => work('2'), { workId: '2' });
    app.submitSingle('One again', async () => work('1'), { workId: '1' }); // same work: deduped
    await vi.advanceTimersByTimeAsync(1);
    expect(app.pendingCount).toBe(2);
    expect(button('Daemon asleep — Wake & Retry')).toBeDefined();
    expect(app.activity.list().map((e) => e.outcome)).toEqual(['waiting', 'waiting', 'discarded']);
    asleep = false;
    vi.spyOn(app.client, 'ping').mockImplementation(async () => {
      app.client.setState('ready');
      return 'ready';
    });
    button('Daemon asleep — Wake & Retry')!.click();
    await vi.advanceTimersByTimeAsync(1);
    expect(app.pendingCount).toBe(0);
    expect(vi.mocked(app.client.createJob).mock.calls).toHaveLength(5);
    expect(r1).toHaveBeenCalledTimes(1); // the resolved work is reused
    expect(app.activity.list().slice(0, 2).map((e) => e.outcome)).toEqual(['queued', 'queued']);
  });

  it('drops waiting clicks visibly on a pairing change and after 10 minutes', async () => {
    app.client.setState('ready');
    app.client.noteIdleRemaining(600_000);
    vi.mocked(app.client.createJob).mockRejectedValue(new DaemonError('asleep', 'gone'));
    app.submitSingle('One', async () => work('1'), { workId: '1' });
    await vi.advanceTimersByTimeAsync(1);
    expect(app.pendingCount).toBe(1);
    app.settings.update({ daemonToken: 'other' });
    expect(app.pendingCount).toBe(0);
    expect(toasts().some((t) => t?.includes('discarded: the daemon pairing changed'))).toBe(true);
    expect(app.activity.list().at(-1)).toMatchObject({ outcome: 'discarded', code: 'pairing_changed' });

    app.client.setState('ready');
    app.client.noteIdleRemaining(600_000);
    app.submitSingle('Two', async () => work('2'), { workId: '2' });
    await vi.advanceTimersByTimeAsync(1);
    expect(app.pendingCount).toBe(1);
    await vi.advanceTimersByTimeAsync(PENDING_TTL_MS);
    expect(app.pendingCount).toBe(0);
    expect(app.activity.list().at(-1)).toMatchObject({ outcome: 'discarded', code: 'expired' });
  });

  it('does not submit a work resolved after the pairing changed', async () => {
    app.client.setState('ready');
    app.client.noteIdleRemaining(600_000);
    app.submitSingle('One', async () => {
      app.settings.update({ daemonToken: 'other' });
      return work('1');
    }, { workId: '1' });
    await vi.advanceTimersByTimeAsync(1);
    expect(app.client.createJob).not.toHaveBeenCalled();
    expect(app.activity.list().at(-1)).toMatchObject({ outcome: 'discarded', code: 'pairing_changed' });
  });

  it('checks expiry on wake even if the background timer has not run', async () => {
    app.client.setState('ready');
    app.client.noteIdleRemaining(600_000);
    vi.mocked(app.client.createJob).mockRejectedValueOnce(new DaemonError('asleep', 'gone'));
    app.submitSingle('One', async () => work('1'), { workId: '1' });
    await vi.advanceTimersByTimeAsync(1);
    app.client.setState('sleeping');
    vi.setSystemTime(Date.now() + PENDING_TTL_MS);
    app.client.setState('ready');
    await vi.advanceTimersByTimeAsync(1);
    expect(app.client.createJob).toHaveBeenCalledTimes(1);
    expect(app.activity.list().at(-1)).toMatchObject({ outcome: 'discarded', code: 'expired' });
  });

  it('an all-skipped single job says "already archived" from the polled counts, after a retry', async () => {
    app.client.setState('ready');
    app.client.noteIdleRemaining(600_000);
    vi.mocked(app.client.createJob).mockRejectedValueOnce(new DaemonError('asleep', 'lost'));
    vi.spyOn(app.client, 'ping').mockResolvedValue('ready');
    app.submitSingle('Pixiv #7', async () => work('7'), { workId: '7' });
    await vi.advanceTimersByTimeAsync(1);
    button('Daemon asleep — Wake & Retry')!.click();
    await vi.advanceTimersByTimeAsync(1);
    current = { ...current, sealed: true, status: 'done', counts: { ...current.counts, accepted: 2, skipped: 2 } };
    app.poller.refresh();
    await vi.advanceTimersByTimeAsync(1);
    app.poller.refresh();
    await vi.advanceTimersByTimeAsync(1);
    expect(toasts().filter((t) => t === 'Pixiv #7: already archived.')).toHaveLength(1);
    expect(app.activity.list().at(-1)).toMatchObject({ workId: '7', outcome: 'skipped', jobId: current.id });
  });

  it('warns about a site cooldown before the click runs, and logs a rate-limited failure', async () => {
    app.client.setState('ready');
    app.client.noteIdleRemaining(600_000);
    const until = Date.now() + 42_000;
    app.submitSingle('Pixiv #8', async () => {
      throw new RateLimitedError(until);
    }, { workId: '8', cooldownUntil: () => until, siteLabel: 'Pixiv' });
    expect(toasts()).toContain('Pixiv rate limit — this download starts in about 42 s.');
    await vi.advanceTimersByTimeAsync(1);
    expect(app.activity.list().at(-1)).toMatchObject({ outcome: 'failed', code: 'rate_limited' });
  });

  it('shows the daemon error code with a sanitized detail and a Details view', async () => {
    app.client.setState('ready');
    app.client.noteIdleRemaining(600_000);
    vi.mocked(app.client.putChunk).mockRejectedValueOnce(new DaemonError('http', 'x', 403, { error: 'url_not_allowed', detail: 'url not allowed for site: https://u:p@evil.test/a.png?k=SECRET' }));
    app.submitSingle('Pixiv #9', async () => work('9'), { workId: '9' });
    await vi.advanceTimersByTimeAsync(1);
    const msg = toasts().find((t) => t?.startsWith('aetherd: url_not_allowed'));
    expect(msg).toBe('aetherd: url_not_allowed — url not allowed for site: https://evil.test/a.png');
    const toast = [...app.root.shadow.querySelectorAll('.toast')].find((t) => t.textContent?.includes('url_not_allowed'))!;
    (toast.querySelector('.toast-details-btn') as HTMLButtonElement).click();
    expect(toast.querySelector('.toast-details')?.textContent).toContain('#9 · download · failed · url_not_allowed');
    expect(app.root.layer.innerHTML).not.toContain('SECRET');
  });
});

describe('hover button press', () => {
  let root: UiRoot;
  afterEach(() => root.destroy());

  function setup(onMiss = vi.fn()) {
    root = createUiRoot();
    document.body.innerHTML = '<ul id="thumbs"><li data-id="1"><img></li><li data-id="2"><img></li></ul>';
    const [li1, li2] = [...document.querySelectorAll('#thumbs > li')] as HTMLElement[];
    const activate = vi.fn();
    const hb = new HoverButton({ root, allowUntrustedEvents: true, selector: '#thumbs > li', getWorkId: (el) => el.getAttribute('data-id'), onActivate: activate, onMiss });
    hb.attach();
    li1!.querySelector('img')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    return { hb, li1: li1!, li2: li2!, activate, onMiss };
  }

  it('a normal press and release activates the pressed work, never one hovered later', () => {
    const { hb, li1, li2, activate } = setup();
    hb.button.dispatchEvent(new PointerEvent('pointerdown'));
    li2.querySelector('img')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    hb.button.dispatchEvent(new PointerEvent('pointerup'));
    hb.button.dispatchEvent(new PointerEvent('lostpointercapture'));
    hb.button.click();
    expect(activate).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledWith(li1, '1', expect.any(MouseEvent));
    hb.detach();
  });

  it('a canceled press drops the click without falling through to new work', () => {
    const { hb, activate, onMiss } = setup();
    hb.button.dispatchEvent(new PointerEvent('pointerdown'));
    hb.button.dispatchEvent(new PointerEvent('pointercancel'));
    hb.button.click();
    expect(activate).not.toHaveBeenCalled();
    expect(onMiss).not.toHaveBeenCalled();
    hb.detach();
  });

  it('a recycled target is reported once (trusted) and never re-targeted', () => {
    const { hb, li1, activate, onMiss } = setup();
    hb.button.dispatchEvent(new PointerEvent('pointerdown'));
    li1.dataset['id'] = '3';
    hb.button.click();
    expect(activate).not.toHaveBeenCalled();
    expect(onMiss).toHaveBeenCalledWith('1');
    hb.detach();
  });

  it('untrusted dropped clicks write nothing; a trusted miss writes one entry', () => {
    gm.store.set('settings', { daemonToken: 'token' });
    const app = new AetherApp({ site: 'testsite', defaults: BASE_DEFAULTS });
    root = createUiRoot();
    document.body.innerHTML = '<ul id="thumbs"><li data-id="1"><img></li></ul>';
    const li = document.querySelector('#thumbs > li') as HTMLElement;
    const hb = new HoverButton({ root, selector: '#thumbs > li', getWorkId: (el) => el.getAttribute('data-id'), onActivate: vi.fn(), onMiss: (id) => app.clickMissed(id, 'thumbnail') });
    hb.attach();
    li.querySelector('img')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    li.dataset['id'] = '9';
    hb.button.click(); // untrusted: ignored silently
    expect(app.activity.list()).toHaveLength(0);
    vi.spyOn(dom, 'isUserActivation').mockReturnValue(true);
    li.querySelector('img')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    li.dataset['id'] = '10';
    hb.button.click();
    expect(app.activity.list()).toEqual([expect.objectContaining({ workId: '9', outcome: 'missed', code: 'target_changed' })]);
    hb.detach();
    app.hud.destroy();
    app.root.destroy();
  });
});

describe('toasts', () => {
  it('sticky toasts get ×; Details expands in place and keeps the toast open', async () => {
    vi.useFakeTimers();
    vi.spyOn(dom, 'isUserActivation').mockReturnValue(true);
    const root = createUiRoot();
    const t = new Toaster(root);
    t.show('Waking aetherd…', 'info', { timeoutMs: 0 });
    t.show('Failed', 'error', { details: () => 'line 1' });
    const [sticky, failed] = [...root.shadow.querySelectorAll('.toast')] as HTMLElement[];
    expect(sticky!.querySelector('.toast-close')).not.toBeNull();
    (failed!.querySelector('.toast-details-btn') as HTMLButtonElement).click();
    expect(failed!.querySelector('.toast-details')?.textContent).toBe('line 1');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(failed!.classList.contains('leaving')).toBe(false); // reading pins it
    (sticky!.querySelector('.toast-close') as HTMLButtonElement).click();
    expect(sticky!.classList.contains('leaving')).toBe(true);
    root.destroy();
  });
});
