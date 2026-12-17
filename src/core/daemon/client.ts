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

export const PING_TIMEOUT_MS = 1500;
export const API_TIMEOUT_MS = 10_000;

export class DaemonClient {
  private stateValue: DaemonState;
  private readonly listeners = new Set<(s: DaemonState) => void>();
  incarnation: string | null = null;
  version: string | null = null;
  /**
   * The current token was proven (by /v1/ping) to be a site token for THIS
   * script's site. Until then no API success may promote the state to ready.
   */
  private identityVerified = false;

  constructor(
    readonly site: string,
    private readonly config: () => DaemonConfig,
    private readonly transport: Transport = gmRequest,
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

  setState(s: DaemonState): void {
    if (s === this.stateValue) return;
    this.stateValue = s;
    for (const cb of [...this.listeners]) cb(s);
  }

  onState(cb: (s: DaemonState) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** Call after the token changes (no-op when token and port are unchanged). */
  pairingChanged(): void {
    const key = this.pairingKey();
    if (key === this.lastPairing) return;
    this.lastPairing = key;
    this.identityVerified = false;
    if (!this.paired) this.setState('unpaired');
    else if (this.stateValue === 'unpaired' || this.stateValue === 'auth_error' || this.stateValue === 'ready') this.setState('sleeping');
  }

  private url(path: string): string {
    return `http://127.0.0.1:${this.config().port}${path}`;
  }

  /**
   * Authenticated readiness probe. Network error and timeout both mean
   * "asleep"; 401 means re-pair; 503 means starting (or draining → asleep).
   * Unpaired scripts never send it.
   */
  async ping(timeoutMs = PING_TIMEOUT_MS): Promise<DaemonState> {
    const { token } = this.config();
    if (!token) {
      this.setState('unpaired');
      return 'unpaired';
    }
    const pairing = this.pairingKey();
    let res: GmResponse;
    try {
      res = await this.transport({
        method: 'GET',
        url: this.url('/v1/ping'),
        headers: { 'X-Aether-Token': token, Accept: 'application/json' },
        timeoutMs,
      });
    } catch (err) {
      if (pairing !== this.pairingKey() || (err instanceof GmRequestError && err.kind === 'abort')) return this.stateValue;
      this.setState('sleeping');
      return 'sleeping';
    }
    if (pairing !== this.pairingKey()) return this.stateValue;
    const next = this.classifyPing(res);
    this.setState(next);
    return next;
  }

  private classifyPing(res: GmResponse): DaemonState {
    this.identityVerified = false;
    if (res.status === 401) return 'auth_error';
    if (res.status === 503) return res.headers['x-aether-state'] === 'draining' ? 'sleeping' : 'starting';
    if (res.status !== 200) return 'unreachable';
    let body: PingResponse;
    try {
      body = JSON.parse(res.text) as PingResponse;
    } catch {
      return 'unreachable';
    }
    if (body.api !== DAEMON_API_VERSION) return 'version_mismatch';
    // The token must be a site token for this script's site: an admin token
    // (no site) or another site's token is rejected before anything is sent.
    if (typeof body.site !== 'string' || body.site === '' || body.site !== this.site) {
      return 'auth_error';
    }
    this.identityVerified = true;
    this.incarnation = body.incarnation;
    this.version = body.version ?? null;
    return body.ready ? 'ready' : 'starting';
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
    if (!this.identityVerified) {
      const state = await this.ping();
      if (pairing !== this.pairingKey() || state === 'auth_error') throw new DaemonError('auth', 'token rejected');
      if (state === 'version_mismatch') throw new DaemonError('version', 'API version mismatch');
      if (state === 'starting') throw new DaemonError('starting', 'daemon starting');
      if (state !== 'ready' || !this.identityVerified) throw new DaemonError('asleep', 'daemon asleep');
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
    if (res.status === 401) {
      this.identityVerified = false;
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
    if (this.stateValue !== 'ready' && this.identityVerified) this.setState('ready');
    return parsed as T;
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

  listJobs(since: number): Promise<JobsListResponse> {
    return this.call('GET', `/v1/jobs?since=${since}`, undefined, 5000);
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
