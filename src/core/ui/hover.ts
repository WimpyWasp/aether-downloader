// One reusable floating thumbnail button, rendered inside our ShadowRoot and
// positioned over the hovered thumbnail. No <button> nested in the page's <a>,
// no host `style.position` mutation, no per-thumbnail shadow roots.
import { isPlainShortcut } from '../util.ts';
import { h, isUserActivation, type ActivationOptions } from './dom.ts';
import type { UiRoot } from './root.ts';

export interface HoverButtonOptions extends ActivationOptions {
  root: UiRoot;
  /** Thumbnail container selector. */
  selector: string;
  getWorkId(el: Element): string | null;
  /** Receives the trusted event (so it may wake the daemon in-gesture). */
  onActivate(target: Element, workId: string, e: MouseEvent | KeyboardEvent): void;
  /**
   * A real click or key press could not be matched to the work it was aimed
   * at (the thumbnail was recycled or removed). Untrusted events never call
   * it. The click is dropped: it never falls through to another work.
   */
  onMiss?(workId: string): void;
  label?: string;
  /** Leave grace for pointer hand-off between thumbnail and button. */
  graceMs?: number;
}

const BTN = 30;
const INSET = 6;

export class HoverButton {
  readonly button: HTMLButtonElement;
  private target: Element | null = null;
  private workId: string | null = null;
  /**
   * The press in progress on the button: set on pointerdown (with pointer
   * capture, so moving over other thumbnails cannot retarget it), marked
   * canceled on pointercancel or a release outside the button, consumed by
   * the click that follows.
   */
  private press: { target: Element; workId: string; canceled: boolean } | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private scrollHidden = false;
  private returnFocus: HTMLElement | null = null;
  private readonly pinned = new Map<Element, string>();
  private attached = false;

  constructor(private readonly opts: HoverButtonOptions) {
    const label = opts.label ?? 'Download with Aether (D)';
    this.button = h('button', { type: 'button', class: 'thumb-btn', title: label, 'aria-label': label, hidden: true }, '⬇');
    this.button.addEventListener('pointerdown', (e) => {
      if (!isUserActivation(e, this.opts) || e.button > 0) return;
      this.press = this.target && this.workId ? { target: this.target, workId: this.workId, canceled: false } : null;
      try {
        this.button.setPointerCapture(e.pointerId);
      } catch {
        /* no active pointer (synthetic event): nothing to capture */
      }
    });
    this.button.addEventListener('pointercancel', () => {
      if (this.press) this.press.canceled = true;
    });
    this.button.addEventListener('pointerup', (e) => {
      // Captured: the click fires on the button even when the pointer was
      // released elsewhere. A release outside it cancels the press.
      if (this.press && !this.inside(e)) this.press.canceled = true;
    });
    this.button.addEventListener('keydown', (e) => {
      // Enter / Space activate the focused button with a click that has no
      // press of its own: never reuse a stale one.
      if (e.key === 'Enter' || e.key === ' ') this.press = null;
    });
    this.button.addEventListener('click', (e) => {
      const press = this.press;
      this.press = null;
      if (press) {
        if (press.canceled) return; // the user moved off or the press was canceled
        this.activate(press.target, press.workId, e);
        return;
      }
      if (this.target && this.workId) this.activate(this.target, this.workId, e);
    });
    this.button.addEventListener('pointerenter', () => this.cancelHide());
    this.button.addEventListener('pointerleave', (e) => {
      const to = e.relatedTarget;
      if (to instanceof Node && this.target?.contains(to)) return;
      this.scheduleHide();
    });
    this.button.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        const back = this.returnFocus;
        this.returnFocus = null;
        this.hide();
        back?.focus();
      }
    });
    opts.root.layer.append(this.button);
  }

  get current(): Element | null {
    return this.target;
  }

  get visible(): boolean {
    return !this.button.hidden;
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    document.addEventListener('pointerdown', this.onDocDown, true);
    document.addEventListener('pointerover', this.onOver, true);
    document.addEventListener('pointerout', this.onOut, true);
    document.addEventListener('pointermove', this.onMove, { capture: true, passive: true });
    window.addEventListener('scroll', this.onScroll, { capture: true, passive: true });
    document.addEventListener('keydown', this.onKey);
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.press = null;
    document.removeEventListener('pointerdown', this.onDocDown, true);
    document.removeEventListener('pointerover', this.onOver, true);
    document.removeEventListener('pointerout', this.onOut, true);
    document.removeEventListener('pointermove', this.onMove, true);
    window.removeEventListener('scroll', this.onScroll, true);
    document.removeEventListener('keydown', this.onKey);
    this.hide();
  }

  /** Register an extra target (e.g. the main artwork image). */
  pin(el: Element, workId: string): () => void {
    this.pinned.set(el, workId);
    return () => {
      this.pinned.delete(el);
      if (this.target === el) this.hide();
    };
  }

  private resolve(node: EventTarget | null): { el: Element; workId: string } | null {
    if (!(node instanceof Element)) return null;
    for (const [el, id] of this.pinned) if (el.contains(node)) return { el, workId: id };
    const el = node.closest(this.opts.selector);
    if (!el) return null;
    const workId = this.opts.getWorkId(el);
    return workId ? { el, workId } : null;
  }

  /** The work id `el` resolves to right now (pinned targets keep their id). */
  private currentWorkId(el: Element): string | null {
    const pinned = this.pinned.get(el);
    if (pinned !== undefined) return pinned;
    return el.matches(this.opts.selector) ? this.opts.getWorkId(el) : null;
  }

  /**
   * The single activation gate: real user input only, and the thumbnail must
   * still be in the document and still resolve to the work it showed when
   * hovered (SPA grids recycle nodes under the pointer).
   */
  private activate(target: Element, workId: string, e: MouseEvent | KeyboardEvent): boolean {
    if (!isUserActivation(e, this.opts)) return false;
    if (!target.isConnected || this.currentWorkId(target) !== workId) {
      this.hide();
      this.opts.onMiss?.(workId);
      return false;
    }
    this.opts.onActivate(target, workId, e);
    return true;
  }

  /** Is the pointer event inside the button? Unknown geometry counts as inside. */
  private inside(e: PointerEvent): boolean {
    const r = this.button.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return true;
    return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  }

  /** A press that started anywhere else ends any stale press of ours. */
  private readonly onDocDown = (e: Event): void => {
    if (!this.opts.root.owns(e.target)) this.press = null;
  };

  private readonly onOver = (e: Event): void => {
    if (this.opts.root.owns(e.target)) {
      this.cancelHide();
      return;
    }
    const hit = this.resolve(e.target);
    if (hit) this.show(hit.el, hit.workId);
  };

  private readonly onOut = (e: Event): void => {
    if (!this.target || this.opts.root.owns(e.target)) return;
    const to = (e as PointerEvent).relatedTarget;
    // Closed-root retargeting: moving onto our button reports the host.
    if (this.opts.root.owns(to)) return;
    if (to instanceof Node && this.target.contains(to)) return;
    this.scheduleHide();
  };

  private readonly onMove = (e: Event): void => {
    if (!this.scrollHidden) return;
    this.scrollHidden = false;
    const pe = e as PointerEvent;
    const at = document.elementFromPoint?.(pe.clientX, pe.clientY) ?? pe.target;
    const hit = this.resolve(at);
    if (hit) this.show(hit.el, hit.workId);
  };

  private readonly onScroll = (): void => {
    if (this.button.hidden || this.press) return;
    this.hide();
    this.scrollHidden = true;
  };

  private readonly onKey = (e: KeyboardEvent): void => {
    if (!isUserActivation(e, this.opts) || this.opts.root.isEngaged() || !isPlainShortcut(e)) return;
    if (!this.target || !this.workId) return;
    if (e.key === 'd' || e.key === 'D') {
      e.preventDefault();
      e.stopPropagation();
      this.activate(this.target, this.workId, e);
    } else if (e.key === 'F2' && !this.button.hidden) {
      e.preventDefault();
      this.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      this.button.focus();
    }
  };

  private show(el: Element, workId: string): void {
    this.cancelHide();
    // While pressed the target is frozen (pointer capture normally prevents
    // this; a scroll-driven re-hover must not retarget either).
    if (this.press && !this.press.canceled && el !== this.press.target) return;
    const r = el.getBoundingClientRect();
    const x = Math.max(0, r.left + INSET);
    const y = Math.max(0, r.top + INSET);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (r.bottom < 0 || r.right < 0 || (vw > 0 && r.left > vw) || (vh > 0 && r.top > vh)) return;
    // Hit-test the button's spot: under a sticky header or a page dialog the
    // topmost element is not the thumbnail, so stay hidden.
    const top = document.elementFromPoint?.(x + BTN / 2, y + BTN / 2) ?? null;
    if (top && top !== el && !el.contains(top) && !this.opts.root.owns(top)) {
      this.hide();
      return;
    }
    this.target = el;
    this.workId = workId;
    this.button.style.left = `${x}px`;
    this.button.style.top = `${y}px`;
    this.button.hidden = false;
  }

  hide(): void {
    this.cancelHide();
    if (this.press && !this.press.canceled) return;
    this.target = null;
    this.workId = null;
    this.button.hidden = true;
  }

  private scheduleHide(): void {
    this.cancelHide();
    this.hideTimer = setTimeout(() => this.hide(), this.opts.graceMs ?? 120);
  }

  private cancelHide(): void {
    if (this.hideTimer !== null) clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }
}
