// Shared shell for a site script: one ShadowRoot UI, the daemon client and
// its gesture-bound wake gate, the dock (status + action + HUD) and 1 s
// poller, pairing/settings modals,
// menu commands, and the single-work / collection submission flows. Sites
// supply parsing and collection; nothing here knows a site by name.
import { ActivityLog, formatEntry, sanitizeDetail, type ActivityOutcome } from './activity.ts';
import { CollectionControl } from './collection.ts';
import { DaemonClient, DaemonError } from './daemon/client.ts';
import { JobPoller } from './daemon/poll.ts';
import { isKnownOlder } from './daemon/semver.ts';
import { clearMatchingJob, CollectingJobExistsError, gmJobStore, jobAction, JobSubmitter, type JobStore, type PersistedJob } from './daemon/submit.ts';
import { MIN_DAEMON, type Job, type PlanResponse, type WorkFacts } from './daemon/types.ts';
import { runWithDaemon, type WakeOutcome } from './daemon/wake.ts';
import { getScriptInfo, registerMenuCommand, type ScriptInfo } from './gm.ts';
import { RateLimitedError } from './net/http.ts';
import { SettingsStore, type UiSettings } from './settings.ts';
import { Dock, type DockAction, type DockActionHandle } from './ui/dock.ts';
import { Hud, isTerminal, type HudModel } from './ui/hud.ts';
import { openBatchReview, openPairingCard, openSettingsModal, type ModalHandle, type ReviewOptions } from './ui/modal.ts';
import { createUiRoot, type UiRoot } from './ui/root.ts';
import { Toaster } from './ui/toast.ts';
import { isAbortError } from './util.ts';

export interface AppOptions {
  site: string;
  defaults: UiSettings;
  /** Representative work for the settings path preview. */
  sampleWork?: () => WorkFacts | null;
  /** Site hook for every poll update (e.g. needs_browser auto-repair). */
  onJobs?: (jobs: Job[], meta: { replay: boolean }) => void;
  /** This tab created or adopted a job. */
  onJobTracked?: (jobId: string) => void;
  /** HUD "Repair" button. */
  onRepair?: (job: Job) => Promise<void>;
  jobStore?: JobStore;
  /** The site draws "already archived" badges (shows the badge setting). */
  badges?: boolean;
}

/** One batch page from a site collector. */
export interface CollectedPage {
  works: WorkFacts[];
  cursor?: unknown;
}

export interface CollectionResult {
  stopReason?: string;
  note?: string;
}

export interface CollectionSpec {
  title: string;
  source: unknown;
  /** Pages after the review: yields works incrementally. */
  pages: (control: CollectionControl) => AsyncIterable<CollectedPage>;
  plan?: PlanResponse | null;
  /** Called when the generator finishes (stop reason for the HUD). */
  result?: () => CollectionResult;
  /** Known total up front (Pixiv id lists); otherwise counted as pages arrive. */
  discovered?: number;
}

const RECOVERY_IDLE_MS = 2 * 60_000;
/** A single-work click waiting for the daemon is dropped after this long. */
export const PENDING_TTL_MS = 10 * 60_000;
export const PENDING_MAX = 20;

type Focus = Omit<HudModel, 'job'> & { jobId: string | null };

export interface SingleOptions {
  /** The clicked work (activity log key and pending-queue dedupe). */
  workId?: string;
  source?: unknown;
  /** Site metadata cooldown (epoch ms): checked before the click runs. */
  cooldownUntil?: () => number;
  /** Shown in the cooldown notice, e.g. "Pixiv". */
  siteLabel?: string;
}

export interface WithDaemonHooks {
  /** The wake gate's outcome, exactly once per call. */
  onOutcome?: (o: WakeOutcome) => void;
}

/** A single-work click held until the daemon is ready again. */
interface PendingClick {
  key: string;
  title: string;
  act: string;
  /** Pairing id when the click happened: a different pairing drops it. */
  pairing: string;
  at: number;
  task: () => Promise<void>;
}

/** A sealed single job whose result is not final yet. */
interface SingleWatch {
  act: string;
  title: string;
  last: ActivityOutcome | null;
}

/** Stable code + sanitized detail + message for any error. */
export function describeError(err: unknown): { code: string; detail: string; message: string } {
  if (err instanceof DaemonError) {
    const raw = err.body?.['detail'];
    const detail = raw === undefined || raw === null ? '' : sanitizeDetail(typeof raw === 'string' ? raw : JSON.stringify(raw));
    const code = err.code || err.kind;
    return { code, detail, message: `aetherd: ${code}${detail ? ` — ${detail}` : ''}` };
  }
  if (err instanceof RateLimitedError) {
    return { code: 'rate_limited', detail: `until ${new Date(err.until).toLocaleTimeString()}`, message: `Rate limited by the site — paused until ${new Date(err.until).toLocaleTimeString()}.` };
  }
  if (err instanceof CollectingJobExistsError) return { code: 'collecting_job_exists', detail: '', message: err.message };
  const msg = sanitizeDetail(err instanceof Error ? err.message : String(err));
  return { code: err instanceof Error && err.name !== 'Error' ? err.name : 'error', detail: msg, message: msg };
}

export class AetherApp {
  readonly root: UiRoot;
  readonly toast: Toaster;
  readonly settings: SettingsStore;
  readonly client: DaemonClient;
  readonly poller: JobPoller;
  readonly hud: Hud;
  readonly dock: Dock;
  private focus: Focus | null = null;
  /** Jobs created or adopted by this tab (auto-repair scope). */
  private readonly mine = new Set<string>();
  private retry: (() => Promise<unknown>) | null = null;
  private readonly collections = new Map<string, CollectionControl>();
  private pairing: ModalHandle | null = null;
  private readonly store: JobStore;
  readonly info: ScriptInfo = getScriptInfo();
  readonly activity: ActivityLog;
  /** Single-work clicks waiting for the daemon (Wake & Retry or next ready). */
  private pending: PendingClick[] = [];
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly singles = new Map<string, SingleWatch>();

  constructor(private readonly opts: AppOptions) {
    this.root = createUiRoot();
    this.toast = new Toaster(this.root);
    this.settings = new SettingsStore(opts.defaults);
    this.store = opts.jobStore ?? gmJobStore();
    this.activity = new ActivityLog(opts.site);
    const s = (): UiSettings => this.settings.get();
    this.client = new DaemonClient(opts.site, () => ({ port: s().daemonPort, token: s().daemonToken }));
    this.settings.subscribe(() => this.client.pairingChanged());
    this.client.onPairing(() => this.dropPending((p) => p.pairing !== this.client.pairing.id, 'pairing_changed', 'the daemon pairing changed'));
    this.client.onState((st) => {
      if (st === 'ready') this.flushPending();
    });
    this.poller = new JobPoller(this.client, {
      onJobs: (jobs, meta) => {
        for (const job of jobs) {
          if (!job.canceled || !this.collections.has(job.id)) continue;
          this.cancelCollection(job.id);
        }
        this.observeSingles(jobs);
        this.paint();
        opts.onJobs?.(jobs, meta);
      },
      onAsleep: () => {
        if (!this.retry) this.asleep(() => Promise.resolve(this.poller.start()));
      },
      keepAlive: () => this.collections.size > 0,
    });
    this.dock = new Dock(this.root, this.client, () => this.openPairing());
    this.dock.onMiss = () => this.clickMissed('', 'page');
    this.hud = new Hud(this.root, {
      pause: (e) => this.jobAct(e, 'pause'),
      resume: (e) => this.jobAct(e, 'resume'),
      cancel: (e) => this.jobAct(e, 'cancel'),
      retryMissing: (e) => this.jobAct(e, 'retry_missing'),
      repair: () => {
        const job = this.focusedJob();
        if (job && opts.onRepair) void this.withDaemon(() => opts.onRepair!(job)).catch((err) => this.handleError(err));
      },
      wakeRetry: () => {
        const task = this.retry;
        this.retry = null;
        if (this.focus) this.focus.phase = this.collections.size > 0 ? 'submitting' : 'stopped';
        // Synchronous from the click: the wake anchor fires in-gesture.
        // Waiting single clicks run once the daemon is ready; the retry slot
        // (polling, collections, job controls) runs as before.
        void this.withDaemon(task ?? (() => this.client.ping()))
          .then(() => this.flushPending())
          .catch((err) => this.handleError(err, task ?? undefined));
      },
      dismiss: () => {
        this.dropPending(() => true, 'dismissed', 'the progress panel was closed');
        this.focus = null;
        this.hud.hide();
      },
    }, undefined, {}, this.dock.hudSlot);
  }

  /**
   * Show the page's download action in the dock. Dispose is ownership-checked:
   * a slow teardown of an older route never clears a newer route's action.
   */
  setAction(a: DockAction): DockActionHandle {
    return this.dock.setAction(a);
  }

  /**
   * Passive status refresh (does not reset the daemon's idle timer). Skipped
   * for a known daemon older than MIN_DAEMON, which would treat it as an
   * active ping, and while a wake is polling.
   */
  refreshStatus(): void {
    if (!this.client.paired || this.client.state === 'waking') return;
    if (isKnownOlder(this.client.version, MIN_DAEMON)) return;
    void this.client.ping({ passive: true });
  }

  private readonly onVisibility = (): void => {
    if (!document.hidden) this.refreshStatus();
  };

  /** Page-load wiring: menu commands, authenticated ping (paired only), stale collection check. */
  start(): void {
    registerMenuCommand('Settings', () => this.openSettings());
    registerMenuCommand('Pair / wake daemon', () => this.openPairing());
    document.addEventListener('visibilitychange', this.onVisibility);
    if (!this.client.paired) return; // unpaired: no automatic ping
    // Passive: a page load is not activity. A 1.0 daemon ignores ?passive=1.
    void this.client.ping({ passive: true }).then(async (state) => {
      if (state !== 'ready') return;
      const record = this.store.load();
      if (!record || record.sealed || record.site !== this.opts.site) return;
      const job = await this.staleJob(record);
      if (!job) return;
      this.toast.show('An earlier collection was left unsealed.', 'warn', {
        action: { label: 'Seal it', onClick: () => void this.withDaemon(() => this.sealStale(record, job.rev)).catch((e) => this.handleError(e)) },
      });
    }).catch((err) => this.handleError(err));
  }

  /** GM storage is shared across tabs. Check again when the user acts. */
  private async staleJob(record: PersistedJob): Promise<Job | null> {
    const { job } = await this.client.getJob(record.id, true);
    if (job.id !== record.id || job.site !== this.opts.site || job.kind !== 'collection' || this.store.load()?.id !== job.id) return null;
    if (job.sealed || job.canceled || job.status === 'done' || job.status === 'canceled') {
      clearMatchingJob(this.store, job.id);
      return null;
    }
    if (job.status !== 'collecting' || job.paused || this.collections.has(job.id)) return null;
    if (!Number.isFinite(job.updatedAt) || Date.now() - job.updatedAt < RECOVERY_IDLE_MS) return null;
    // Older daemons cannot prove how many responses were lost. Fail closed.
    if (!Number.isSafeInteger(job.nextSeq) || job.nextSeq < record.nextSeq) return null;
    return job;
  }

  private async sealStale(record: PersistedJob, rev: number): Promise<void> {
    const job = await this.staleJob(record);
    if (!job || job.rev !== rev) return;
    const sub = new JobSubmitter(this.client, this.store);
    sub.resume({ ...record, nextSeq: job.nextSeq });
    // Even an empty recovered job uses a conditional seal (-1). A late
    // chunk from another tab must cause a conflict, never a blind cancel.
    await sub.seal();
    this.track(job.id, 'Earlier collection', 'sealed');
  }

  /**
   * Gesture-bound daemon gate. MUST be called synchronously from a trusted
   * click/keydown handler (no await before it).
   */
  withDaemon<T>(task: () => Promise<T>, hooks: WithDaemonHooks = {}): Promise<T | undefined> {
    const st = this.client.state;
    // Only a wake shows progress: never for re-pair or version errors.
    const cold = this.client.paired && (st === 'sleeping' || st === 'unreachable' || st === 'waking' || st === 'starting' || (st === 'ready' && this.client.idleStale()));
    let dismiss: (() => void) | null = null;
    let shown: string | null = null;
    let done = false;
    const progress = (s: string): void => {
      if (done) return;
      const msg = s === 'starting' ? 'aetherd is starting…' : 'Waking aetherd…';
      if (msg === shown) return;
      dismiss?.();
      shown = msg;
      dismiss = this.toast.show(msg, 'info', { timeoutMs: 0 });
    };
    if (cold) progress(st === 'starting' ? 'starting' : 'waking');
    return runWithDaemon(this.client, this.root.shadow, {
      onNeedsPairing: () => this.openPairing(),
      onProgress: progress,
      onOutcome: (o) => {
        done = true;
        dismiss?.();
        if (o === 'unreachable') this.toast.show('aetherd is not installed or failed to start.', 'error');
        if (o === 'version_mismatch') this.toast.show('aetherd API version mismatch — update the daemon or this script.', 'error');
        hooks.onOutcome?.(o);
      },
    }, task);
  }

  private readonly setToken = (): void => {
    const token = window.prompt(`Paste the aetherd site token for ${this.opts.site}`)?.trim();
    if (!token) return;
    this.settings.update({ daemonToken: token });
    this.client.pairingChanged();
    void this.client.ping({ passive: true });
  };

  private readonly clearToken = (): void => {
    this.settings.update({ daemonToken: '' });
  };

  openPairing(): void {
    if (this.pairing) return;
    this.pairing = openPairingCard(this.root, {
      site: this.opts.site,
      client: this.client,
      about: `Script ${this.info.version} · ${this.info.handler} ${this.info.handlerVersion}`.trim(),
      hasToken: () => this.client.paired,
      onSetToken: this.setToken,
      onClearToken: this.clearToken,
      onWake: () => void this.withDaemon(async () => this.toast.show('aetherd is ready.', 'success')),
    });
    void this.pairing.closed.then(() => (this.pairing = null));
    this.refreshStatus();
  }

  openSettings(): void {
    openSettingsModal(this.root, {
      site: this.opts.site,
      store: this.settings,
      hasToken: () => this.client.paired,
      onSetToken: this.setToken,
      onClearToken: this.clearToken,
      client: this.client,
      sampleWork: this.opts.sampleWork ?? (() => null),
      badges: this.opts.badges === true,
      activity: this.activity,
      withDaemon: (task) => this.withDaemon(task),
      openPairing: () => this.openPairing(),
    });
  }

  review(opts: ReviewOptions): Promise<boolean> {
    return openBatchReview(this.root, opts);
  }

  /** Dry-run plan for the review dialog; null when it cannot be computed. */
  async planSample(works: WorkFacts[]): Promise<PlanResponse | null> {
    if (!works.length) return null;
    try {
      return await this.client.plan({ works, options: {} });
    } catch (err) {
      if (err instanceof RangeError || (err instanceof DaemonError && err.needsWake)) throw err;
      return null;
    }
  }

  // ─── HUD focus ───────────────────────────────────────────────────

  private focusedJob(): Job | null {
    const id = this.focus?.jobId;
    return id ? (this.poller.job(id) ?? null) : null;
  }

  private paint(): void {
    if (!this.focus) return;
    const { jobId: _id, ...rest } = this.focus;
    this.hud.render({ ...rest, job: this.focusedJob(), pending: this.pending.length });
  }

  /** True for jobs this tab created or adopted. */
  owns(jobId: string): boolean {
    return this.mine.has(jobId);
  }

  track(jobId: string, title: string, phase: HudModel['phase'] = 'sealed'): void {
    this.mine.add(jobId);
    this.opts.onJobTracked?.(jobId);
    this.focus = { jobId, title, phase, discovered: 0 };
    this.paint();
    this.poller.start();
  }

  private asleep(task: () => Promise<unknown>): void {
    this.retry = task;
    if (!this.focus) this.focus = { jobId: null, title: 'aetherd', phase: 'asleep', discovered: 0 };
    else this.focus.phase = 'asleep';
    this.paint();
  }

  private cancelCollection(id: string): void {
    this.collections.get(id)?.cancel();
    this.collections.delete(id);
    clearMatchingJob(this.store, id);
    if (this.focus?.jobId === id) this.focus.phase = 'stopped';
  }

  private jobAct(_e: MouseEvent, action: 'pause' | 'resume' | 'cancel' | 'retry_missing'): void {
    const id = this.focus?.jobId;
    if (!id) return;
    const control = this.collections.get(id);
    if (action === 'cancel') {
      this.cancelCollection(id);
      this.paint();
    }
    const task = async (): Promise<void> => {
      try {
        await jobAction(this.client, id, action);
        if (action === 'resume') control?.resume();
        this.poller.start();
      } catch (err) {
        if (action === 'pause' && !(err instanceof DaemonError && err.needsWake)) control?.resume();
        throw err;
      }
    };
    if (action === 'pause') control?.pause();
    void this.withDaemon(task).catch((err) => this.handleError(err, task));
  }

  /** Uniform error surface. Asleep/draining → Wake & Retry (never a timer wake). */
  handleError(err: unknown, retry?: () => Promise<unknown>, activityId?: string): void {
    const details = activityId ? { details: () => {
      const e = this.activity.get(activityId);
      return e ? formatEntry(e) : 'No activity entry.';
    } } : {};
    if (isAbortError(err)) return;
    if (err instanceof DaemonError) {
      if (err.needsWake) {
        // The HUD shows "Daemon asleep — Wake & Retry"; its click wakes in-gesture.
        this.asleep(retry ?? (() => this.client.ping()));
        return;
      }
      if (err.kind === 'auth' || err.kind === 'unpaired') {
        this.toast.show('aetherd rejected the token — pair again.', 'error');
        this.openPairing();
        return;
      }
      if (err.kind === 'starting') {
        this.toast.show('aetherd is still starting — try again in a moment.', 'warn', details);
        return;
      }
      this.toast.show(describeError(err).message, 'error', details);
      return;
    }
    if (err instanceof CollectingJobExistsError) {
      this.toast.show('Another collection is still open for this site. Seal or cancel it first.', 'warn');
      if (err.jobId) {
        // Viewing a conflict must not enable automatic repair for another tab.
        this.focus = { jobId: err.jobId, title: 'Open collection', phase: 'stopped', discovered: 0 };
        this.paint();
        this.poller.start();
      }
      return;
    }
    if (err instanceof RateLimitedError) {
      this.toast.show(describeError(err).message, 'warn', details);
      return;
    }
    console.error('[Aether]', err);
    this.toast.show(describeError(err).message, 'error', details);
  }

  /** A real click that could not be matched to its work: say so, log it. */
  clickMissed(workId: string, where: 'thumbnail' | 'page'): void {
    this.activity.add({ workId: workId || '?', action: 'download', outcome: 'missed', code: where === 'page' ? 'page_changed' : 'target_changed' });
    this.toast.show(where === 'page' ? 'Page changed — try again.' : 'Click missed — thumbnail changed, try again.', 'warn');
  }

  // ─── Flows ───────────────────────────────────────────────────────

  /**
   * One work → one sealed `single` job. Call synchronously from the gesture.
   * Each click writes one activity entry, updated as it progresses. When the
   * daemon is asleep (or goes away mid-submit) the click waits in a pending
   * queue tied to the current pairing and runs once the daemon is ready.
   */
  submitSingle(title: string, resolve: () => Promise<WorkFacts>, o: SingleOptions = {}): void {
    const key = o.workId || title;
    const act = this.activity.add({ workId: o.workId || '?', action: 'download', outcome: 'started' });
    const until = o.cooldownUntil?.() ?? 0;
    const wait = until - Date.now();
    if (wait > 0) {
      const secs = Math.ceil(wait / 1000);
      this.toast.show(`${o.siteLabel ?? 'Site'} rate limit — this download starts in about ${secs} s.`, 'warn');
      this.activity.update(act, { code: 'site_cooldown', detail: `starts after the site cooldown (${secs} s)` });
    }
    let work: WorkFacts | null = null;
    const pairing = this.client.pairing.id;
    const checkPairing = (): void => {
      if (pairing !== this.client.pairing.id) throw new Error('Daemon pairing changed.');
    };
    const sub = new JobSubmitter(this.client, null, undefined, async () => checkPairing());
    const task = async (): Promise<void> => {
      checkPairing();
      work ??= await resolve();
      checkPairing();
      if (!o.workId) this.activity.update(act, { workId: work.workId });
      if (!sub.id) {
        await sub.begin({ kind: 'single', source: o.source ?? { workId: work.workId } });
      } else await sub.ensureCreated();
      if (sub.nextSeq === 0 && sub.buffered === 0) await sub.add([work]);
      await sub.seal();
      this.root.announce(`Queued ${title}`);
      this.activity.update(act, { outcome: 'queued', jobId: sub.id!, detail: '' });
      this.singles.set(sub.id!, { act, title, last: null });
      this.track(sub.id!, title, 'sealed');
    };
    const item: PendingClick = { key, title, act, pairing, at: Date.now(), task };
    void this.withDaemon(task, {
      onOutcome: (outcome) => {
        if (outcome === 'unreachable') this.pend(item);
        else if (outcome !== 'ready') this.activity.update(act, { outcome: 'failed', code: outcome === 'version_mismatch' ? 'version_mismatch' : 'not_paired' });
      },
    }).catch((err) => this.singleFailed(item, err));
  }

  private singleFailed(item: PendingClick, err: unknown): void {
    if (item.pairing !== this.client.pairing.id) {
      this.discardAfterPairingChange(item);
      return;
    }
    if (isAbortError(err)) {
      this.activity.update(item.act, { outcome: 'canceled', code: 'aborted' });
      return;
    }
    if (err instanceof DaemonError && err.needsWake) {
      this.pend(item);
      return;
    }
    const d = describeError(err);
    this.activity.update(item.act, { outcome: 'failed', code: d.code, detail: d.detail });
    this.handleError(err, undefined, item.act);
  }

  private discardAfterPairingChange(item: PendingClick): void {
    this.activity.update(item.act, { outcome: 'discarded', code: 'pairing_changed' });
    this.toast.show('Download discarded: the daemon pairing changed.', 'warn');
  }

  /** Hold a single click until the daemon is ready (deduped by work, capped). */
  private pend(item: PendingClick): void {
    if (item.pairing !== this.client.pairing.id) {
      this.discardAfterPairingChange(item);
      return;
    }
    const known = this.pending.find((p) => p.key === item.key);
    if (known && known !== item) {
      this.activity.update(item.act, { outcome: 'discarded', code: 'duplicate', detail: 'the same work is already waiting' });
    } else {
      if (!known) {
        if (this.pending.length >= PENDING_MAX) {
          this.activity.update(item.act, { outcome: 'discarded', code: 'queue_full' });
          this.toast.show(`Too many downloads waiting for aetherd (max ${PENDING_MAX}) — ${item.title} was dropped.`, 'warn');
          return;
        }
        this.pending.push(item);
      }
      this.activity.update(item.act, { outcome: 'waiting', code: 'daemon_asleep' });
    }
    this.schedulePendingExpiry();
    // Wake & Retry wakes the daemon; the queue runs once it is ready.
    if (!this.focus) this.focus = { jobId: null, title: 'aetherd', phase: 'asleep', discovered: 0 };
    else this.focus.phase = 'asleep';
    this.paint();
  }

  /** Run every waiting click of the current pairing (daemon is ready). */
  private flushPending(): void {
    if (!this.pending.length || this.client.state !== 'ready') return;
    this.dropPending((p) => p.pairing !== this.client.pairing.id, 'pairing_changed', 'the daemon pairing changed');
    // Background tabs may resume before their expiry timer runs.
    const now = Date.now();
    this.dropPending((p) => now - p.at >= PENDING_TTL_MS, 'expired', 'they waited more than 10 minutes');
    const run = this.pending;
    this.pending = [];
    this.schedulePendingExpiry();
    if (this.focus?.phase === 'asleep' && !this.retry) this.focus.phase = 'stopped';
    this.paint();
    for (const item of run) {
      this.activity.update(item.act, { outcome: 'started', code: '' });
      item.task().catch((err) => this.singleFailed(item, err));
    }
  }

  /** Visibly drop waiting clicks that match. */
  private dropPending(match: (p: PendingClick) => boolean, code: string, why: string): void {
    const gone = this.pending.filter(match);
    if (!gone.length) return;
    this.pending = this.pending.filter((p) => !match(p));
    for (const p of gone) this.activity.update(p.act, { outcome: 'discarded', code });
    const n = gone.length;
    this.toast.show(`${n} waiting download${n === 1 ? '' : 's'} discarded: ${why}.`, 'warn', { details: () => gone.map((p) => p.title).join('\n') });
    this.schedulePendingExpiry();
    this.paint();
  }

  private schedulePendingExpiry(): void {
    if (this.pendingTimer !== null) clearTimeout(this.pendingTimer);
    this.pendingTimer = null;
    if (!this.pending.length) return;
    const oldest = Math.min(...this.pending.map((p) => p.at));
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      const now = Date.now();
      this.dropPending((p) => now - p.at >= PENDING_TTL_MS, 'expired', 'they waited more than 10 minutes');
      this.schedulePendingExpiry();
    }, Math.max(0, oldest + PENDING_TTL_MS - Date.now()));
  }

  /** Waiting single clicks (tests, HUD). */
  get pendingCount(): number {
    return this.pending.length;
  }

  /**
   * Final result of this tab's single jobs, from the polled job counts (a
   * retry or repair reopens the job; its next end updates the entry).
   */
  private observeSingles(jobs: Job[]): void {
    for (const j of jobs) {
      const w = this.singles.get(j.id);
      if (!w || !isTerminal(j)) continue;
      const c = j.counts;
      const failed = c.failed + c.unknown;
      let outcome: ActivityOutcome;
      if (j.canceled || j.status === 'canceled') outcome = 'canceled';
      else if (c.needsBrowser > 0) outcome = 'needs_browser';
      else if (failed > 0) outcome = 'failed';
      else if (c.saved === 0 && c.skipped > 0) outcome = 'skipped';
      else outcome = 'saved';
      if (outcome === w.last) continue;
      w.last = outcome;
      const parts = [`${c.saved} saved`, `${c.skipped} skipped`];
      if (failed) parts.push(`${failed} failed`);
      if (c.needsBrowser) parts.push(`${c.needsBrowser} need browser`);
      this.activity.update(w.act, { outcome, code: outcome === 'failed' ? 'output_failed' : '', detail: parts.join(', ') });
      const details = { details: () => formatEntry(this.activity.get(w.act) ?? { id: '', t: 0, site: this.opts.site, workId: '?', action: 'download', outcome }) };
      if (outcome === 'skipped') this.toast.show(`${w.title}: already archived.`, 'info');
      else if (outcome === 'failed') this.toast.show(`${w.title}: download failed.`, 'error', details);
      if (outcome === 'saved' || outcome === 'skipped' || outcome === 'canceled') this.singles.delete(j.id);
    }
  }

  /** Stream a confirmed review. Keep the iterator and submission across wakes. */
  async runCollection(spec: CollectionSpec, initial: WorkFacts[]): Promise<void> {
    const control = new CollectionControl();
    const sub = new JobSubmitter(this.client, this.store, undefined, control.checkpoint);
    const it = spec.pages(control)[Symbol.asyncIterator]();
    const options = spec.plan ? { template: spec.plan.template, skipScope: spec.plan.skipScope } : {};
    const progress: Focus = { jobId: null, title: spec.title, phase: 'collecting', discovered: spec.discovered ?? initial.length };
    this.focus = progress;
    this.paint();
    let queuedInitial = false;
    let finished = false;
    const step = async (): Promise<void> => {
      await control.checkpoint();
      if (!sub.id) await sub.begin({ kind: 'collection', source: spec.source, options, persist: true });
      else await sub.ensureCreated();
      if (!progress.jobId) {
        const id = sub.id!;
        progress.jobId = id;
        this.collections.set(id, control);
        this.mine.add(id);
        this.opts.onJobTracked?.(id);
        this.poller.start();
      }
      if (!queuedInitial) {
        queuedInitial = true;
        await sub.add(initial);
      } else await sub.drain();
      while (!finished) {
        await control.checkpoint();
        let n: IteratorResult<CollectedPage>;
        try {
          n = await it.next();
        } catch (err) {
          control.signal.throwIfAborted();
          // Preserve accepted work on a site failure or route change.
          progress.stopReason = isAbortError(err) ? 'aborted' : err instanceof RateLimitedError ? 'rate_limited' : 'collector_error';
          finished = true;
          break;
        }
        await control.checkpoint();
        if (n.done) {
          finished = true;
          break;
        }
        if (spec.discovered === undefined) progress.discovered += n.value.works.length;
        progress.phase = 'collecting';
        this.paint();
        await sub.add(n.value.works, n.value.cursor);
      }
      const result = spec.result?.();
      progress.stopReason ??= result?.stopReason;
      progress.note = result?.note;
      progress.phase = 'submitting';
      this.paint();
      await sub.seal();
      control.signal.throwIfAborted();
      this.collections.delete(progress.jobId);
      progress.phase = 'sealed';
      this.paint();
      this.poller.start();
    };
    const run = async (): Promise<void> => {
      try {
        await step();
      } catch (err) {
        if (control.signal.aborted) return;
        if (err instanceof DaemonError && err.needsWake) {
          this.focus = progress;
          this.handleError(err, run);
          return;
        }
        if (progress.jobId) this.collections.delete(progress.jobId);
        progress.phase = 'stopped';
        this.paint();
        this.handleError(err);
      }
    };
    await run();
  }
}
