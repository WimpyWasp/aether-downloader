// Activity log: a GM-stored ring buffer (shared by every tab of this script)
// with one entry per download click, updated in place when its result is
// known. It never holds the token, cookies, titles, tags, site response
// bodies or query strings: `detail` is sanitized before it is stored.
import { getValue, setValue } from './gm.ts';

export const ACTIVITY_KEY = 'activity';
export const ACTIVITY_MAX = 200;
export const DETAIL_MAX = 300;

export type ActivityOutcome =
  | 'started' // click accepted, work being resolved / submitted
  | 'waiting' // daemon asleep: held in the pending queue until it is ready
  | 'queued' // job sealed on the daemon, result not known yet
  | 'saved'
  | 'skipped' // already archived
  | 'failed'
  | 'needs_browser'
  | 'canceled'
  | 'missed' // the click could not be matched to a work (thumbnail changed)
  | 'discarded'; // pending click dropped (pairing changed, expired, dismissed)

export interface ActivityEntry {
  id: string;
  /** Epoch ms of the click. */
  t: number;
  /** Epoch ms of the last update. */
  u?: number;
  site: string;
  workId: string;
  jobId?: string;
  action: string;
  outcome: ActivityOutcome;
  code?: string;
  detail?: string;
}

/**
 * Strip what must never be stored or shown from a diagnostic string (older
 * daemons send raw URLs): URL userinfo, query and fragment, per-user profile
 * directory names, then truncate.
 */
export function sanitizeDetail(s: string, max = DETAIL_MAX): string {
  let out = s.replace(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>]+/g, (raw) => {
    let trail = '';
    while (raw && '.,;:)]}'.includes(raw[raw.length - 1]!)) {
      trail = raw[raw.length - 1] + trail;
      raw = raw.slice(0, -1);
    }
    try {
      const u = new URL(raw);
      return `${u.protocol}//${u.host}${u.pathname}${trail}`;
    } catch {
      return `${raw.split('://')[0]}://<invalid>${trail}`;
    }
  });
  out = out.replace(/([a-zA-Z]:[\\/]+(?:users|documents and settings)[\\/]+)[^\\/\s"']+/gi, '$1<user>');
  out = out.replace(/(\/(?:home|Users)\/)[^/\s"']+/g, '$1<user>');
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

function load(): ActivityEntry[] {
  const v = getValue<ActivityEntry[] | null>(ACTIVITY_KEY, null);
  return Array.isArray(v) ? v : [];
}

let seq = 0;

export class ActivityLog {
  constructor(
    readonly site: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** Newest last. */
  list(): ActivityEntry[] {
    return load();
  }

  get(id: string): ActivityEntry | undefined {
    return load().find((e) => e.id === id);
  }

  add(e: Omit<ActivityEntry, 'id' | 't' | 'site'>): string {
    const t = this.now();
    const id = `${t.toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const entry: ActivityEntry = { id, t, site: this.site, ...clean(e) };
    const all = load();
    all.push(entry);
    setValue(ACTIVITY_KEY, all.slice(-ACTIVITY_MAX));
    return id;
  }

  /** Read-modify-write of the current stored list (other tabs may have written). */
  update(id: string, patch: Partial<Omit<ActivityEntry, 'id' | 't' | 'site'>>): void {
    const all = load();
    const i = all.findIndex((e) => e.id === id);
    if (i < 0) return;
    all[i] = { ...all[i]!, ...clean(patch), u: this.now() };
    setValue(ACTIVITY_KEY, all);
  }

  clear(): void {
    setValue(ACTIVITY_KEY, []);
  }

  /** Plain-text export for Copy (newest first). */
  text(): string {
    return load()
      .slice()
      .reverse()
      .map(formatEntry)
      .join('\n');
  }
}

export function formatEntry(e: ActivityEntry): string {
  const when = new Date(e.t).toISOString().replace('T', ' ').slice(0, 19);
  const parts = [when, e.site, `#${e.workId}`, e.action, e.outcome];
  if (e.jobId) parts.push(`job ${e.jobId.slice(0, 8)}`);
  if (e.code) parts.push(e.code);
  let line = parts.join(' · ');
  if (e.detail) line += ` — ${e.detail}`;
  return line;
}

function clean<T extends { code?: string; detail?: string; workId?: string }>(e: T): T {
  const out = { ...e };
  if (out.detail !== undefined) out.detail = sanitizeDetail(String(out.detail));
  if (out.code !== undefined) out.code = sanitizeDetail(String(out.code), 64);
  if (out.workId !== undefined) out.workId = String(out.workId).slice(0, 32);
  return out;
}
