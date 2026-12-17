// Fixed bottom-right action button (detail download / batch). Click handlers
// receive the trusted event so they can wake the daemon in-gesture.
import { h, isUserActivation, type ActivationOptions } from './dom.ts';
import type { UiRoot } from './root.ts';

export interface Fab {
  el: HTMLButtonElement;
  setLabel(label: string, title?: string): void;
  setBusy(busy: boolean): void;
  /** Lift above the HUD while it is visible. */
  setRaised(raised: boolean): void;
  destroy(): void;
}

export function createFab(root: UiRoot, label: string, onClick: (e: MouseEvent) => void, title = label, opts: ActivationOptions = {}): Fab {
  const el = h('button', { type: 'button', class: 'fab', title, 'aria-label': title }, '⬇ ', label);
  el.addEventListener('click', (e) => {
    if (!isUserActivation(e, opts) || el.hasAttribute('data-busy')) return;
    onClick(e);
  });
  root.layer.append(el);
  return {
    el,
    setLabel(l, t = l) {
      el.textContent = `⬇ ${l}`;
      el.title = t;
      el.setAttribute('aria-label', t);
    },
    setBusy(busy) {
      el.toggleAttribute('data-busy', busy);
    },
    setRaised(raised) {
      el.classList.toggle('with-hud', raised);
    },
    destroy: () => el.remove(),
  };
}
