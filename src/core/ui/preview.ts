// Hover preview engine. Fixes MV3 bugs #10 (async getWorkMeta read as sync),
// #16 (child-to-child mouseleave flicker), #17 (shortcuts stolen while typing)
// and #22 (unbounded indexRecord). Generation guards drop stale async results.
import { LRU } from '../lru.ts';
import type { UiSettings } from '../settings.ts';
import { isPlainShortcut, sleep } from '../util.ts';
import { h, isUserActivation, type ActivationOptions } from './dom.ts';
import type { UiRoot } from './root.ts';

export interface WorkMeta {
  width?: number;
  height?: number;
  fileSize?: string;
  format?: string;
  pageCount?: number;
}

export interface PreviewAdapter {
  selector: string;
  getWorkId(el: Element): string | null;
  /** Synchronous quick URLs (sample / regular size). Never full-res. */
  getPreviewUrls(el: Element): string[];
  /** Synchronous, cache-only metadata. Must never return a Promise. */
  getWorkMeta(el: Element): WorkMeta | null;
  /** Delay optional metadata requests only when a quick preview exists. */
  upgradeDelayMs?: number;
  /** Optional async upgrade (e.g. every page of a multi-page work). */
  resolvePreviewUrls?(el: Element, signal: AbortSignal): Promise<string[]>;
  /** Explicit full-size URL for the `Z` key. */
  getZoomUrl?(el: Element): string | null;
  referrerPolicy?: ReferrerPolicy;
}

export const INDEX_RECORD_CAPACITY = 200;

interface Showing {
  thumb: Element;
  workId: string | null;
  urls: string[];
  index: number;
  zoomed: boolean;
}

export class PreviewEngine {
  private readonly wrap: HTMLElement;
  private readonly img: HTMLImageElement;
  private readonly bar: HTMLElement;
  private generation = 0;
  private armed: Element | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private showing: Showing | null = null;
  private upgrade: AbortController | null = null;
  /** Last viewed page per work (bounded). */
  readonly indexRecord = new LRU<string, number>(INDEX_RECORD_CAPACITY);
  private attached = false;

  constructor(
    private readonly root: UiRoot,
    private readonly adapter: PreviewAdapter,
    private readonly settings: () => UiSettings,
    private readonly opts: ActivationOptions = {},
  ) {
    this.img = h('img', { alt: '' });
    if (adapter.referrerPolicy) this.img.referrerPolicy = adapter.referrerPolicy;
    this.bar = h('div', { class: 'preview-bar' });
    this.wrap = h('div', { class: 'preview', hidden: true, 'aria-hidden': 'true' }, this.img, this.bar);
    root.layer.append(this.wrap);
    this.img.addEventListener('load', () => this.onImageLoad());
  }

  get visible(): boolean {
    return !this.wrap.hidden;
  }

  get state(): Readonly<Showing> | null {
    return this.showing;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    document.addEventListener('mouseover', this.onOver, true);
    document.addEventListener('mouseout', this.onOut, true);
    document.addEventListener('keydown', this.onKey);
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    document.removeEventListener('mouseover', this.onOver, true);
    document.removeEventListener('mouseout', this.onOut, true);
    document.removeEventListener('keydown', this.onKey);
    this.hide();
  }

  private thumbOf(node: EventTarget | null): Element | null {
    return node instanceof Element ? node.closest(this.adapter.selector) : null;
  }

  private readonly onOver = (e: Event): void => {
    if (this.root.owns(e.target)) return;
    const thumb = this.thumbOf(e.target);
    if (!thumb) return;
    // Moving between children of the same thumbnail is not a new hover.
    if (thumb === this.armed || thumb === this.showing?.thumb) return;
    const s = this.settings();
    if (!s.previewEnabled) return;
    this.hide();
    this.armed = thumb;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.armed === thumb) this.show(thumb);
    }, s.previewDelay);
  };

  private readonly onOut = (e: Event): void => {
    const thumb = this.thumbOf(e.target);
    if (!thumb || (thumb !== this.armed && thumb !== this.showing?.thumb)) return;
    const to = (e as MouseEvent).relatedTarget;
    // Child → child inside the same thumbnail, or onto our own UI: keep.
    if (to instanceof Node && thumb.contains(to)) return;
    if (this.root.owns(to)) return;
    this.hide();
  };

  private readonly onKey = (e: KeyboardEvent): void => {
    // Page-dispatched keys never drive the preview (Z fetches full-res).
    if (!isUserActivation(e, this.opts)) return;
    if (!this.showing || this.root.isEngaged() || !isPlainShortcut(e)) return;
    // The SPA may have recycled or removed the thumbnail since it was shown.
    if (!this.stillCurrent(this.showing)) {
      this.hide();
      return;
    }
    switch (e.key) {
      case 'ArrowRight':
      case ' ':
        if (this.showing.urls.length > 1) {
          e.preventDefault();
          this.navigate(1);
        }
        break;
      case 'ArrowLeft':
        if (this.showing.urls.length > 1) {
          e.preventDefault();
          this.navigate(-1);
        }
        break;
      case 'Escape':
        this.hide();
        break;
      case 'z':
      case 'Z':
        if (this.adapter.getZoomUrl) {
          e.preventDefault();
          this.zoom();
        }
        break;
    }
  };

  private stillCurrent(s: Showing): boolean {
    return s.thumb.isConnected && this.adapter.getWorkId(s.thumb) === s.workId;
  }

  private readonly onWheel = (e: WheelEvent): void => {
    const s = this.showing;
    if (!s || s.urls.length <= 1 || this.wrap.hidden || !isUserActivation(e, this.opts)) return;
    if (!this.stillCurrent(s)) return this.hide();
    const inside = (r: DOMRect): boolean => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (!inside(s.thumb.getBoundingClientRect()) && !inside(this.wrap.getBoundingClientRect())) return;
    e.preventDefault();
    this.navigate(e.deltaY > 0 ? 1 : -1);
  };

  show(thumb: Element): void {
    const urls = this.adapter.getPreviewUrls(thumb);
    this.armed = null;
    if (!urls.length && !this.adapter.resolvePreviewUrls) return;
    const gen = ++this.generation;
    const workId = this.adapter.getWorkId(thumb);
    if (!urls.length && !workId) return;
    const saved = workId ? (this.indexRecord.get(workId) ?? 0) : 0;
    this.showing = { thumb, workId, urls, index: urls.length ? Math.min(saved, urls.length - 1) : 0, zoomed: false };
    const s = this.settings();
    this.img.style.maxHeight = `${s.previewMaxHeight}vh`;
    this.img.style.maxWidth = `${s.previewMaxWidth}vw`;
    this.paintBar();
    this.load();
    const resolveUrls = this.adapter.resolvePreviewUrls;
    if (resolveUrls) {
      this.upgrade?.abort();
      const ctrl = new AbortController();
      this.upgrade = ctrl;
      const resolve = () => resolveUrls.call(this.adapter, thumb, ctrl.signal);
      const delay = urls.length ? this.adapter.upgradeDelayMs : 0;
      const request = delay ? sleep(delay, ctrl.signal).then(() => {
        if (ctrl.signal.aborted || !this.showing || !this.stillCurrent(this.showing)) return [];
        return resolve();
      }) : resolve();
      request
        .then((more) => {
          const cur = this.showing;
          if (gen !== this.generation || !cur || !this.stillCurrent(cur) || !more.length) return;
          const same = more.length === cur.urls.length && more.every((u, i) => u === cur.urls[i]);
          if (same) {
            this.paintBar();
            return;
          }
          cur.urls = more;
          cur.index = Math.min(urls.length > 1 ? cur.index : saved, more.length - 1);
          this.paintBar();
          this.syncWheel();
          if (this.img.getAttribute('src') !== more[cur.index]) this.load();
        })
        .catch(() => undefined);
    }
  }

  // A non-passive document listener can block normal page scrolling.
  private syncWheel(): void {
    if (this.attached && this.visible && (this.showing?.urls.length ?? 0) > 1) {
      document.addEventListener('wheel', this.onWheel, { passive: false });
    } else {
      document.removeEventListener('wheel', this.onWheel);
    }
  }

  hide(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.armed = null;
    this.upgrade?.abort();
    this.upgrade = null;
    if (this.showing) this.generation++;
    this.showing = null;
    this.syncWheel();
    this.wrap.hidden = true;
    this.img.removeAttribute('src');
  }

  navigate(delta: number): void {
    const s = this.showing;
    if (!s) return;
    const next = s.index + delta;
    if (next < 0 || next >= s.urls.length) return;
    s.index = next;
    s.zoomed = false;
    if (s.workId) this.indexRecord.set(s.workId, next);
    this.paintBar();
    this.load();
  }

  zoom(): void {
    const s = this.showing;
    const url = s && this.adapter.getZoomUrl?.(s.thumb);
    if (!s || !url) return;
    s.zoomed = true;
    this.img.src = url;
    this.paintBar();
  }

  private load(): void {
    const s = this.showing;
    const url = s?.urls[s.index];
    if (!s || !url) return;
    this.img.src = url;
    // Next page warm-up.
    const nextUrl = s.urls[s.index + 1];
    if (nextUrl) {
      const pre = new Image();
      if (this.adapter.referrerPolicy) pre.referrerPolicy = this.adapter.referrerPolicy;
      pre.src = nextUrl;
    }
  }

  private paintBar(): void {
    const s = this.showing;
    if (!s) return;
    const meta = this.adapter.getWorkMeta(s.thumb);
    const parts: string[] = [];
    if (s.urls.length > 1) parts.push(`${s.index + 1} / ${s.urls.length}`);
    if (meta?.width && meta.height) parts.push(`${meta.width} × ${meta.height}`);
    if (meta?.fileSize) parts.push(meta.fileSize);
    if (meta?.format) parts.push(meta.format.toUpperCase());
    if (s.zoomed) parts.push('full size');
    this.bar.textContent = parts.join('  ·  ');
    this.bar.hidden = parts.length === 0;
  }

  private onImageLoad(): void {
    const s = this.showing;
    if (!s) return;
    if (!this.stillCurrent(s)) return this.hide();
    this.wrap.hidden = false;
    this.syncWheel();
    const r = s.thumb.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = this.wrap.offsetWidth || 400;
    const ht = this.wrap.offsetHeight || 300;
    const gap = 12;
    let left = r.right + gap;
    if (vw - r.right < w + gap) left = r.left >= w + gap ? r.left - w - gap : Math.max(0, vw - w - gap);
    const top = Math.max(8, Math.min(r.top + r.height / 2 - ht / 2, vh - ht - 8));
    this.wrap.style.left = `${left}px`;
    this.wrap.style.top = `${top}px`;
  }
}
