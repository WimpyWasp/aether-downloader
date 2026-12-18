// "Already archived" badges drawn in our own ShadowRoot overlay, positioned
// over page thumbnails. Nothing is written into the page DOM, and badges are
// pointer-events:none, so page scripts can neither read nor hit-test the
// download history. Site-agnostic: a site supplies the selector and id reader.
import { isComplete } from '../daemon/lookup.ts';
import type { WorkStatus } from '../daemon/types.ts';
import { h } from './dom.ts';
import { RafScheduler } from './raf.ts';
import type { UiRoot } from './root.ts';

export interface BadgeLookup {
  status(id: string): WorkStatus | null | undefined;
  want(ids: Iterable<string>): void;
  onUpdate(cb: (ids: string[]) => void): () => void;
  addSource(fn: () => Iterable<string>): () => void;
}

export interface BadgeOverlayOptions {
  root: UiRoot;
  /** Thumbnail selector (same as the hover button). */
  selector: string;
  getWorkId(el: Element): string | null;
  lookup: BadgeLookup;
  /** Badge setting. */
  enabled: () => boolean;
  /** Elements never badged (e.g. the main artwork). */
  exclude?: (el: Element) => boolean;
  /** Thumbnails smaller than this (px, either side) get no badge. */
  minSize?: number;
}

const INSET = 6;
const BADGE_H = 18;
/** Upper bound of one label character (11px semibold) plus the side padding. */
const BADGE_CHAR_W = 7;
const BADGE_PAD_W = 10;
const SCROLL_IDLE_MS = 150;
const HIT_TEST_MS = 120;
/** Constant mutations cannot postpone the hit test longer than this. */
const HIT_TEST_MAX_WAIT_MS = 500;

interface Placed {
  el: Element;
  id: string;
  x: number;
  y: number;
  status: WorkStatus;
}

function badgeLabel(s: WorkStatus): string {
  return isComplete(s) ? '✓' : `${s.saved}/${s.total}${s.incomplete ? '!' : ''}`;
}

/** Badge width upper bound (the clip test must not let a long pill overflow). */
function badgeWidth(label: string): number {
  return Math.max(BADGE_H, BADGE_PAD_W + BADGE_CHAR_W * [...label].length);
}

export class BadgeOverlay {
  private readonly container: HTMLElement;
  /** Thumbnails near the viewport (IntersectionObserver), with or without an id yet. */
  private readonly intersecting = new Set<Element>();
  /** Intersecting thumbnails that resolve to a work id → that id. */
  private readonly near = new Map<Element, string>();
  private readonly observed = new Set<Element>();
  private readonly badges = new Map<Element, HTMLElement>();
  /** Not yet hit-tested or covered by a page element. */
  private readonly occluded = new Set<Element>();
  private readonly free: HTMLElement[] = [];
  private readonly clip = new WeakMap<Element, Element | null>();
  private removalBatches = 0;
  private readonly raf = new RafScheduler();
  private io: IntersectionObserver | null = null;
  private mo: MutationObserver | null = null;
  private ro: ResizeObserver | null = null;
  private mutations: MutationRecord[] = [];
  private mutationsQueued = false;
  private scrollTimer: ReturnType<typeof setTimeout> | null = null;
  private hitTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the pending (debounced) hit test was first requested. */
  private hitSince: number | null = null;
  private layoutQueued = false;
  private attached = false;
  private readonly cleanups: Array<() => void> = [];

  constructor(private readonly opts: BadgeOverlayOptions) {
    this.container = h('div', { class: 'badges', 'aria-hidden': 'true' });
    // First child of the layer: below the hover button, preview, dock,
    // toasts and modals (layer children have no z-index).
    opts.root.layer.prepend(this.container);
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    const { lookup } = this.opts;
    this.cleanups.push(
      lookup.onUpdate(() => this.layout()),
      lookup.addSource(() => this.near.values()),
    );
    if (typeof ResizeObserver === 'function') this.ro = new ResizeObserver(() => this.layout());
    if (typeof IntersectionObserver === 'function') {
      this.io = new IntersectionObserver((entries) => {
        for (const e of entries) {
          if (e.isIntersecting) this.enter(e.target);
          else this.exit(e.target);
        }
        this.opts.lookup.want(this.near.values());
        this.layout();
      }, { rootMargin: '200px' });
    }
    this.mo = new MutationObserver((records) => {
      this.mutations.push(...records);
      if (this.mutationsQueued) return;
      this.mutationsQueued = true;
      this.raf.schedule(() => this.applyMutations());
    });
    this.mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
    for (const el of document.querySelectorAll(this.opts.selector)) this.observe(el);

    const onScroll = (): void => {
      this.container.classList.add('scrolling');
      if (this.scrollTimer !== null) clearTimeout(this.scrollTimer);
      this.scrollTimer = setTimeout(() => {
        this.scrollTimer = null;
        this.container.classList.remove('scrolling');
        this.layout();
      }, SCROLL_IDLE_MS);
    };
    const onResize = (): void => this.layout();
    // `load` does not bubble: capture catches late thumbnail images.
    const onLoad = (e: Event): void => {
      if (e.target instanceof HTMLImageElement) this.layout();
    };
    const onInput = (): void => this.scheduleHitTest();
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('resize', onResize, { passive: true });
    document.addEventListener('load', onLoad, true);
    document.addEventListener('pointerup', onInput, { capture: true, passive: true });
    document.addEventListener('keyup', onInput, { capture: true, passive: true });
    this.cleanups.push(() => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('load', onLoad, true);
      document.removeEventListener('pointerup', onInput, true);
      document.removeEventListener('keyup', onInput, true);
    });
    if (!this.io) {
      this.opts.lookup.want(this.near.values());
      this.layout();
    }
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    for (const c of this.cleanups.splice(0)) c();
    this.io?.disconnect();
    this.ro?.disconnect();
    this.mo?.disconnect();
    this.io = this.ro = this.mo = null;
    this.raf.cancel();
    for (const t of [this.scrollTimer, this.hitTimer]) if (t !== null) clearTimeout(t);
    this.scrollTimer = this.hitTimer = null;
    this.hitSince = null;
    // Frame callbacks were cancelled: reset their guards so attach() works again.
    this.layoutQueued = false;
    this.mutationsQueued = false;
    this.mutations = [];
    this.container.classList.remove('scrolling');
    this.observed.clear();
    this.intersecting.clear();
    this.near.clear();
    this.clear();
  }

  /** Remove every badge (badges turned off); the next layout redraws. */
  clear(): void {
    for (const el of [...this.badges.keys()]) this.release(el);
    this.occluded.clear();
  }

  /** Re-place badges on the next frame. */
  layout(): void {
    if (this.layoutQueued) return;
    this.layoutQueued = true;
    let placed: Placed[] = [];
    this.raf.schedule(() => {
      this.layoutQueued = false;
      placed = this.measure();
    }, () => {
      this.paint(placed);
      this.scheduleHitTest();
    });
  }

  /** Returns true when a newly observed element got an id (no-IO fallback). */
  private observe(el: Element): boolean {
    if (this.observed.has(el) || this.opts.exclude?.(el)) return false;
    this.observed.add(el);
    if (this.io) {
      this.io.observe(el);
      return false;
    }
    return this.enter(el); // no IntersectionObserver: everything counts as near
  }

  private enter(el: Element): boolean {
    if (!this.observed.has(el)) return false;
    this.intersecting.add(el);
    this.ro?.observe(el);
    return this.refreshId(el);
  }

  private exit(el: Element): void {
    this.intersecting.delete(el);
    this.near.delete(el);
    this.ro?.unobserve(el);
    this.release(el);
  }

  private forget(el: Element): void {
    this.observed.delete(el);
    this.exit(el);
    this.io?.unobserve(el);
  }

  /**
   * Re-read the work id of an intersecting thumbnail. An element that no
   * longer matches the selector or has no id (a recycled anchor) loses its
   * badge. Returns whether the id changed.
   */
  private refreshId(el: Element): boolean {
    if (!this.intersecting.has(el)) return false;
    const before = this.near.get(el);
    const id = el.matches(this.opts.selector) ? this.opts.getWorkId(el) : null;
    if (id) this.near.set(el, id);
    else {
      this.near.delete(el);
      this.release(el);
    }
    return (id ?? undefined) !== before;
  }

  private applyMutations(): void {
    this.mutationsQueued = false;
    const records = this.mutations;
    this.mutations = [];
    const { selector } = this.opts;
    let bodyLevel = false;
    const removedRoots: Element[] = [];
    const touched = new Set<Element>();
    for (const m of records) {
      if (m.type === 'attributes') {
        // The anchor itself: it may have stopped matching the selector.
        if (m.target instanceof Element) {
          const t = this.observed.has(m.target) ? m.target : m.target.closest(selector);
          if (t) touched.add(t);
        }
        continue;
      }
      if (m.target === document.body) bodyLevel = true; // Pixiv portals popovers to <body>
      // An <img> added to or removed from an anchor changes its id.
      const host = m.target instanceof Element ? m.target.closest(selector) : null;
      if (host) touched.add(host);
      for (const n of m.removedNodes) if (n instanceof Element) removedRoots.push(n);
      for (const n of m.addedNodes) {
        if (!(n instanceof Element)) continue;
        if (n.matches(selector)) touched.add(n);
        for (const el of n.querySelectorAll(selector)) touched.add(el);
      }
    }
    let relayout = false;
    if (removedRoots.length) {
      // Usually only thumbnails inside a removed subtree can have left; a full
      // sweep every 32nd removal batch catches ones detached in between.
      const full = ++this.removalBatches % 32 === 0;
      for (const el of this.observed) {
        if (el.isConnected || (!full && !removedRoots.some((r) => r === el || r.contains(el)))) continue;
        if (this.badges.has(el) || this.near.has(el)) relayout = true;
        this.forget(el);
      }
    }
    for (const el of touched) {
      if (!el.isConnected) continue;
      this.clip.delete(el); // may have moved to another scroll container
      if (this.observe(el)) relayout = true;
      else if (this.refreshId(el)) relayout = true;
      else if (this.intersecting.has(el)) relayout = true; // moved: same id, new position
    }
    if (relayout) {
      this.opts.lookup.want(this.near.values());
      this.layout();
    }
    if (bodyLevel) this.scheduleHitTest();
  }

  /** Nearest scrolling ancestor (cached): badges are clipped to its box. */
  private scrollParent(el: Element): Element | null {
    if (this.clip.has(el)) return this.clip.get(el) ?? null;
    let found: Element | null = null;
    for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (/(auto|scroll|hidden|clip)/.test(`${cs.overflowX} ${cs.overflowY}`)) {
        found = p;
        break;
      }
    }
    this.clip.set(el, found);
    return found;
  }

  private measure(): Placed[] {
    const out: Placed[] = [];
    if (!this.opts.enabled()) return out;
    const fresh: string[] = [];
    const min = this.opts.minSize ?? 48;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    for (const el of [...this.near.keys()]) {
      if (!el.isConnected || this.opts.exclude?.(el)) continue;
      // Recycled anchor: no longer a thumbnail or no id → no badge (paint releases it).
      const id = el.matches(this.opts.selector) ? this.opts.getWorkId(el) : null;
      if (!id) {
        this.near.delete(el);
        continue;
      }
      if (id !== this.near.get(el)) {
        this.near.set(el, id);
        fresh.push(id); // recycled anchor seen here first: request it
      }
      const status = this.opts.lookup.status(id);
      if (!status) continue;
      const r = el.getBoundingClientRect();
      if (r.width < min || r.height < min) continue;
      const x = r.left + INSET;
      const y = r.bottom - INSET - BADGE_H;
      let left = 0;
      let top = 0;
      let right = vw;
      let bottom = vh;
      const sp = this.scrollParent(el);
      if (sp) {
        const c = sp.getBoundingClientRect();
        left = Math.max(left, c.left);
        top = Math.max(top, c.top);
        right = Math.min(right, c.right);
        bottom = Math.min(bottom, c.bottom);
      }
      const w = badgeWidth(badgeLabel(status));
      if (x < left || y < top || x + w > right || y + BADGE_H > bottom) continue;
      out.push({ el, id, x, y, status });
    }
    if (fresh.length) this.opts.lookup.want(fresh);
    return out;
  }

  private paint(placed: Placed[]): void {
    const keep = new Set<Element>();
    for (const p of placed) {
      keep.add(p.el);
      let b = this.badges.get(p.el);
      if (!b) {
        b = this.free.pop() ?? h('div', { class: 'badge' });
        this.badges.set(p.el, b);
        this.occluded.add(p.el); // hidden until the first hit test
        this.container.append(b);
      }
      // Images load in waves on large grids. Leave unchanged badges alone.
      const cls = isComplete(p.status) ? 'badge ok' : 'badge partial';
      const label = badgeLabel(p.status);
      const transform = `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px)`;
      const hidden = this.occluded.has(p.el);
      if (b.className !== cls) b.className = cls;
      if (b.textContent !== label) b.textContent = label;
      if (b.style.transform !== transform) b.style.transform = transform;
      if (b.hidden !== hidden) b.hidden = hidden;
    }
    for (const el of [...this.badges.keys()]) if (!keep.has(el)) this.release(el);
  }

  private release(el: Element): void {
    const b = this.badges.get(el);
    if (!b) return;
    this.badges.delete(el);
    this.occluded.delete(el);
    b.remove();
    if (this.free.length < 64) this.free.push(b);
  }

  /** Debounced, but never postponed more than HIT_TEST_MAX_WAIT_MS. */
  private scheduleHitTest(): void {
    const now = Date.now();
    if (this.hitSince === null) this.hitSince = now;
    const wait = Math.max(0, Math.min(HIT_TEST_MS, this.hitSince + HIT_TEST_MAX_WAIT_MS - now));
    if (this.hitTimer !== null) clearTimeout(this.hitTimer);
    this.hitTimer = setTimeout(() => {
      this.hitTimer = null;
      this.hitSince = null;
      let results: Array<[HTMLElement, Element, boolean]> | null = null;
      this.raf.schedule(() => {
        results = this.hitTest();
      }, () => {
        if (results) this.applyHits(results);
      });
    }, wait);
  }

  /** Read phase: which badges sit under a page element (sticky header, popover). */
  private hitTest(): Array<[HTMLElement, Element, boolean]> | null {
    if (this.container.classList.contains('scrolling')) return null;
    const host = this.opts.root.host;
    const results: Array<[HTMLElement, Element, boolean]> = [];
    for (const [el, b] of this.badges) {
      const r = el.getBoundingClientRect();
      const x = r.left + INSET + BADGE_H / 2;
      const y = r.bottom - INSET - BADGE_H / 2;
      const hits = document.elementsFromPoint?.(x, y) ?? [];
      const top = hits.find((n) => n !== host && !host.contains(n));
      results.push([b, el, !!top && top !== el && !el.contains(top)]);
    }
    return results;
  }

  /** Write phase: hide covered badges. */
  private applyHits(results: Array<[HTMLElement, Element, boolean]>): void {
    for (const [b, el, covered] of results) {
      if (this.badges.get(el) !== b) continue; // released or reused meanwhile
      if (covered) this.occluded.add(el);
      else this.occluded.delete(el);
      if (b.hidden !== covered) b.hidden = covered;
    }
  }
}
