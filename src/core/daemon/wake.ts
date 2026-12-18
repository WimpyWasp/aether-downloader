// Gesture-bound wake-up (verdict §3.3). The protocol launch must happen
// synchronously inside a trusted click/keydown handler — with no `await`
// before it — so the browser keeps the user activation. A timer, a poll or a
// failed request NEVER fires aether://wake; they surface "Wake & Retry".
import { sleep } from '../util.ts';
import type { DaemonClient, DaemonState } from './client.ts';

export const WAKE_URL = 'aether://wake';
export const WAKE_BUDGET_MS = 10_000;
export const WAKE_POLL_MS = 150;

/**
 * Launch aether://wake by clicking an anchor inside our closed ShadowRoot.
 * Never location.href, never an iframe. Must run inside the gesture.
 */
export function triggerWakeSync(root: ShadowRoot): void {
  let a = root.querySelector<HTMLAnchorElement>('a[data-aether-wake]');
  if (!a) {
    a = document.createElement('a');
    a.href = WAKE_URL;
    a.dataset['aetherWake'] = '';
    a.setAttribute('aria-hidden', 'true');
    a.tabIndex = -1;
    a.hidden = true;
    root.appendChild(a);
  }
  a.click();
}

export type WakeOutcome = 'ready' | 'auth_error' | 'version_mismatch' | 'unreachable' | 'unpaired';

export interface WakeOptions {
  budgetMs?: number;
  intervalMs?: number;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  onProgress?: (s: DaemonState) => void;
}

/**
 * Poll /v1/ping every 150 ms until ready, within a 10 s total budget that
 * covers the Windows loopback SYN retry, the first-time protocol dialog and a
 * Defender scan. Stops immediately on 401. Budget spent → "unreachable".
 */
export async function waitUntilReady(client: DaemonClient, opts: WakeOptions = {}): Promise<WakeOutcome> {
  const budget = opts.budgetMs ?? WAKE_BUDGET_MS;
  const interval = opts.intervalMs ?? WAKE_POLL_MS;
  const now = opts.now ?? Date.now;
  const wait = opts.wait ?? ((ms: number) => sleep(ms));
  const deadline = now() + budget;
  for (;;) {
    const left = deadline - now();
    if (left <= 0) break;
    const s = await client.ping({ timeoutMs: Math.min(1500, Math.max(200, left)) });
    if (s === 'ready') {
      client.setState('ready'); // ping already applied it unless a newer probe won
      return s;
    }
    if (s === 'auth_error' || s === 'version_mismatch' || s === 'unpaired') return s;
    // sleeping (refused) → keep the "waking" label while the process launches
    client.setState(s === 'starting' ? 'starting' : 'waking');
    opts.onProgress?.(client.state);
    if (deadline - now() <= 0) break;
    await wait(interval);
  }
  client.setState('unreachable');
  return 'unreachable';
}

export interface WakeGateOptions extends WakeOptions {
  /** Unpaired or 401: open the pairing card. */
  onNeedsPairing: () => void;
  onOutcome?: (o: WakeOutcome) => void;
}

/** One wake poll per client: a second click while waking joins it. */
const wakes = new WeakMap<DaemonClient, Promise<WakeOutcome>>();

function sharedWait(client: DaemonClient, opts: WakeOptions): Promise<WakeOutcome> {
  let p = wakes.get(client);
  if (!p) {
    p = waitUntilReady(client, opts).finally(() => wakes.delete(client));
    wakes.set(client, p);
  }
  return p;
}

/** A wake poll is in progress for this client. */
export function isWaking(client: DaemonClient): boolean {
  return wakes.has(client);
}

/**
 * Run `task` once the daemon is ready, waking it from the current gesture if
 * needed. MUST be called synchronously from a trusted event handler: the
 * wake anchor is clicked before this function returns.
 *
 * A "ready" state that is close to the daemon's idle deadline counts as
 * asleep (the daemon may have exited since the last response). `onOutcome`
 * runs exactly once for every call, including the unpaired / re-pair case.
 * The returned promise never rejects for a wake failure: it resolves
 * undefined when the task did not run.
 */
export function runWithDaemon<T>(
  client: DaemonClient,
  root: ShadowRoot,
  opts: WakeGateOptions,
  task: () => Promise<T>,
): Promise<T | undefined> {
  const s = client.state;
  if (s === 'unpaired' || s === 'auth_error') {
    opts.onOutcome?.(s);
    opts.onNeedsPairing();
    return Promise.resolve(undefined);
  }
  let ready: Promise<WakeOutcome>;
  const stale = s === 'ready' && client.idleStale();
  if ((s === 'sleeping' || s === 'unreachable' || stale) && !wakes.has(client)) {
    triggerWakeSync(root); // synchronous, still inside the gesture
    client.setState('waking');
    ready = sharedWait(client, opts);
  } else if (s === 'waking' || s === 'starting' || s === 'sleeping' || s === 'unreachable' || stale) {
    ready = sharedWait(client, opts);
  } else if (s === 'version_mismatch') {
    ready = Promise.resolve('version_mismatch');
  } else {
    ready = Promise.resolve('ready');
  }
  return ready.then((o) => {
    opts.onOutcome?.(o);
    if (o === 'auth_error' || o === 'unpaired') opts.onNeedsPairing();
    return o === 'ready' ? task() : undefined;
  });
}
