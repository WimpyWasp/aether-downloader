// Loopback client for aetherd. Fixed transport: GM_xmlhttpRequest to
// http://127.0.0.1:<port>/v1 with the site token in X-Aether-Token, a JS
// deadline on every call, and a small state machine the UI renders.
import { packWorks } from './packing.ts';
import { gmRequest, GmRequestError, type GmRequest, type GmResponse } from '../gm.ts';
import {
  DAEMON_API_VERSION,
  type ActionRequest,
  type ActionResponse,
  type CapabilitiesResponse,
  type ChunkRequest,
  type ChunkResponse,
  type ErrorBody,
  type JobRequest,
  type JobShowResponse,
  type JobsListResponse,
  type JobUpsertResponse,
  type PingResponse,
  type PlanRequest,
  type PlanResponse,
  type TemplatesResponse,
  type WorksLookupResponse,
} from './types.ts';

export type DaemonState =
  | 'unpaired' // no token saved
  | 'sleeping' // connection refused / timeout / draining: needs aether://wake
  | 'waking' // wake fired from a gesture, polling /v1/ping
  | 'starting' // daemon up, cold start not finished (ready:false or 503 starting)
  | 'ready'
  | 'auth_error' // 401: re-pair
  | 'version_mismatch' // API major differs: update script or daemon
  | 'unreachable'; // wake budget spent: not installed or failed to start

export const STATE_LABEL: Record<DaemonState, string> = {
  unpaired: 'Not paired',
  sleeping: 'Asleep',
  waking: 'Waking…',
  starting: 'Starting…',
  ready: 'Ready',
  auth_error: 'Token rejected — re-pair',
  version_mismatch: 'Version mismatch — update',
  unreachable: 'Not installed or failed to start',
};

export type DaemonErrorKind = 'unpaired' | 'asleep' | 'draining' | 'starting' | 'auth' | 'version' | 'http';

export class DaemonError extends Error {
  constructor(
    readonly kind: DaemonErrorKind,
    message: string,
    readonly status = 0,
    readonly body: ErrorBody | null = null,
  ) {
    super(message);
    this.name = 'DaemonError';
  }

  get code(): string {
    return this.body?.error ?? '';
  }

  /** The daemon went away: offer "Wake & Retry" (never wake from a timer). */
  get needsWake(): boolean {
    return this.kind === 'asleep' || this.kind === 'draining';
  }
}

export interface DaemonConfig {
  port: number;
  token: string;
}

export type Transport = (req: GmRequest) => Promise<GmResponse>;

export interface PingOptions {
  timeoutMs?: number;
  /**
   * Status refresh: the daemon answers but does not reset its idle timer
   * (`?passive=1`). Active pings are for an explicit Wake and before work.
   */
  passive?: boolean;
}

/** Observable pairing facts. The token itself is never part of it. */
export interface PairingSnapshot {
  paired: boolean;
  /** Opaque id of the current port + token (cache keys); '' when unpaired. */
  id: string;
  identityVerified: boolean;
  version: string | null;
  incarnation: string | null;
}

/**
 * peek() outcome. `not_ready`: nothing was sent. `transient`: network error
 * or 5xx (a passive ping already refreshed the state). `unsupported`: 404,
 * the daemon has no lookup route. `auth`: 401. `invalid`: 422.
 */
export type PeekResult =
  | { ok: true; works: WorksLookupResponse['works'] }
  | { ok: false; kind: 'not_ready' | 'stale' | 'transient' | 'unsupported' | 'auth' | 'invalid' };

/** FNV-1a: a stable, non-reversible-at-a-glance id for the pairing key. */
function hashKey(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export const PING_TIMEOUT_MS = 1500;
export const API_TIMEOUT_MS = 10_000;

/** Daemon response header: ms until it may idle-exit, or "off". */
export const IDLE_HEADER = 'x-aether-idle-remaining';
/** Older daemons (no header): the default idle timeout after active use. */
export const LEGACY_IDLE_MS = 15 * 60_000;
/** A "ready" this close to the idle deadline is treated as asleep. */
export const IDLE_MARGIN_MS = 60_000;

/** GET /v1/jobs and the lookup never reset the daemon's idle timer. */
function isPassivePath(method: string, path: string): boolean {
  return method === 'GET' && (path === '/v1/jobs' || path.startsWith('/v1/jobs?'));
}

export class DaemonClient {
  private stateValue: DaemonState;
  private readonly listeners = new Set<(s: DaemonState) => void>();
  private readonly pairingListeners = new Set<() => void>();
  private readonly pingListeners = new Set<(s: DaemonState) => void>();
  incarnation: string | null = null;
  version: string | null = null;
  /**
   * The current token was proven (by /v1/ping) to be a site token for THIS
   * script's site. Until then no API success may promote the state to ready.
   */
  private verified = false;
  /** Probe sequence numbers: every ping takes the next one. */
  private probeSeq = 0;
  /**
   * Sequence of the newest applied ping result (a pairing change moves it
   * past every probe already sent). A result older than this is not applied.
   */
  private lastAppliedSeq = 0;
  private activeProbes = 0;
  /** Bumped on pairing change; active probes are counted per pairing. */
  private probeEpoch = 0;
  /**
   * Epoch ms after which the daemon may have idle-exited (Infinity: idle
   * shutdown is off; null: unknown). From the daemon's idle header, or for
   * an older daemon without it, LEGACY_IDLE_MS after the last idle-resetting
   * success (or a job poll that saw active jobs, which keep it awake).
   */
  private idleDeadlineValue: number | null = null;
  /** The current daemon sends the idle header. */
  private idleHeaderSeen = false;

  constructor(
    readonly site: string,
    private readonly config: () => DaemonConfig,
    private readonly transport: Transport = gmRequest,
    private readonly now: () => number = () => Date.now(),
  ) {
    // A paired script assumes "asleep" until the page-load ping proves
    // otherwise, so a click before the ping answers still wakes in-gesture.
    this.stateValue = config().token ? 'sleeping' : 'unpaired';
    this.lastPairing = this.pairingKey();
  }

  private lastPairing: string;

  private pairingKey(): string {
    const { port, token } = this.config();
    return `${port}\n${token}`;
  }

  get state(): DaemonState {
    return this.stateValue;
  }

  get paired(): boolean {
    return this.config().token !== '';
  }

  get identityVerified(): boolean {
    return this.verified;
  }

  get pairing(): PairingSnapshot {
    const paired = this.paired;
    return {
      paired,
      id: paired ? hashKey(this.pairingKey()) : '',
      identityVerified: this.verified,
      version: this.version,
      incarnation: this.incarnation,
    };
  }

  /** Token/port, verification, version or incarnation changed (state may not). */
  onPairing(cb: () => void): () => void {
    this.pairingListeners.add(cb);
    return () => this.pairingListeners.delete(cb);
  }

  /** Every accepted ping result, even when the state did not change. */
  onPing(cb: (s: DaemonState) => void): () => void {
    this.pingListeners.add(cb);
    return () => this.pingListeners.delete(cb);
  }

  private emitPairing(): void {
    for (const cb of [...this.pairingListeners]) cb();
  }

  setState(s: DaemonState): void {
    if (s === this.stateValue) return;
    this.stateValue = s;
    for (const cb of [...this.listeners]) cb(s);
  }

  onState(cb: (s: DaemonState) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  get idleDeadline(): number | null {
    return this.idleDeadlineValue;
  }

  /**
   * Record the daemon's remaining idle time (ms, or 'off'). Exposed for the
   * response paths below and for tests.
   */
  noteIdleRemaining(v: number | 'off'): void {
    this.idleHeaderSeen = true;
    this.idleDeadlineValue = v === 'off' ? Infinity : this.now() + Math.max(0, v);
  }

  /** Read the idle header; older daemons fall back to activity timing. */
  private noteIdle(res: GmResponse, active: boolean): void {
    const h = res.headers[IDLE_HEADER];
    if (h === 'off') return this.noteIdleRemaining('off');
    if (h !== undefined && /^\d+$/.test(h)) return this.noteIdleRemaining(Number(h));
    if (this.idleHeaderSeen) return;
    if (active && res.status >= 200 && res.status < 300) this.idleDeadlineValue = this.now() + LEGACY_IDLE_MS;
  }

  /**
   * The state says ready, but the daemon may have idle-exited since: a click
   * should wake it in the gesture first (a false positive costs one launch
   * of the wake handler, which exits at once when the daemon is up).
   */
  idleStale(): boolean {
    if (this.stateValue !== 'ready') return false;
    const d = this.idleDeadlineValue;
    if (d === null) return true;
    return this.now() >= d - IDLE_MARGIN_MS;
  }

  /** Call after the token changes (no-op when token and port are unchanged). */
  pairingChanged(): void {
    const key = this.pairingKey();
    if (key === this.lastPairing) return;
    this.lastPairing = key;
    this.idleDeadlineValue = null;
    this.idleHeaderSeen = false;
    this.verified = false;
    this.version = null;
    this.incarnation = null;
    this.lastAppliedSeq = ++this.probeSeq; // a probe of the old pairing must not land
    this.probeEpoch++;
    this.activeProbes = 0;
    if (!this.paired) this.setState('unpaired');
    else if (this.stateValue === 'unpaired' || this.stateValue === 'auth_error' || this.stateValue === 'ready') this.setState('sleeping');
    this.emitPairing();
  }

  private url(path: string): string {
    return `http://127.0.0.1:${this.config().port}${path}`;
  }

  /**
   * Authenticated readiness probe. Network error and timeout both mean
   * "asleep"; 401 means re-pair; 503 means starting (or draining → asleep).
   * Unpaired scripts never send it.
   */
  async ping(opts: PingOptions = {}): Promise<DaemonState> {
    const { token } = this.config();
    if (!token) {
      this.setState('unpaired');
      return 'unpaired';
    }
    const pairing = this.pairingKey();
    const seq = ++this.probeSeq;
    // A result is applied unless a newer probe already applied its own (the
    // caller then gets that fresher applied state). A passive refresh never supersedes an active probe still in flight:
    // the active caller (call(), waitUntilReady) needs its own result applied.
    // A newer applied probe wins (its caller gets the fresher applied state).
    const superseded = (): boolean => seq < this.lastAppliedSeq;
    const yieldToActive = (): boolean => !!opts.passive && this.activeProbes > 0;
    const epoch = this.probeEpoch;
    const done = (): void => {
      if (!opts.passive && epoch === this.probeEpoch) this.activeProbes--;
    };
    if (!opts.passive) this.activeProbes++;
    let res: GmResponse;
    try {
      res = await this.transport({
        method: 'GET',
        url: this.url(opts.passive ? '/v1/ping?passive=1' : '/v1/ping'),
        headers: { 'X-Aether-Token': token, Accept: 'application/json' },
        timeoutMs: opts.timeoutMs ?? PING_TIMEOUT_MS,
      });
    } catch (err) {
      done();
      if (pairing !== this.pairingKey() || (err instanceof GmRequestError && err.kind === 'abort')) return this.stateValue;
      if (superseded()) return this.stateValue;
      if (yieldToActive()) return 'sleeping';
      // A status refresh must not undo a wake in progress (waitUntilReady
      // keeps polling and owns the "waking" label).
      if (opts.passive && this.stateValue === 'waking') return 'sleeping';
      this.lastAppliedSeq = seq;
      this.setState('sleeping');
      this.firePing('sleeping');
      return 'sleeping';
    }
    done();
    if (pairing !== this.pairingKey()) return this.stateValue;
    const { state: next, identity } = this.classifyPing(res);
    if (identity) {
      if (identity.incarnation !== this.incarnation) this.idleHeaderSeen = false; // another daemon process
      this.noteIdle(res, !opts.passive);
    }
    if (superseded()) return this.stateValue;
    if (yieldToActive()) return next;
    if (opts.passive && this.stateValue === 'waking' && next === 'sleeping') return next;
    this.lastAppliedSeq = seq;
    if (identity) this.setVerified(true, identity.version, identity.incarnation);
    else this.setVerified(false);
    this.setState(next);
    this.firePing(next);
    return next;
  }

  private firePing(s: DaemonState): void {
    for (const cb of [...this.pingListeners]) cb(s);
  }

  private setVerified(v: boolean, version: string | null = this.version, incarnation: string | null = this.incarnation): void {
    if (v === this.verified && version === this.version && incarnation === this.incarnation) return;
    this.verified = v;
    this.version = version;
    this.incarnation = incarnation;
    this.emitPairing();
  }

  /** Pure: maps a ping response to a state and, when verified, its identity. */
  private classifyPing(res: GmResponse): { state: DaemonState; identity: { version: string | null; incarnation: string | null } | null } {
    const no = (state: DaemonState) => ({ state, identity: null });
    if (res.status === 401) return no('auth_error');
    if (res.status === 503) return no(res.headers['x-aether-state'] === 'draining' ? 'sleeping' : 'starting');
    if (res.status !== 200) return no('unreachable');
    let body: PingResponse;
    try {
      body = JSON.parse(res.text) as PingResponse;
    } catch {
      return no('unreachable');
    }
    if (body.api !== DAEMON_API_VERSION) return no('version_mismatch');
    // The token must be a site token for this script's site: an admin token
    // (no site) or another site's token is rejected before anything is sent.
    if (typeof body.site !== 'string' || body.site === '' || body.site !== this.site) return no('auth_error');
    return { state: body.ready ? 'ready' : 'starting', identity: { version: body.version ?? null, incarnation: body.incarnation ?? null } };
  }

  /** One authenticated JSON call. Maps transport failures onto the state machine. */
  async call<T>(method: GmRequest['method'], path: string, body?: unknown, timeoutMs = API_TIMEOUT_MS): Promise<T> {
    const { token } = this.config();
    if (!token) {
      this.setState('unpaired');
      throw new DaemonError('unpaired', 'daemon not paired');
    }
    if (this.stateValue === 'auth_error') throw new DaemonError('auth', 'token rejected', 401);
    const pairing = this.pairingKey();
    // A cross-tab token or port change can occur while a collector is active.
    // Verify the new pairing before sending any more work or actions.
    if (!this.verified) {
      const state = await this.ping();
      if (pairing !== this.pairingKey() || state === 'auth_error') throw new DaemonError('auth', 'token rejected');
      if (state === 'version_mismatch') throw new DaemonError('version', 'API version mismatch');
      if (state === 'starting') throw new DaemonError('starting', 'daemon starting');
      if (state !== 'ready' || !this.verified) throw new DaemonError('asleep', 'daemon asleep');
    }
    const headers: Record<string, string> = { 'X-Aether-Token': token, Accept: 'application/json' };
    let data: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      data = JSON.stringify(body);
    }
    let res: GmResponse;
    try {
      res = await this.transport({
        method,
        url: this.url(path),
        headers,
        ...(data !== undefined ? { body: data } : {}),
        timeoutMs,
      });
    } catch (err) {
      if (pairing !== this.pairingKey()) throw new DaemonError('auth', 'pairing changed');
      if (err instanceof GmRequestError && err.kind === 'abort') throw err;
      this.setState('sleeping');
      throw new DaemonError('asleep', 'daemon asleep');
    }
    if (pairing !== this.pairingKey()) throw new DaemonError('auth', 'pairing changed');
    if (res.status !== 401) this.noteIdle(res, !isPassivePath(method, path));
    if (res.status === 401) {
      this.setVerified(false);
      this.setState('auth_error');
      throw new DaemonError('auth', 'token rejected', 401);
    }
    if (res.status === 503) {
      if (res.headers['x-aether-state'] === 'draining') {
        this.setState('sleeping');
        throw new DaemonError('draining', 'daemon shutting down', 503);
      }
      this.setState('starting');
      throw new DaemonError('starting', 'daemon starting', 503);
    }
    let parsed: unknown = null;
    if (res.text) {
      try {
        parsed = JSON.parse(res.text);
      } catch {
        parsed = null;
      }
    }
    if (res.status < 200 || res.status >= 300) {
      const eb = parsed && typeof parsed === 'object' ? (parsed as ErrorBody) : null;
      throw new DaemonError('http', `${method} ${path}: ${res.status} ${eb?.error ?? ''}`.trim(), res.status, eb);
    }
    if (this.stateValue !== 'ready' && this.verified) this.setState('ready');
    return parsed as T;
  }

  /**
   * Passive archive lookup. Sends only when ready with a verified identity;
   * never wakes, never toasts and never sets the state itself. On a network
   * error, 401 or 5xx it sends exactly one passive ping and lets that ping
   * set the state (e.g. "sleeping" after an idle exit).
   */
  async peek(ids: string[]): Promise<PeekResult> {
    const { token } = this.config();
    if (!token || this.stateValue !== 'ready' || !this.verified) return { ok: false, kind: 'not_ready' };
    const pairing = this.pairingKey();
    let res: GmResponse;
    try {
      res = await this.transport({
        method: 'POST',
        url: this.url('/v1/works/lookup'),
        headers: { 'X-Aether-Token': token, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
        timeoutMs: API_TIMEOUT_MS,
      });
    } catch {
      if (pairing !== this.pairingKey()) return { ok: false, kind: 'stale' };
      await this.ping({ passive: true });
      return { ok: false, kind: 'transient' };
    }
    if (pairing !== this.pairingKey()) return { ok: false, kind: 'stale' };
    if (res.status === 401) {
      await this.ping({ passive: true });
      return { ok: false, kind: 'auth' };
    }
    this.noteIdle(res, false);
    if (res.status === 404) return { ok: false, kind: 'unsupported' };
    if (res.status === 422) return { ok: false, kind: 'invalid' };
    if (res.status >= 500) {
      await this.ping({ passive: true });
      return { ok: false, kind: 'transient' };
    }
    if (res.status !== 200) return { ok: false, kind: 'transient' };
    try {
      const body = JSON.parse(res.text) as WorksLookupResponse;
      if (!body || typeof body.works !== 'object' || body.works === null) return { ok: false, kind: 'transient' };
      return { ok: true, works: body.works };
    } catch {
      return { ok: false, kind: 'transient' };
    }
  }

  // ─── Endpoints ──────────────────────────────────────────────────

  capabilities(): Promise<CapabilitiesResponse> {
    return this.call('GET', '/v1/capabilities');
  }

  async plan({ works, options }: PlanRequest): Promise<PlanResponse> {
    return this.call('POST', '/v1/plan', { works: packWorks(works, { options }), options });
  }

  createJob(id: string, req: JobRequest): Promise<JobUpsertResponse> {
    return this.call('PUT', `/v1/jobs/${encodeURIComponent(id)}`, req);
  }

  putChunk(id: string, seq: number, req: ChunkRequest): Promise<ChunkResponse> {
    return this.call('PUT', `/v1/jobs/${encodeURIComponent(id)}/chunks/${seq}`, req);
  }

  action(id: string, req: ActionRequest): Promise<ActionResponse> {
    return this.call('POST', `/v1/jobs/${encodeURIComponent(id)}/actions`, req);
  }

  async listJobs(since: number): Promise<JobsListResponse> {
    const r = await this.call<JobsListResponse>('GET', `/v1/jobs?since=${since}`, undefined, 5000);
    // An older daemon (no idle header) stays awake while jobs are active.
    if (!this.idleHeaderSeen && r?.jobs?.some((j) => !j.canceled && (j.status === 'collecting' || j.status === 'running'))) {
      this.idleDeadlineValue = this.now() + LEGACY_IDLE_MS;
    }
    return r;
  }

  getJob(id: string, summary = false): Promise<JobShowResponse> {
    return this.call('GET', `/v1/jobs/${encodeURIComponent(id)}${summary ? '?summary=1' : ''}`);
  }

  getTemplates(): Promise<TemplatesResponse> {
    return this.call('GET', '/v1/settings/templates');
  }

  putTemplate(folder: string): Promise<TemplatesResponse> {
    return this.call('PUT', '/v1/settings/templates', { folder });
  }

  resetTemplate(): Promise<TemplatesResponse> {
    return this.call('PUT', '/v1/settings/templates', { folder: '', reset: true });
  }
}
