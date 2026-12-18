// Aggregated 1 s visible short-poll: GET /v1/jobs?since=<rev>. One request in
// flight at a time; pauses while the tab is hidden or when no job is active;
// refreshes immediately when the tab becomes visible; restarts from since=0
// whenever the daemon incarnation changes (revisions are per-process).
import type { DaemonClient } from './client.ts';
import { DaemonError } from './client.ts';
import type { Job } from './types.ts';

export const POLL_INTERVAL_MS = 1000;

export function isActiveJob(j: Job): boolean {
  return !j.canceled && (j.status === 'collecting' || j.status === 'running');
}

export interface PollerOptions {
  intervalMs?: number;
  /** `replay`: part of a since=0 round (page load or daemon restart). */
  onJobs: (jobs: Job[], meta: { replay: boolean }) => void;
  /** The daemon went away mid-poll: surface Wake & Retry, never wake from here. */
  onAsleep?: (err: DaemonError) => void;
  /** Extra "keep polling" condition (e.g. a local collection is running). */
  keepAlive?: () => boolean;
}

export class JobPoller {
  private since = 0;
  private incarnation: string | null = null;
  /** The since=0 round continues over `more` pages. */
  private replayMore = false;
  private readonly jobs = new Map<string, Job>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  /** A refresh was requested while a round was in flight: run one more. */
  private queued = false;
  private running = false;
  private readonly interval: number;

  constructor(
    private readonly client: DaemonClient,
    private readonly opts: PollerOptions,
  ) {
    this.interval = opts.intervalMs ?? POLL_INTERVAL_MS;
  }

  private readonly onVisibility = (): void => {
    if (!this.running) return;
    if (document.hidden) this.clearTimer();
    else void this.tick();
  };

  /**
   * Start (or nudge) polling: call after creating a job or any action. A nudge
   * during an in-flight round queues exactly one follow-up round, so a stale
   * response (e.g. "nothing active") can never stop polling for a new job.
   */
  start(): void {
    if (!this.running) {
      this.running = true;
      document.addEventListener('visibilitychange', this.onVisibility);
    }
    if (this.inFlight) {
      this.queued = true;
      return;
    }
    this.clearTimer();
    if (!document.hidden) void this.tick();
  }

  /** Alias of start(): request a fresh round now (queued if one is in flight). */
  refresh(): void {
    this.start();
  }

  nudge(): void {
    this.start();
  }

  stop(): void {
    this.running = false;
    this.queued = false;
    this.clearTimer();
    document.removeEventListener('visibilitychange', this.onVisibility);
  }

  get active(): boolean {
    return this.running;
  }

  get currentSince(): number {
    return this.since;
  }

  snapshot(): Job[] {
    return [...this.jobs.values()];
  }

  job(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delay = this.interval): void {
    this.clearTimer();
    if (!this.running || document.hidden) return;
    this.timer = setTimeout(() => void this.tick(), delay);
  }

  /** One poll round. Exposed for tests; normally driven by start(). */
  async tick(): Promise<void> {
    if (!this.running) return;
    if (this.inFlight) {
      this.queued = true;
      return;
    }
    this.inFlight = true;
    let again = false;
    try {
      const replay = this.since === 0 || this.replayMore;
      const res = await this.client.listJobs(this.since);
      if (this.incarnation !== null && res.incarnation !== this.incarnation) {
        // Daemon restarted: its revision counter restarted too.
        this.incarnation = res.incarnation;
        this.since = 0;
        this.replayMore = false;
        again = true;
      } else {
        this.incarnation = res.incarnation;
        for (const j of res.jobs) this.jobs.set(j.id, j);
        this.since = Math.max(this.since, res.rev);
        if (res.more) again = true;
        this.replayMore = replay && !!res.more;
        if (res.jobs.length) this.opts.onJobs(res.jobs, { replay });
      }
    } catch (err) {
      this.inFlight = false;
      if (err instanceof DaemonError && (err.needsWake || err.kind === 'auth')) {
        this.stop();
        if (err.needsWake) this.opts.onAsleep?.(err);
        return;
      }
      this.schedule(this.interval * 3);
      return;
    }
    this.inFlight = false;
    const queued = this.queued;
    this.queued = false;
    const anyActive = [...this.jobs.values()].some(isActiveJob) || (this.opts.keepAlive?.() ?? false);
    if (again || queued) this.schedule(0);
    else if (anyActive) this.schedule();
    else this.stop();
  }
}
