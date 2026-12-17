// SPA-aware route table with strict mount → unmount teardown (fixes MV3 bugs
// #4 stale batch FAB, #5 localized paths, #6 pushState patch that never ran in
// the isolated world). Navigation signals: Tampermonkey's window.onurlchange
// (passed in by the site, so only sites that need it @grant it), popstate,
// pageshow, and a debounced mutation fallback that compares location.href.

export const LOCALE_PREFIX = /^\/(?:en|ja|ko|zh|zh-tw)(?=\/|$)/i;

/** `/en/users/1` → `/users/1`; `/ja` → `/`. */
export function stripLocale(pathname: string): string {
  const p = pathname.replace(LOCALE_PREFIX, '');
  return p === '' ? '/' : p;
}

export interface RouteContext<P> {
  url: URL;
  /** Locale-stripped pathname. */
  path: string;
  params: P;
  /** Aborted on unmount. */
  signal: AbortSignal;
  generation: number;
  /** False once the router navigated away from this mount. */
  isCurrent(): boolean;
}

export type Teardown = () => void;

export interface Route<P = unknown> {
  name: string;
  match(path: string, url: URL): P | null;
  mount(ctx: RouteContext<P>): Teardown | void | Promise<Teardown | void>;
}

export interface RouterOptions {
  /** e.g. gm.onUrlChange; returns null when unsupported. */
  subscribe?: (cb: () => void) => (() => void) | null;
  debounceMs?: number;
  location?: () => string;
}

export class Router {
  private generation = 0;
  private href: string | null = null;
  private controller: AbortController | null = null;
  private teardown: Teardown | null = null;
  private currentName: string | null = null;
  private readonly cleanups: Array<() => void> = [];
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private readonly loc: () => string;

  constructor(
    private readonly routes: ReadonlyArray<Route<any>>,
    private readonly opts: RouterOptions = {},
  ) {
    this.loc = opts.location ?? (() => location.href);
  }

  get current(): string | null {
    return this.currentName;
  }

  get gen(): number {
    return this.generation;
  }

  start(): void {
    const check = (): void => this.check();
    const unsub = this.opts.subscribe?.(check) ?? null;
    if (unsub) this.cleanups.push(unsub);
    window.addEventListener('popstate', check);
    window.addEventListener('pageshow', check);
    this.cleanups.push(() => {
      window.removeEventListener('popstate', check);
      window.removeEventListener('pageshow', check);
    });
    if (!unsub) {
      // Fallback when onurlchange is unavailable: SPA renders mutate the DOM
      // after pushState, so a debounced href comparison catches them.
      const mo = new MutationObserver(() => {
        if (this.debounce !== null) clearTimeout(this.debounce);
        this.debounce = setTimeout(check, this.opts.debounceMs ?? 150);
      });
      mo.observe(document.documentElement, { childList: true, subtree: true });
      this.cleanups.push(() => mo.disconnect());
    }
    this.check();
  }

  stop(): void {
    this.unmount();
    for (const c of this.cleanups.splice(0)) c();
    if (this.debounce !== null) clearTimeout(this.debounce);
    this.href = null;
  }

  /** Re-evaluate the location; remounts only when href changed. */
  check(): void {
    const href = this.loc();
    if (href === this.href) return;
    this.href = href;
    this.unmount();
    const url = new URL(href);
    const path = stripLocale(url.pathname);
    for (const r of this.routes) {
      const params = r.match(path, url);
      if (params === null) continue;
      this.mountRoute(r, url, path, params);
      return;
    }
  }

  private unmount(): void {
    this.generation++;
    this.controller?.abort();
    this.controller = null;
    const t = this.teardown;
    this.teardown = null;
    this.currentName = null;
    if (t) {
      try {
        t();
      } catch (err) {
        console.error('[Aether] route teardown', err);
      }
    }
  }

  private mountRoute<P>(r: Route<P>, url: URL, path: string, params: P): void {
    const gen = this.generation;
    const controller = new AbortController();
    this.controller = controller;
    this.currentName = r.name;
    const ctx: RouteContext<P> = {
      url,
      path,
      params,
      signal: controller.signal,
      generation: gen,
      isCurrent: () => this.generation === gen,
    };
    const adopt = (t: Teardown | void): void => {
      if (!t) return;
      if (this.generation === gen) this.teardown = t;
      else t(); // navigated away while mounting: tear down immediately
    };
    try {
      const res = r.mount(ctx);
      if (res instanceof Promise) res.then(adopt, (err) => console.error('[Aether] route mount', err));
      else adopt(res);
    } catch (err) {
      console.error('[Aether] route mount', err);
    }
  }
}
