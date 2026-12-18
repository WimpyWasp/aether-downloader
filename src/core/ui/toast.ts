// Top-right, non-blocking toasts. The dock owns the bottom edge
// (MV3 bug #21: toasts covered the download button).
import { h, isUserActivation } from './dom.ts';
import type { UiRoot } from './root.ts';

export type ToastKind = 'info' | 'success' | 'error' | 'warn';

export interface ToastAction {
  label: string;
  /** Called synchronously from the click (may fire aether://wake). */
  onClick: (e: MouseEvent) => void;
  /** Leave the toast open after the click. */
  keepOpen?: boolean;
}

export interface ToastOptions {
  action?: ToastAction;
  /** 0 = stays until closed (it then gets a × button). */
  timeoutMs?: number;
  /**
   * Adds a "Details" button that expands this text inline (read when
   * clicked, so it shows the latest state) and keeps the toast open.
   */
  details?: () => string;
}

export const MAX_TOASTS = 4;

export class Toaster {
  private readonly stack: HTMLElement;

  constructor(private readonly root: UiRoot) {
    this.stack = h('div', { class: 'toasts' });
    root.layer.append(this.stack);
  }

  show(message: string, kind: ToastKind = 'info', opts: ToastOptions = {}): () => void {
    const el = h('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, h('span', { class: 'toast-msg' }, message));
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const close = (): void => {
      if (closed) return;
      closed = true;
      if (timer !== null) clearTimeout(timer);
      el.classList.add('leaving');
      setTimeout(() => el.remove(), 300);
    };
    const sticky = (): void => {
      // Reading details pins the toast until it is closed.
      if (timer !== null) clearTimeout(timer);
      timer = null;
      el.dataset['sticky'] = '';
    };
    const btn = (label: string, cls: string, fn: (e: MouseEvent) => void, keepOpen = false, aria?: string): HTMLButtonElement =>
      h('button', {
        type: 'button',
        class: cls,
        ...(aria ? { 'aria-label': aria, title: aria } : {}),
        onclick: ((e: MouseEvent) => {
          if (closed || !isUserActivation(e)) return;
          if (!keepOpen) close();
          fn(e);
        }) as EventListener,
      }, label);
    if (opts.action) {
      const { label, onClick, keepOpen } = opts.action;
      el.append(btn(label, 'btn-primary', onClick, keepOpen));
    }
    if (opts.details) {
      const read = opts.details;
      let pre: HTMLElement | null = null;
      el.append(btn('Details', 'toast-details-btn', () => {
        sticky();
        if (pre) {
          pre.remove();
          pre = null;
          return;
        }
        pre = h('pre', { class: 'toast-details' }, read());
        el.append(pre);
      }, true));
    }
    const timeout = opts.timeoutMs ?? (opts.action ? 15_000 : kind === 'error' ? 6000 : 3500);
    if (timeout <= 0) el.dataset['sticky'] = '';
    if (timeout <= 0 || kind === 'error' || opts.details) el.append(btn('×', 'toast-close', () => undefined, false, 'Dismiss'));
    this.stack.append(el);
    this.evict();
    if (timeout > 0) timer = setTimeout(close, timeout);
    if (kind === 'error') this.root.announce(message);
    return close;
  }

  /** Keep at most MAX_TOASTS live toasts: the oldest non-sticky goes first. */
  private evict(): void {
    const live = (): HTMLElement[] => [...this.stack.children].filter((c): c is HTMLElement => c instanceof HTMLElement && !c.classList.contains('leaving'));
    let items = live();
    while (items.length > MAX_TOASTS) {
      const victim = items.find((c) => !('sticky' in c.dataset)) ?? items[0]!;
      victim.remove();
      items = live();
    }
  }
}
