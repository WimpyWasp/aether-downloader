// One closed ShadowRoot on <html> hosts every piece of UI. The host never
// changes page layout, our CSS never leaves the shadow, and a bidirectional
// keyboard firewall keeps typing in our inputs/modals away from page
// shortcuts (and our shortcuts ignore the page's editable fields, util.ts).
import css from './ui.css?inline';
import { h } from './dom.ts';

export interface UiRoot {
  host: HTMLElement;
  shadow: ShadowRoot;
  /** Full-viewport, pointer-events:none container for all widgets. */
  layer: HTMLElement;
  /** Polite aria-live region for status announcements. */
  announce(message: string): void;
  /** True while focus is inside our UI or a modal is open. */
  isEngaged(): boolean;
  /** Modal bookkeeping (modal.ts). */
  pushModal(): void;
  popModal(): void;
  /** True if `node` (possibly retargeted) belongs to our UI. */
  owns(node: EventTarget | null): boolean;
  destroy(): void;
}

const KEY_EVENTS = ['keydown', 'keyup', 'keypress'] as const;

export function createUiRoot(): UiRoot {
  const host = document.createElement('div');
  host.setAttribute('data-aether-root', '');
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = css;
  const layer = h('div', { class: 'layer' });
  const live = h('div', { class: 'sr-only', 'aria-live': 'polite', role: 'status' });
  layer.append(live);
  shadow.append(style, layer);
  document.documentElement.append(host);

  let modals = 0;
  const focusInside = (): boolean => shadow.activeElement !== null;
  const isEngaged = (): boolean => focusInside() || modals > 0;

  // Inside → page: keys typed in our UI bubble out of the shadow to the
  // host; stop them there so document/window shortcut handlers never see them.
  const atHost = (e: Event): void => {
    if (isEngaged()) e.stopPropagation();
  };
  // While a modal is open, keys that escaped our focus (e.g. user clicked the
  // backdrop) must not drive page shortcuts either.
  const atWindow = (e: Event): void => {
    if (modals > 0 && !e.composedPath().includes(host)) e.stopImmediatePropagation();
  };
  for (const t of KEY_EVENTS) {
    host.addEventListener(t, atHost);
    window.addEventListener(t, atWindow, true);
  }

  return {
    host,
    shadow,
    layer,
    announce(message) {
      live.textContent = '';
      // Next frame so repeated identical messages are re-announced.
      setTimeout(() => (live.textContent = message), 30);
    },
    isEngaged,
    pushModal: () => void modals++,
    popModal: () => void (modals = Math.max(0, modals - 1)),
    owns: (node) => node === host || (node instanceof Node && shadow.contains(node)),
    destroy() {
      for (const t of KEY_EVENTS) {
        host.removeEventListener(t, atHost);
        window.removeEventListener(t, atWindow, true);
      }
      host.remove();
    },
  };
}
