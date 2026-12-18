// Top-right, non-blocking toasts. The dock owns the bottom edge
// (MV3 bug #21: toasts covered the download button).
import { h, isUserActivation } from './dom.ts';
import type { UiRoot } from './root.ts';

export type ToastKind = 'info' | 'success' | 'error' | 'warn';

export interface ToastAction {
  label: string;
  /** Called synchronously from the click (may fire aether://wake). */
  onClick: (e: MouseEvent) => void;
}

export class Toaster {
  private readonly stack: HTMLElement;

  constructor(private readonly root: UiRoot) {
    this.stack = h('div', { class: 'toasts' });
    root.layer.append(this.stack);
  }

  show(message: string, kind: ToastKind = 'info', opts: { action?: ToastAction; timeoutMs?: number } = {}): () => void {
    const el = h('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, h('span', {}, message));
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      el.classList.add('leaving');
      setTimeout(() => el.remove(), 300);
    };
    if (opts.action) {
      const { label, onClick } = opts.action;
      el.append(
        h('button', {
          type: 'button',
          class: 'btn-primary',
          onclick: ((e: MouseEvent) => {
            if (closed || !isUserActivation(e)) return;
            close();
            onClick(e);
          }) as EventListener,
        }, label),
      );
    }
    this.stack.append(el);
    while (this.stack.children.length > 4) this.stack.firstElementChild?.remove();
    const timeout = opts.timeoutMs ?? (opts.action ? 15_000 : kind === 'error' ? 6000 : 3500);
    if (timeout > 0) setTimeout(close, timeout);
    if (kind === 'error') this.root.announce(message);
    return close;
  }
}
