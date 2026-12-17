// Browser-side metadata pacing for the site's own origin (www.*). One request
// at a time with a minimum spacing per tab, plus a cross-tab HTTP 429 cooldown
// shared through GM storage. CDN cooldowns are the daemon's business.
import { getValue, setValue } from '../gm.ts';
import { sleep } from '../util.ts';

export const COOLDOWN_PREFIX = 'cooldown:';
const DEFAULT_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 10 * 60_000;

/** Retry-After as delta-seconds or HTTP-date → milliseconds (clamped). */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number {
  if (!value) return DEFAULT_COOLDOWN_MS;
  const v = value.trim();
  let ms: number;
  if (/^\d+$/.test(v)) ms = Number.parseInt(v, 10) * 1000;
  else {
    const t = Date.parse(v);
    ms = Number.isNaN(t) ? DEFAULT_COOLDOWN_MS : t - now;
  }
  return Math.min(MAX_COOLDOWN_MS, Math.max(1000, ms));
}

export interface RateLimiterDeps {
  now?: () => number;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export class RateLimiter {
  private last = 0;
  private chain: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    readonly host: string,
    readonly minSpacingMs: number,
    deps: RateLimiterDeps = {},
  ) {
    this.now = deps.now ?? Date.now;
    this.wait = deps.wait ?? sleep;
  }

  private get key(): string {
    return COOLDOWN_PREFIX + this.host;
  }

  /** Epoch ms until which every tab must hold off this host (0 = none). */
  cooldownUntil(): number {
    return getValue<number>(this.key, 0);
  }

  /** Record a 429 for all tabs. */
  noteTooManyRequests(retryAfter: string | null | undefined): number {
    const until = this.now() + parseRetryAfter(retryAfter, this.now());
    if (until > this.cooldownUntil()) setValue(this.key, until);
    return until;
  }

  /**
   * Wait for this tab's turn: serialised, spaced by minSpacingMs, and held
   * while a cross-tab cooldown is active.
   */
  acquire(signal?: AbortSignal): Promise<void> {
    const turn = this.chain.then(async () => {
      for (;;) {
        const cool = this.cooldownUntil() - this.now();
        const spacing = this.last + this.minSpacingMs - this.now();
        const delay = Math.max(cool, spacing, 0);
        if (delay <= 0) break;
        await this.wait(delay, signal);
      }
      this.last = this.now();
    });
    this.chain = turn.catch(() => undefined);
    return turn;
  }
}
