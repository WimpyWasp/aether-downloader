// Bottom-center dock: progress HUD stacked above one pill
// `[● daemon status | action]`. The status segment shows daemon state only
// and opens the pairing card. The action segment is the page's download
// button: a synchronous, trusted click (gesture-bound aether://wake), with a
// fixed size so label changes never move or resize the clickable area.
// A known daemon older than MIN_DAEMON adds a "Daemon outdated" link to the
// latest release at the end of the pill.
import { STATE_LABEL, type DaemonClient } from '../daemon/client.ts';
import { isKnownOlder } from '../daemon/semver.ts';
import { MIN_DAEMON } from '../daemon/types.ts';
import { h, isUserActivation, type ActivationOptions } from './dom.ts';
import type { UiRoot } from './root.ts';

export const LATEST_RELEASE_URL = 'https://github.com/WimpyWasp/aether-downloader/releases/latest';

export interface DockAction {
  label: string;
  /** Receives the trusted click event (may wake the daemon in-gesture). */
  onClick: (e: MouseEvent) => void;
  title?: string;
}

export interface DockActionHandle {
  /** Change the label (no-op once disposed or replaced). */
  setLabel(label: string, title?: string): void;
  /** Clears the action only if it is still this one. */
  dispose(): void;
}

export class Dock {
  readonly el: HTMLElement;
  /** The HUD mounts here, above the pill. */
  readonly hudSlot: HTMLElement;
  private readonly status: HTMLButtonElement;
  private readonly statusLabel: HTMLElement;
  private readonly action: HTMLButtonElement;
  private readonly pill: HTMLElement;
  private readonly outdated: HTMLAnchorElement;
  private owner: object | null = null;
  private onAction: ((e: MouseEvent) => void) | null = null;
  private readonly unsubs: Array<() => void>;
  /** A real click reached the action while no route owned it (SPA navigation). */
  onMiss: (() => void) | null = null;

  constructor(
    root: UiRoot,
    private readonly client: DaemonClient,
    onStatusClick: () => void,
    private readonly opts: ActivationOptions = {},
  ) {
    this.statusLabel = h('span', { class: 'dock-label' });
    this.status = h('button', { type: 'button', class: 'dock-status', title: 'aetherd: pair / wake' },
      h('i', { class: 'dock-dot', 'aria-hidden': 'true' }), this.statusLabel);
    this.status.addEventListener('click', () => onStatusClick());
    this.action = h('button', { type: 'button', class: 'dock-action', hidden: true });
    this.action.addEventListener('click', (e) => {
      if (!isUserActivation(e, this.opts)) return;
      if (!this.onAction) {
        this.onMiss?.();
        return;
      }
      this.onAction(e);
    });
    this.hudSlot = h('div', { class: 'dock-hud' });
    this.outdated = h('a', {
      class: 'dock-outdated',
      href: LATEST_RELEASE_URL,
      target: '_blank',
      rel: 'noopener noreferrer',
      title: `aetherd is older than ${MIN_DAEMON}: download the latest release`,
    }, 'Daemon outdated');
    this.pill = h('div', { class: 'dock-pill' }, this.status, this.action);
    this.el = h('div', { class: 'dock' }, this.hudSlot, this.pill);
    root.layer.append(this.el);
    // Version changes arrive through onPairing (the state may not change).
    this.unsubs = [client.onState(() => this.paint()), client.onPairing(() => this.paint())];
    this.paint();
  }

  private paint(): void {
    const s = this.client.state;
    this.status.dataset['state'] = s;
    this.statusLabel.textContent = STATE_LABEL[s];
    this.status.setAttribute('aria-label', `aetherd: ${STATE_LABEL[s]}`);
    // Only in the DOM while shown, so the pill's :last-child rounding holds.
    const old = isKnownOlder(this.client.version, MIN_DAEMON);
    if (old && this.outdated.parentNode !== this.pill) this.pill.append(this.outdated);
    else if (!old && this.outdated.parentNode === this.pill) this.outdated.remove();
  }

  /** True while the "Daemon outdated" link is shown. */
  get outdatedShown(): boolean {
    return this.outdated.parentNode === this.pill;
  }

  get actionLabel(): string | null {
    return this.owner ? this.action.textContent : null;
  }

  setAction(a: DockAction): DockActionHandle {
    const token = {};
    this.owner = token;
    this.onAction = a.onClick;
    const label = (l: string, t = l): void => {
      if (this.owner !== token) return;
      this.action.textContent = `⬇ ${l}`;
      this.action.title = t;
      this.action.setAttribute('aria-label', t);
    };
    label(a.label, a.title);
    this.action.hidden = false;
    return {
      setLabel: label,
      dispose: () => {
        if (this.owner !== token) return;
        this.owner = null;
        this.onAction = null;
        this.action.hidden = true;
        this.action.textContent = '';
      },
    };
  }

  destroy(): void {
    for (const u of this.unsubs) u();
    this.el.remove();
  }
}
