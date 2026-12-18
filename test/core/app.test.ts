import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AetherApp } from '../../src/core/app.ts';
import { DaemonError } from '../../src/core/daemon/client.ts';
import { gmJobStore } from '../../src/core/daemon/submit.ts';
import type { Job, PlanResponse, WorkFacts } from '../../src/core/daemon/types.ts';
import { BASE_DEFAULTS } from '../../src/core/settings.ts';
import * as dom from '../../src/core/ui/dom.ts';
import { job } from '../helpers/daemon.ts';
import { installGm, type GmStub } from '../helpers/gm.ts';

const work: WorkFacts = { workId: '1', outputs: [{ page: 0, url: 'https://example.org/1.jpg' }] };
const plan: PlanResponse = { template: 'reviewed', skipScope: 'folder', items: [], new: 1, skip: 0, elsewhere: 0 };
let gm: GmStub;
let app: AetherApp;
let current: Job;

const button = (label: string) => [...app.root.shadow.querySelectorAll('button')].find((b) => b.textContent === label);
const settle = () => vi.advanceTimersByTimeAsync(1);

beforeEach(() => {
  vi.useFakeTimers();
  gm = installGm();
  gm.store.set('settings', { daemonToken: 'token' });
  app = new AetherApp({ site: 'testsite', defaults: BASE_DEFAULTS });
  app.client.setState('ready');
  app.client.noteIdleRemaining(15 * 60_000); // fresh: no wake needed before work
  current = job('existing', { status: 'collecting' });
  vi.spyOn(app.client, 'ping').mockResolvedValue('ready');
  vi.spyOn(app.client, 'getJob').mockImplementation(async () => ({ job: current, outputs: null }));
  vi.spyOn(app.client, 'createJob').mockImplementation(async (id) => {
    current = { ...current, id };
    return { job: current, created: true };
  });
  vi.spyOn(app.client, 'putChunk').mockImplementation(async (jobId, seq) => ({
    jobId, seq, works: 1, outputs: 1, skipped: 0, replayed: false,
  }));
  vi.spyOn(app.client, 'action').mockImplementation(async (jobId, { action }) => {
    current = { ...current, paused: action === 'pause', canceled: action === 'cancel', sealed: action === 'seal' };
    return { jobId, action, status: current.status, affected: 0, replayed: false };
  });
  vi.spyOn(app.client, 'listJobs').mockImplementation(async () => ({ rev: 1, incarnation: 'test', jobs: [current] }));
});

afterEach(() => {
  app.poller.stop();
  app.hud.destroy();
  app.root.destroy();
  gm.uninstall();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('pairs through the pairing card without a page token field or synthetic activation', () => {
  const prompt = vi.fn(() => '  new-token  ');
  vi.stubGlobal('prompt', prompt);
  app.start();
  expect(gm.menu.mock.calls.map(([name]) => name)).toEqual(['Settings', 'Pair / wake daemon']);
  gm.menu.mock.calls.find(([name]) => name === 'Pair / wake daemon')![1]();
  button('Set Token…')!.click();
  button('Clear Token')!.click();
  expect(app.client.paired).toBe(true);
  expect(prompt).not.toHaveBeenCalled();
  vi.spyOn(dom, 'isUserActivation').mockReturnValue(true);
  button('Set Token…')!.click();
  expect(prompt).toHaveBeenCalledTimes(1);
  expect(app.settings.get().daemonToken).toBe('new-token');
  expect(app.client.ping).toHaveBeenLastCalledWith({ passive: true });
  app.openSettings();
  expect(app.root.shadow.querySelector('input[type=password]')).toBeNull();
  expect(app.root.layer.innerHTML).not.toContain('new-token');
});

it('reuses the same single job after a lost creation response', async () => {
  vi.spyOn(dom, 'isUserActivation').mockReturnValue(true);
  vi.mocked(app.client.createJob).mockRejectedValueOnce(new DaemonError('asleep', 'lost'));
  const resolve = vi.fn(async () => work);
  app.submitSingle('One', resolve);
  await settle();
  button('Daemon asleep — Wake & Retry')!.click();
  await settle();
  const creates = vi.mocked(app.client.createJob).mock.calls;
  expect(creates).toHaveLength(2);
  expect(creates[0]).toEqual(creates[1]);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(app.client.putChunk).toHaveBeenCalledTimes(1);
  expect(app.client.action).toHaveBeenCalledWith(current.id, expect.objectContaining({ action: 'seal', finalSeq: 0 }));
});

it('retries the same reviewed collection, pauses, resumes and aborts before HUD dismissal', async () => {
  vi.spyOn(dom, 'isUserActivation').mockReturnValue(true);
  vi.mocked(app.client.createJob).mockRejectedValueOnce(new DaemonError('asleep', 'lost'));
  let signal!: AbortSignal;
  let release!: () => void;
  const nextPage = new Promise<void>((resolve) => (release = resolve));
  const advanced = vi.fn();
  await app.runCollection({
    title: 'Batch', source: {}, plan: { ...plan },
    async *pages(control) {
      signal = control.signal;
      await nextPage;
      yield { works: [work] };
      advanced();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      yield { works: [work] };
    },
  }, []);
  expect(gmJobStore().load()).toBeNull();
  button('Daemon asleep — Wake & Retry')!.click();
  await settle();
  const calls = vi.mocked(app.client.createJob).mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual(calls[1]);
  const options = { template: plan.template, skipScope: plan.skipScope };
  expect(calls[0]![1].options).toEqual(options);
  expect(gmJobStore().load()).toMatchObject({ id: current.id, options });
  button('Pause')!.click();
  release();
  await settle();
  expect(advanced).not.toHaveBeenCalled();
  button('Resume')!.click();
  await settle();
  expect(advanced).toHaveBeenCalledTimes(1);
  button('Cancel')!.click();
  expect(signal.aborted).toBe(true);
  expect(gmJobStore().load()).toBeNull();
  button('Close')!.click();
  await settle();
  expect(app.hud.visible).toBe(false);
  expect(app.client.putChunk).not.toHaveBeenCalled();
  expect(vi.mocked(app.client.action).mock.calls.map(([, req]) => req.action)).toEqual(['pause', 'resume', 'cancel']);
});

it('cancel stops a multi-chunk drain after the outstanding PUT and preserves another tab’s record', async () => {
  vi.spyOn(dom, 'isUserActivation').mockReturnValue(true);
  let release!: () => void;
  vi.mocked(app.client.putChunk).mockImplementationOnce((jobId, seq) => new Promise((resolve) => {
    release = () => resolve({ jobId, seq, works: 25, outputs: 25, skipped: 0, replayed: false });
  }));
  const run = app.runCollection({ title: 'Batch', source: {}, async *pages() {} }, Array(60).fill(work));
  await settle();
  gmJobStore().save({ ...gmJobStore().load()!, id: 'another' });
  button('Cancel')!.click();
  button('Close')!.click();
  release();
  await run;
  expect(app.client.putChunk).toHaveBeenCalledTimes(1);
  expect(gmJobStore().load()?.id).toBe('another');
  expect(app.client.action).toHaveBeenCalledTimes(1);
});

function saveRecord(): void {
  gmJobStore().save({ id: current.id, site: current.site, kind: 'collection', source: {}, nextSeq: 0, cursor: null, sealed: false, createdAt: 0 });
}

it.each(['recent', 'paused', 'sealed'])('does not offer recovery of a %s job', async (state) => {
  saveRecord();
  if (state === 'recent') current.updatedAt = Date.now();
  if (state === 'paused') current.status = 'paused';
  if (state === 'sealed') current.sealed = true;
  app.start();
  await settle();
  expect(button('Seal it')).toBeUndefined();
  expect(gmJobStore().load()?.id).toBe(state === 'sealed' ? undefined : current.id);
});

it.each(['idle', 'active', 'replaced'])('rechecks the %s job before sealing only acknowledged chunks', async (state) => {
  vi.spyOn(dom, 'isUserActivation').mockReturnValue(true);
  saveRecord();
  current.nextSeq = 3;
  app.start();
  await settle();
  if (state === 'active') current = { ...current, updatedAt: Date.now(), rev: 2 };
  if (state === 'replaced') gmJobStore().save({ ...gmJobStore().load()!, id: 'another' });
  button('Seal it')!.click();
  await settle();
  if (state === 'idle') {
    expect(app.client.action).toHaveBeenCalledWith('existing', expect.objectContaining({ action: 'seal', finalSeq: 2 }));
    expect(gmJobStore().load()).toBeNull();
  } else {
    expect(app.client.action).not.toHaveBeenCalled();
    expect(gmJobStore().load()?.id).toBe(state === 'active' ? 'existing' : 'another');
  }
});

it('shows "Daemon outdated" only for a known daemon older than MIN_DAEMON', () => {
  const verify = (version: string | null) =>
    (app.client as unknown as { setVerified(v: boolean, version: string | null, inc: string | null): void })
      .setVerified(true, version, 'inc');
  const link = () => app.root.shadow.querySelector<HTMLAnchorElement>('a.dock-outdated');
  expect(link()).toBeNull();
  verify('v1.0.0');
  expect(link()?.href).toBe('https://github.com/WimpyWasp/aether-downloader/releases/latest');
  expect(link()?.target).toBe('_blank');
  expect(link()?.rel).toBe('noopener noreferrer');
  verify('0.1.0-dev'); // non-semver: unknown, never outdated
  expect(link()).toBeNull();
  verify('v1.1.0');
  expect(link()).toBeNull();
  vi.mocked(app.client.ping).mockClear();
  verify('1.0.9');
  app.refreshStatus();
  expect(app.client.ping).not.toHaveBeenCalled();
});
