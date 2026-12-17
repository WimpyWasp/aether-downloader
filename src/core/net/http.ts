// Same-origin site requests (page fetch with the user's cookies). Every call
// goes through the site's RateLimiter and turns HTTP 429 into a cross-tab
// cooldown.
import type { RateLimiter } from './rate-limit.ts';

export class RateLimitedError extends Error {
  constructor(readonly until: number) {
    super('rate limited (HTTP 429)');
    this.name = 'RateLimitedError';
  }
}

export interface SiteResponse {
  status: number;
  url: string;
  redirected: boolean;
  text: string;
  headers: Headers;
}

export async function siteFetch(url: string, limiter: RateLimiter, signal?: AbortSignal, accept = 'text/html'): Promise<SiteResponse> {
  await limiter.acquire(signal);
  const res = await fetch(url, {
    credentials: 'include',
    headers: { Accept: accept },
    ...(signal ? { signal } : {}),
  });
  if (res.status === 429) throw new RateLimitedError(limiter.noteTooManyRequests(res.headers.get('Retry-After')));
  return { status: res.status, url: res.url || url, redirected: res.redirected, text: await res.text(), headers: res.headers };
}
