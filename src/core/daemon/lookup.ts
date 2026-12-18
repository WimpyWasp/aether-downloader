// "Already archived" lookups for thumbnail badges: batched, cached, passive.
// Uses DaemonClient.peek() only, so it never wakes the daemon, never keeps it
// awake and never toasts. Positive results persist in script-private GM
// storage (keyed by pairing) so badges render while the daemon is asleep.
import { getValue, setValue } from '../gm.ts';
import { LRU } from '../lru.ts';
import type { DaemonClient, PeekResult } from './client.ts';
import { isKnownOlder } from './semver.ts';
import { MIN_DAEMON, type Job, type WorkStatus } from './types.ts';

export const LOOKUP_CACHE_KEY = 'archiveCache';
export const LOOKUP_DEBOUNCE_MS = 150;
export const LOOKUP_MAX_BATCH = 200;
export const LOOKUP_THROTTLE_MS = 5000;
export const LOOKUP_BACKOFF_MIN_MS = 5000;
export const LOOKUP_BACKOFF_MAX_MS = 60_000;
const MEMORY_MAX = 5000;
const PERSIST_MAX = 20_000;
const PERSIST_DELAY_MS = 5000;

interface Entry {
  gen: number;
  /** null = looked up, not archived. */
  status: WorkStatus | null;
}

type Packed = [id: string, saved: number, total: number, incomplete: 0 | 1];

interface Persisted {
  v: 1;
  pairing: string;
  works: Packed[];
}

export interface LookupOptions {
  client: DaemonClient;
  /** Badge setting; off stops every lookup. */
  enabled: () => boolean;
}

export class WorkLookup {
  private readonly mem = new LRU<string, Entry>(MEMORY_MAX);
  /** Positive results of the current pairing, insertion order = recency. */
  private persisted = new Map<string, WorkStatus>();
  private readonly dirty = new Map<string, WorkStatus | null>();
  private pairingId: string;
  private gen = 0;
  private readonly pending = new Set<string>();
  private readonly inFlight = new Set<string>();
  private sending = false;
  /** Bumped on every pairing change: an older flight's completion is ignored. */
  private epoch = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStale = -Infinity;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private backoff = 0;
  /** 404 or a daemon older than MIN_DAEMON: off until pairing/version/incarnation changes. */
  private offKey: string | null = null;
  /** 401: off until the pairing changes. */
  private authOff: string | null = null;
  private refreshOnReady = false;
  private readonly sources = new Set<() => Iterable<string>>();
  private readonly listeners = new Set<(ids: string[]) => void>();
  /** Jobs seen by this tab; status null = submitted here, not polled yet. */
  private readonly jobs = new Map<string, { saved: number; status: Job['status'] | null }>();
  private readonly cleanups: Array<() => void> = [];
  private destroyed = false;

  constructor(private readonly opts: LookupOptions) {
    const { client } = opts;
    this.pairingId = client.pairing.id;
    this.load();
    this.cleanups.push(
      client.onPairing(() => this.pairingChanged()),
      client.onState((s) => {
        if (s === 'ready') this.markStale(false);
      }),
      client.onPing((s) => {
        if (s !== 'ready' || this.destroyed) return;
        // Any ready ping re-arms a paused (backoff) lookup at once, except the
        // recovery ping peek() sends on failure (it must not reset the backoff).
        if (!this.sending) {
          this.clearRetry();
          this.backoff = 0;
        }
        if (this.refreshOnReady) {
          this.refreshOnReady = false;
          this.markStale(false);
        } else {
          this.want(this.visibleIds());
          this.schedule(0);
        }
      }),
    );
    const onVisible = (): void => {
      // The app sends a passive ping on visibility; re-query once it is ready.
      if (!document.hidden) this.refreshOnReady = true;
    };
    const onHide = (): void => this.flushPersist();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pagehide', onHide);
    this.cleanups.push(() => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pagehide', onHide);
    });
  }

  destroy(): void {
    this.destroyed = true;
    for (const c of this.cleanups.splice(0)) c();
    for (const t of [this.flushTimer, this.persistTimer, this.throttleTimer, this.retryTimer]) if (t !== null) clearTimeout(t);
    this.flushPersist();
  }

  /** Cached status: WorkStatus, null (not archived) or undefined (unknown). */
  status(id: string): WorkStatus | null | undefined {
    if (!this.opts.enabled()) return undefined;
    const e = this.mem.peek(id);
    if (e) return e.status;
    return this.persisted.get(id);
  }

  onUpdate(cb: (ids: string[]) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** Ids currently on screen; re-queried whenever the cache goes stale. */
  addSource(fn: () => Iterable<string>): () => void {
    this.sources.add(fn);
    return () => this.sources.delete(fn);
  }

  /**
   * Request ids that are not freshly cached (debounced, batched). Nothing is
   * queued while lookups are blocked: ready, retry and pairing changes
   * re-request the visible ids.
   */
  want(ids: Iterable<string>): void {
    if (!this.opts.enabled() || this.blocked()) return;
    let added = false;
    for (const id of ids) {
      const e = this.mem.get(id);
      if (e && e.gen === this.gen) continue;
      if (this.inFlight.has(id) || this.pending.has(id)) continue;
      this.pending.add(id);
      added = true;
    }
    if (added) this.schedule(LOOKUP_DEBOUNCE_MS);
  }

  /** Re-query everything on screen (badges on, or a setting changed). */
  refresh(): void {
    this.markStale(false);
    this.schedule(0); // ids left pending while badges were off
  }

  /** Clears all rendered state (badges off). */
  notifyAll(): void {
    this.emit([...this.visibleIds()]);
  }

  /**
   * Poll hook. A saved count that grows, or a job that reaches done/canceled,
   * makes the cache stale. A job first seen already finished with saved
   * pages counts too, except in a since=0 replay (page load or daemon
   * restart), which only seeds the tracking.
   */
  observeJobs(jobs: Job[], replay = false): void {
    let stale = false;
    const finished = (j: Job): boolean => j.status === 'done' || j.status === 'canceled';
    for (const j of jobs) {
      const prev = this.jobs.get(j.id);
      this.jobs.set(j.id, { saved: j.counts.saved, status: j.status });
      if (!prev) {
        if (!replay && finished(j) && j.counts.saved > 0) stale = true;
        continue;
      }
      if (j.counts.saved > prev.saved) stale = true;
      if (finished(j) && prev.status !== j.status) stale = true;
    }
    if (stale) this.markStale(true);
  }

  /** This tab submitted a job: its later transitions count even in a replay. */
  trackJob(id: string): void {
    if (!this.jobs.has(id)) this.jobs.set(id, { saved: 0, status: null });
  }

  // ─── internals ────────────────────────────────────────────────────

  private *visibleIds(): Iterable<string> {
    for (const src of this.sources) yield* src();
  }

  private emit(ids: string[]): void {
    if (!ids.length) return;
    for (const cb of [...this.listeners]) cb(ids);
  }

  /**
   * Stale-while-revalidate: rendered badges stay until the new response
   * arrives; the generation only decides which responses are accepted.
   * Throttled calls run on the trailing edge so final updates are not lost.
   */
  private markStale(throttled: boolean): void {
    const run = (): void => {
      this.throttleTimer = null;
      this.lastStale = Date.now();
      this.gen++;
      this.want(this.visibleIds());
    };
    if (!throttled) {
      if (this.throttleTimer !== null) clearTimeout(this.throttleTimer);
      run();
      return;
    }
    if (this.throttleTimer !== null) return;
    const wait = this.lastStale + LOOKUP_THROTTLE_MS - Date.now();
    if (wait <= 0) run();
    else this.throttleTimer = setTimeout(run, wait);
  }

  private pairingChanged(): void {
    const id = this.opts.client.pairing.id;
    if (id !== this.pairingId) {
      this.flushPersist();
      this.pairingId = id;
      this.mem.clear();
      this.pending.clear();
      // A flight of the old pairing is abandoned: its completion touches
      // nothing of the new pairing (see flush()).
      this.inFlight.clear();
      this.sending = false;
      this.epoch++;
      this.jobs.clear();
      // Sticky failures belonged to the old pairing.
      this.authOff = null;
      this.offKey = null;
      this.clearRetry();
      this.backoff = 0;
      this.load();
      this.gen++;
      this.notifyAll();
    }
    // Version or incarnation may have changed: a sticky-off may lift.
    this.want(this.visibleIds());
  }

  private stateKey(): string {
    const p = this.opts.client.pairing;
    return `${p.id}\n${p.version ?? ''}\n${p.incarnation ?? ''}`;
  }

  private blocked(): boolean {
    const { client } = this.opts;
    if (client.state !== 'ready' || !client.identityVerified) return true;
    const p = client.pairing;
    if (this.authOff === p.id) return true;
    if (isKnownOlder(p.version, MIN_DAEMON)) return true;
    if (this.offKey === this.stateKey()) return true;
    return this.retryTimer !== null;
  }

  private schedule(delay: number): void {
    if (!this.pending.size) return;
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, delay);
  }

  /** Requeue the batch and retry after a growing delay (5 s → 60 s). */
  private retryLater(requeue: () => void): void {
    requeue();
    this.backoff = Math.min(LOOKUP_BACKOFF_MAX_MS, this.backoff ? this.backoff * 2 : LOOKUP_BACKOFF_MIN_MS);
    this.clearRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.want(this.visibleIds());
      this.schedule(0);
    }, this.backoff);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private async flush(): Promise<void> {
    if (this.sending || !this.pending.size || !this.opts.enabled() || this.blocked()) return;
    // Only ids still on screen are sent; the rest are dropped.
    const visible = new Set(this.visibleIds());
    for (const id of this.pending) if (!visible.has(id)) this.pending.delete(id);
    if (!this.pending.size) return;
    const batch = [...this.pending].slice(0, LOOKUP_MAX_BATCH);
    for (const id of batch) {
      this.pending.delete(id);
      this.inFlight.add(id);
    }
    const gen = this.gen;
    const pairing = this.pairingId;
    const epoch = this.epoch;
    const key = this.stateKey();
    this.sending = true;
    let r: PeekResult;
    try {
      r = await this.opts.client.peek(batch);
    } catch {
      r = { ok: false, kind: 'transient' };
    }
    if (this.destroyed) return;
    if (epoch !== this.epoch) {
      // Old pairing: inFlight and sending already belong to the new one.
      this.want(this.visibleIds());
      this.schedule(0);
      return;
    }
    this.sending = false;
    for (const id of batch) this.inFlight.delete(id);
    const requeue = (): void => {
      const visible = new Set(this.visibleIds());
      for (const id of batch) if (visible.has(id)) this.pending.add(id);
    };
    if (r.ok) {
      this.backoff = 0;
      if (gen !== this.gen) requeue();
      else this.accept(batch, r.works);
    } else {
      switch (r.kind) {
        case 'not_ready':
        case 'stale':
          requeue();
          break;
        case 'auth':
          // Only stay off when the recovery ping confirmed the rejection;
          // otherwise retry with backoff like a transient failure.
          if (this.opts.client.state === 'auth_error') this.authOff = pairing;
          else this.retryLater(requeue);
          break;
        case 'invalid':
          console.warn('[Aether] lookup rejected a batch (422)', batch.length);
          this.retryLater(requeue);
          break;
        case 'transient':
          this.retryLater(requeue);
          break;
        case 'unsupported':
          this.offKey = key;
          break;
      }
    }
    this.schedule(0);
  }

  private accept(batch: string[], works: Record<string, WorkStatus>): void {
    const changed: string[] = [];
    for (const id of batch) {
      const raw = Object.hasOwn(works, id) ? works[id] : undefined;
      const status: WorkStatus | null = raw && Number.isFinite(raw.saved) && Number.isFinite(raw.total)
        ? { saved: raw.saved, total: raw.total, ...(raw.incomplete ? { incomplete: true } : {}) }
        : null;
      const before = this.status(id);
      this.mem.set(id, { gen: this.gen, status });
      if (!same(before, status)) changed.push(id);
      const stored = this.persisted.get(id);
      if (status) {
        // Insertion order = recency; bounded like the stored cache.
        this.persisted.delete(id);
        this.persisted.set(id, status);
        while (this.persisted.size > PERSIST_MAX) {
          const oldest = this.persisted.keys().next();
          if (oldest.done) break;
          this.persisted.delete(oldest.value);
        }
        if (!stored || !same(stored, status)) this.dirty.set(id, status);
      } else if (stored) {
        this.persisted.delete(id);
        this.dirty.set(id, null);
      }
    }
    if (this.dirty.size) this.schedulePersist();
    this.emit(changed);
  }

  // ─── GM persistence (script-private; never page-visible storage) ──

  private load(): void {
    this.persisted = new Map();
    if (!this.pairingId) return;
    const raw = getValue<Persisted | null>(LOOKUP_CACHE_KEY, null);
    if (!raw || raw.v !== 1 || raw.pairing !== this.pairingId || !Array.isArray(raw.works)) return;
    for (const w of raw.works) {
      if (!Array.isArray(w) || typeof w[0] !== 'string') continue;
      this.persisted.set(w[0], { saved: Number(w[1]) || 0, total: Number(w[2]) || 0, ...(w[3] ? { incomplete: true } : {}) });
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer !== null) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flushPersist();
    }, PERSIST_DELAY_MS);
  }

  /** Merge this tab's changes into the stored cache (other tabs write too). */
  private flushPersist(): void {
    if (this.persistTimer !== null) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    if (!this.dirty.size || !this.pairingId) {
      this.dirty.clear();
      return;
    }
    const raw = getValue<Persisted | null>(LOOKUP_CACHE_KEY, null);
    const merged = new Map<string, Packed>();
    if (raw && raw.v === 1 && raw.pairing === this.pairingId && Array.isArray(raw.works)) {
      for (const w of raw.works) if (Array.isArray(w) && typeof w[0] === 'string') merged.set(w[0], w);
    }
    for (const [id, s] of this.dirty) {
      merged.delete(id);
      if (s) merged.set(id, [id, s.saved, s.total, s.incomplete ? 1 : 0]);
    }
    this.dirty.clear();
    const works = [...merged.values()].slice(-PERSIST_MAX);
    setValue(LOOKUP_CACHE_KEY, { v: 1, pairing: this.pairingId, works } satisfies Persisted);
  }
}

function same(a: WorkStatus | null | undefined, b: WorkStatus | null): boolean {
  if (!a || !b) return (a ?? null) === b;
  return a.saved === b.saved && a.total === b.total && !!a.incomplete === !!b.incomplete;
}

/** Complete = every expected page saved and no missing ugoira frames. */
export function isComplete(s: WorkStatus): boolean {
  return s.total > 0 && s.saved >= s.total && !s.incomplete;
}
