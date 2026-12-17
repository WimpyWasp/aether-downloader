// One UUID per submission. Persist only after the daemon grants ownership,
// then advance the local sequence only on acknowledged chunks.
import { getValue, setValue } from '../gm.ts';
import { fnv1a, uuid } from '../util.ts';
import { type DaemonClient, DaemonError } from './client.ts';
import { packWorks } from './packing.ts';
import {
  MAX_WORKS_PER_CHUNK,
  type ActionName,
  type ActionResponse,
  type ChunkRequest,
  type ChunkResponse,
  type JobKind,
  type JobOptions,
  type WorkFacts,
} from './types.ts';

export { MAX_BATCH_BYTES } from './packing.ts';
export const ACTIVE_JOB_KEY = 'activeJob';

/** Local record of the collection this tab (or a crashed one) is feeding. */
export interface PersistedJob {
  id: string;
  site: string;
  kind: JobKind;
  source: unknown;
  options?: JobOptions;
  /** Next chunk seq to send. */
  nextSeq: number;
  /** Collector resume point, committed with the last acknowledged chunk. */
  cursor: unknown;
  sealed: boolean;
  createdAt: number;
}

export interface JobStore {
  load(): PersistedJob | null;
  save(job: PersistedJob): void;
  clear(): void;
}

/** GM-backed store: one active collection per site script. */
export function gmJobStore(key = ACTIVE_JOB_KEY): JobStore {
  return {
    load: () => getValue<PersistedJob | null>(key, null),
    save: (job) => setValue(key, job),
    clear: () => setValue(key, null),
  };
}

export function clearMatchingJob(store: JobStore, id: string): void {
  if (store.load()?.id === id) store.clear();
}

export class CollectingJobExistsError extends Error {
  constructor(readonly jobId: string) {
    super(`another collection is still open (${jobId})`);
    this.name = 'CollectingJobExistsError';
  }
}

export interface BeginOptions {
  kind: JobKind;
  source?: unknown;
  options?: JobOptions;
  /** Persist locally (collections). Single-work jobs need no resume record. */
  persist?: boolean;
}

export class JobSubmitter {
  private pending: WorkFacts[] = [];
  private cursor: unknown = undefined;
  private inflight: { seq: number; body: ChunkRequest } | null = null;
  private job: PersistedJob | null = null;
  private created = false;
  private persist = false;
  private recovered = false;

  constructor(
    private readonly client: DaemonClient,
    private readonly store: JobStore | null = null,
    private readonly newId: () => string = uuid,
    private readonly checkpoint?: () => Promise<void>,
  ) {}

  get id(): string | null {
    return this.job?.id ?? null;
  }

  get nextSeq(): number {
    return this.job?.nextSeq ?? 0;
  }

  /** Allocate once, including when the first create response is lost. */
  async begin(opts: BeginOptions): Promise<string> {
    if (this.job) {
      await this.ensureCreated();
      return this.job.id;
    }
    const job: PersistedJob = {
      id: this.newId(),
      site: this.client.site,
      kind: opts.kind,
      source: structuredClone(opts.source ?? null),
      options: { ...opts.options },
      nextSeq: 0,
      cursor: null,
      sealed: false,
      createdAt: Date.now(),
    };
    this.job = job;
    this.persist = !!opts.persist;
    await this.ensureCreated();
    return job.id;
  }

  /** Re-attach to a persisted (crashed/reloaded) collection. */
  resume(job: PersistedJob): void {
    this.job = { ...job };
    this.recovered = true;
    this.created = true;
  }

  /** Idempotent: replays the same PUT (same id and body) until it succeeds. */
  async ensureCreated(): Promise<void> {
    if (this.created) return;
    const job = this.require();
    const options = job.options ?? {};
    try {
      const result = await this.client.createJob(job.id, {
        site: job.site,
        kind: job.kind,
        ...(job.source !== null ? { source: job.source } : {}),
        options,
      });
      // A long-delayed replay can refer to a job already closed by another tab.
      if (result.job.sealed || result.job.canceled) throw new Error('This job is already closed.');
      this.created = true;
      if (this.persist) this.store?.save(job);
    } catch (err) {
      if (err instanceof DaemonError && err.status === 409 && err.code === 'collecting_job_exists') {
        this.job = null;
        throw new CollectingJobExistsError(String(err.body?.['jobId'] ?? ''));
      }
      throw err;
    }
  }

  private require(): PersistedJob {
    if (!this.job) throw new Error('no job');
    return this.job;
  }

  /** Works queued locally but not yet acknowledged by the daemon. */
  get buffered(): number {
    return this.pending.length;
  }

  /**
   * Queue works (with the collector cursor reached after them) and send every
   * full chunk. If a send fails the works stay buffered: call drain() to retry
   * the same seq with the same bytes — never add() the same works again.
   */
  async add(works: readonly WorkFacts[], cursor?: unknown): Promise<ChunkResponse[]> {
    this.pending.push(...works);
    if (cursor !== undefined) this.cursor = cursor;
    return this.drain();
  }

  /** A full batch can hit either limit. Retry the exact in-flight body first. */
  async drain(): Promise<ChunkResponse[]> {
    const receipts: ChunkResponse[] = [];
    while (this.pending.length) {
      const body = this.inflight?.body ?? this.batch();
      if (!this.inflight && body.works.length < MAX_WORKS_PER_CHUNK && body.works.length === this.pending.length) break;
      receipts.push(await this.sendChunk(body));
    }
    return receipts;
  }

  private batch(): ChunkRequest {
    const envelope = this.cursor === undefined ? {} : { cursor: this.cursor };
    return { works: packWorks(this.pending, envelope), ...envelope };
  }

  async flush(): Promise<ChunkResponse | null> {
    const receipts = await this.drain();
    return this.pending.length ? this.sendChunk(this.batch()) : receipts.at(-1) ?? null;
  }

  private async sendChunk(batch: ChunkRequest): Promise<ChunkResponse> {
    const job = this.require();
    this.inflight ??= { seq: job.nextSeq, body: structuredClone(batch) };
    const { seq, body } = this.inflight;
    await this.checkpoint?.();
    const receipt = await this.client.putChunk(job.id, seq, body);
    this.inflight = null;
    this.pending.splice(0, body.works.length);
    job.nextSeq = seq + 1;
    if (body.cursor !== undefined) job.cursor = body.cursor;
    if (this.store?.load()?.id === job.id) this.store.save(job);
    return receipt;
  }

  /**
   * Cancel an empty local job. For recovery, even an empty seal must check
   * for unexpected receipts from another tab.
   */
  async seal(): Promise<ActionResponse> {
    await this.flush();
    await this.checkpoint?.();
    const job = this.require();
    if (!this.recovered && job.nextSeq === 0) {
      return this.act('cancel');
    }
    const finalSeq = job.nextSeq - 1;
    const res = await this.client.action(job.id, { opId: `seal-${finalSeq}-${job.id.slice(0, 8)}`, action: 'seal', finalSeq });
    job.sealed = true;
    this.finish();
    return res;
  }

  private finish(): void {
    const job = this.require();
    if (this.store) clearMatchingJob(this.store, job.id);
  }

  /** pause / resume / cancel / retry_missing with a fresh op id. */
  async act(action: Exclude<ActionName, 'seal' | 'repair'>): Promise<ActionResponse> {
    const job = this.require();
    const result = await this.client.action(job.id, { opId: uuid(), action });
    if (action === 'cancel') this.finish();
    return result;
  }
}

/** Stateless job action helper for HUD buttons (job may come from the poller). */
export function jobAction(
  client: DaemonClient,
  jobId: string,
  action: Exclude<ActionName, 'seal' | 'repair'>,
): Promise<ActionResponse> {
  return client.action(jobId, { opId: uuid(), action });
}

/** Repair a needs_browser output. The op id is stable for (output, url). */
export function repairOutput(client: DaemonClient, jobId: string, outputId: number, url: string): Promise<ActionResponse> {
  return client.action(jobId, { opId: `repair-${outputId}-${fnv1a(url)}`, action: 'repair', outputId, url });
}
