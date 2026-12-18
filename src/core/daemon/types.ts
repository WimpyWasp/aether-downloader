// Wire types for the aetherd /v1 API. Mirrors daemon/models/models.go and the
// handler response envelopes in daemon/handlers/*. Keep in lock-step.

export const DAEMON_API_VERSION = 1;
/** Oldest daemon with passive ping and POST /v1/works/lookup. */
export const MIN_DAEMON = '1.1.0';
export const MAX_WORKS_PER_CHUNK = 25;

export type OutputRole = 'media' | 'meta' | 'frames';
export type OutputState =
  | 'queued'
  | 'running'
  | 'retry_wait'
  | 'prepared'
  | 'saved'
  | 'skipped'
  | 'needs_browser'
  | 'failed'
  | 'unknown'
  | 'canceled';
export type JobKind = 'single' | 'collection';
export type SkipScope = 'folder' | 'work';
export type JobStatus = 'collecting' | 'running' | 'paused' | 'canceled' | 'done';
export type ActionName = 'seal' | 'pause' | 'resume' | 'cancel' | 'retry_missing' | 'repair';

export interface JobOptions {
  template?: string;
  skipScope?: SkipScope;
}

/** PUT /v1/jobs/{clientUUID} body. */
export interface JobRequest {
  site: string;
  kind: JobKind;
  source?: unknown;
  options: JobOptions;
}

export interface Counts {
  accepted: number;
  queued: number;
  running: number;
  saved: number;
  skipped: number;
  needsBrowser: number;
  failed: number;
  unknown: number;
  canceled: number;
}

export interface RepairNeed {
  outputId: number;
  workId: string;
  page: number;
}

export interface Job {
  id: string;
  site: string;
  kind: JobKind;
  source?: unknown;
  template: string;
  skipScope: SkipScope;
  sealed: boolean;
  nextSeq: number;
  finalSeq?: number;
  sealReason?: string;
  paused: boolean;
  canceled: boolean;
  status: JobStatus;
  discovered: number;
  counts: Counts;
  needsBrowser?: RepairNeed[];
  createdAt: number;
  updatedAt: number;
  rev: number;
}

export interface OutputFacts {
  page: number;
  url: string;
  /** Zerochan only: URL built by the thumbnail transform, not read from the page. */
  inferred?: boolean;
}

export interface ZerochanMeta {
  character?: string;
  tag?: string;
  tags?: string[];
  width?: number;
  height?: number;
}

export interface UgoiraFrame {
  file: string;
  delay: number;
}

export interface UgoiraFrames {
  mime_type: string;
  frames: UgoiraFrame[];
}

export interface PixivMeta {
  userId: string;
  userName: string;
  type: 'illustration' | 'manga' | 'ugoira';
  aiGenerated?: boolean;
  tags?: string[];
  tagsTranslated?: string[];
  description?: string;
  width?: number;
  height?: number;
  pageCount?: number;
  bookmarks?: number;
  likes?: number;
  views?: number;
  createDate?: string;
  uploadDate?: string;
  ugoira?: UgoiraFrames;
}

/** One resolved work. The client sends facts, never paths. */
export interface WorkFacts {
  workId: string;
  title?: string;
  outputs: OutputFacts[];
  zerochan?: ZerochanMeta;
  pixiv?: PixivMeta;
}

export interface ChunkRequest {
  works: WorkFacts[];
  cursor?: unknown;
}

export interface ChunkResponse {
  jobId: string;
  seq: number;
  works: number;
  outputs: number;
  skipped: number;
  replayed: boolean;
}

export interface ActionRequest {
  opId: string;
  action: ActionName;
  finalSeq?: number;
  outputId?: number;
  url?: string;
}

export interface ActionResponse {
  jobId: string;
  action: ActionName;
  affected: number;
  status: JobStatus;
  replayed: boolean;
}

export interface Output {
  id: number;
  jobId: string;
  site: string;
  workId: string;
  role: OutputRole;
  page: number;
  url?: string;
  inferred?: boolean;
  ext: string;
  path: string;
  state: OutputState;
  attempts: number;
  length?: number;
  sha256?: string;
  error?: string;
}

export interface PlanRequest {
  works: WorkFacts[];
  options: JobOptions;
}

export interface PlanItem {
  workId: string;
  role: OutputRole;
  page: number;
  path: string;
  status: 'new' | 'skip' | 'elsewhere';
}

export interface PlanResponse {
  template: string;
  skipScope: SkipScope;
  items: PlanItem[] | null;
  new: number;
  skip: number;
  elsewhere: number;
}

export interface Template {
  site: string;
  folder: string;
  isDefault: boolean;
}

// ─── Response envelopes ─────────────────────────────────────────────

/** GET /v1/ping */
export interface PingResponse {
  ok: boolean;
  ready: boolean;
  incarnation: string;
  api: number;
  version?: string;
  site?: string;
  rev: number;
}

/** GET /v1/capabilities */
export interface CapabilitiesResponse {
  api: number;
  version: string;
  site: string;
  archiveLabel: string;
  writable: boolean;
  archiveError?: string;
  features: string[];
  caps: { ffmpeg: boolean; hardlink: boolean; push: boolean };
  limits: { chunkWorks: number; bodyBytes: number };
  defaults: { template: string; skipScope: SkipScope };
  tokens: string[];
}

/** GET /v1/jobs?since=<rev> */
export interface JobsListResponse {
  rev: number;
  incarnation: string;
  jobs: Job[];
  more?: boolean;
}

/** GET /v1/jobs/{id} */
export interface JobShowResponse {
  job: Job;
  outputs: Output[] | null;
}

/** PUT /v1/jobs/{id} */
export interface JobUpsertResponse {
  job: Job;
  created: boolean;
}

/** GET/PUT /v1/settings/templates */
export interface TemplatesResponse {
  template: Template;
  tokens: string[];
  default: string;
}

/** POST /v1/works/lookup: one archived work. No paths, no timestamps. */
export interface WorkStatus {
  /** Distinct media pages saved within 0 … total-1. */
  saved: number;
  total: number;
  /** Ugoira ZIP saved without its frames sidecar. */
  incomplete?: boolean;
}

/** POST /v1/works/lookup. Only works with at least one saved page appear. */
export interface WorksLookupResponse {
  works: Record<string, WorkStatus>;
}

/** Error body: `{"error": "<code>", ...extra}`. */
export interface ErrorBody {
  error: string;
  [extra: string]: unknown;
}
