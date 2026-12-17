/// <reference types="tampermonkey" />
// The ONLY module allowed to touch GM_* globals or @types/tampermonkey.
// Everything else goes through these typed wrappers, so the bundle's @grant
// list follows exactly from which wrappers a site actually calls.

export type GmErrorKind = 'network' | 'timeout' | 'abort';

export class GmRequestError extends Error {
  readonly kind: GmErrorKind;
  constructor(kind: GmErrorKind, message: string) {
    super(message);
    this.name = 'GmRequestError';
    this.kind = kind;
  }
}

export interface GmRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  body?: string;
  /** Hard JS-side deadline. Chrome Tampermonkey ignores details.timeout in fetch mode. */
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface GmResponse {
  status: number;
  /** Lower-cased header names. */
  headers: Record<string, string>;
  text: string;
  finalUrl: string;
}

export function parseHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}

/**
 * GM_xmlhttpRequest with `anonymous: true` (no cookies), `redirect: 'error'`,
 * an explicit deadline timer that aborts the handle, and a settle-once guard:
 * whichever of load / error / abort / timeout / deadline / signal comes first
 * wins, and the rest are ignored.
 */
export function gmRequest(req: GmRequest): Promise<GmResponse> {
  return new Promise<GmResponse>((resolve, reject) => {
    let settled = false;
    let handle: Tampermonkey.AbortHandle<void> | undefined;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onSignal);
      fn();
    };
    const fail = (kind: GmErrorKind, msg: string): void => finish(() => reject(new GmRequestError(kind, msg)));
    const abortHandle = (): void => {
      try {
        handle?.abort();
      } catch {
        /* already finished */
      }
    };
    // Settle FIRST, then abort the handle: a manager that fires onabort
    // synchronously from abort() must not reclassify the outcome.
    const onSignal = (): void => {
      fail('abort', 'aborted');
      abortHandle();
    };
    const timer = setTimeout(() => {
      fail('timeout', `deadline ${req.timeoutMs} ms exceeded`);
      abortHandle();
    }, req.timeoutMs);
    if (req.signal?.aborted) {
      onSignal();
      return;
    }
    req.signal?.addEventListener('abort', onSignal, { once: true });
    try {
      handle = GM_xmlhttpRequest({
        method: req.method,
        url: req.url,
        headers: req.headers ?? {},
        ...(req.body !== undefined ? { data: req.body } : {}),
        anonymous: true,
        redirect: 'error',
        timeout: req.timeoutMs,
        onload: (r) =>
          finish(() =>
            resolve({
              status: r.status,
              headers: parseHeaders(r.responseHeaders ?? ''),
              text: typeof r.responseText === 'string' ? r.responseText : '',
              finalUrl: r.finalUrl ?? req.url,
            }),
          ),
        onerror: () => fail('network', 'network error'),
        onabort: () => fail('abort', 'aborted'),
        ontimeout: () => fail('timeout', 'timeout'),
      });
    } catch (err) {
      fail('network', err instanceof Error ? err.message : String(err));
    }
  });
}

// ─── Storage ─────────────────────────────────────────────────────────

export function getValue<T>(key: string, fallback: T): T {
  return GM_getValue<T>(key, fallback);
}

export function setValue(key: string, value: unknown): void {
  GM_setValue(key, value as Tampermonkey.StorageValue);
}

export type ValueListener<T> = (key: string, oldValue: T | undefined, newValue: T | undefined, remote: boolean) => void;

export function addValueChangeListener<T>(key: string, cb: ValueListener<T>): number {
  return GM_addValueChangeListener(key, (name, oldValue, newValue, remote) =>
    cb(name, oldValue as T | undefined, newValue as T | undefined, remote),
  ) as unknown as number;
}

export function removeValueChangeListener(id: number): void {
  GM_removeValueChangeListener(id);
}

// ─── Misc ────────────────────────────────────────────────────────────

export function registerMenuCommand(caption: string, fn: () => void): void {
  GM_registerMenuCommand(caption, () => fn());
}

export interface ScriptInfo {
  version: string;
  handler: string;
  handlerVersion: string;
}

export function getScriptInfo(): ScriptInfo {
  const info = typeof GM_info === 'object' && GM_info ? GM_info : undefined;
  return {
    version: info?.script?.version ?? '0.0.0',
    handler: info?.scriptHandler ?? 'unknown',
    handlerVersion: info?.version ?? '',
  };
}

/**
 * Tampermonkey's `@grant window.onurlchange` SPA navigation event. Returns an
 * unsubscribe function, or null when the manager does not provide it (the
 * router then relies on its popstate/pageshow/mutation fallbacks).
 */
export function onUrlChange(cb: (url: string) => void): (() => void) | null {
  const w = window as Window & { onurlchange?: unknown };
  if (w.onurlchange !== null) return null;
  const handler = (e: Event): void => cb((e as Event & { url?: string }).url ?? location.href);
  window.addEventListener('urlchange', handler);
  return () => window.removeEventListener('urlchange', handler);
}
