// Compact Progress HUD (stacked above the dock pill): discovered · accepted · saved ·
// skipped (already archived) · need browser. "You can close this tab" appears only once the job is sealed; the
// beforeunload prompt is armed only while a collection is still unsealed.
import type { Job } from '../daemon/types.ts';
import { h, isUserActivation, type ActivationOptions } from './dom.ts';
import type { UiRoot } from './root.ts';

export type HudPhase = 'collecting' | 'submitting' | 'sealed' | 'asleep' | 'stopped';

export interface HudModel {
  title: string;
  phase: HudPhase;
  /** Works found by the browser collector so far. */
  discovered: number;
  job: Job | null;
  note?: string;
  /** Collection stopped early (end / cloudflare_challenge / …). */
  stopReason?: string;
  /** Single-work clicks held until the daemon is ready again. */
  pending?: number;
}

/** Every handler gets the trusted click event (Wake & Retry wakes in-gesture). */
export interface HudHandlers {
  pause(e: MouseEvent): void;
  resume(e: MouseEvent): void;
  cancel(e: MouseEvent): void;
  retryMissing(e: MouseEvent): void;
  repair(e: MouseEvent): void;
  wakeRetry(e: MouseEvent): void;
  dismiss(): void;
}

export function isTerminal(job: Job): boolean {
  if (job.canceled || job.status === 'canceled') return true;
  if (job.status !== 'done') return false;
  return true;
}

export class Hud {
  private readonly el: HTMLElement;
  private model: HudModel | null = null;
  private guard = false;
  private readonly onBeforeUnload = (e: BeforeUnloadEvent): string => {
    e.preventDefault();
    e.returnValue = '';
    return '';
  };

  constructor(
    private readonly root: UiRoot,
    private readonly handlers: HudHandlers,
    private readonly onVisibilityChange: (visible: boolean) => void = () => {},
    private readonly opts: ActivationOptions = {},
    parent: HTMLElement = root.layer,
  ) {
    this.el = h('section', { class: 'hud', role: 'region', 'aria-label': 'Aether progress', hidden: true });
    parent.append(this.el);
  }

  get visible(): boolean {
    return !this.el.hidden;
  }

  get current(): HudModel | null {
    return this.model;
  }

  render(model: HudModel): void {
    const prevPhase = this.model?.phase;
    this.model = model;
    const { job } = model;
    const c = job?.counts;
    const discovered = Math.max(model.discovered, job?.discovered ?? 0);
    const accepted = c?.accepted ?? 0;
    const saved = c?.saved ?? 0;
    const skipped = c?.skipped ?? 0;
    const needs = c?.needsBrowser ?? 0;
    const failed = (c?.failed ?? 0) + (c?.unknown ?? 0);
    const done = saved + skipped + needs + failed + (c?.canceled ?? 0);
    const pct = accepted > 0 ? Math.min(100, Math.round((done / accepted) * 100)) : 0;
    const sealed = job?.sealed === true || model.phase === 'sealed';
    const terminal = job ? isTerminal(job) : false;

    const counter = (n: number, label: string): HTMLElement => h('div', {}, h('b', {}, String(n)), h('span', {}, label));
    const title = h('div', { class: 'hud-title' }, h('span', {}, model.title), h('span', {}, job?.paused ? 'Paused' : terminal ? 'Done' : model.phase === 'asleep' ? 'Asleep' : ''));
    const counters = h('div', { class: 'hud-counters' }, counter(discovered, 'discovered'), counter(accepted, 'accepted'), counter(saved, 'saved'), counter(skipped, 'skipped'), counter(needs, 'need browser'));
    const bar = h('div', { class: 'hud-bar' }, h('i', { style: `width:${pct}%` }));

    const notes: HTMLElement[] = [];
    if (model.phase === 'asleep') notes.push(h('div', { class: 'hud-note warn' }, 'Daemon asleep — accepted work is safe; wake it to continue.'));
    if (model.pending) notes.push(h('div', { class: 'hud-note warn' }, `${model.pending} download${model.pending === 1 ? '' : 's'} waiting for the daemon (dropped after 10 min or on re-pair).`));
    else if (sealed) {
      notes.push(h('div', { class: 'hud-note ok' }, 'You can close this tab.'));
      if (needs > 0) notes.push(h('div', { class: 'hud-note warn' }, `${needs} file${needs === 1 ? '' : 's'} need the browser to repair.`));
    } else if (model.phase === 'collecting' || model.phase === 'submitting') {
      notes.push(h('div', { class: 'hud-note' }, 'Collecting — keep this tab open until it is sealed.'));
    }
    if (failed > 0) notes.push(h('div', { class: 'hud-note warn' }, `${failed} failed`));
    if (model.stopReason) notes.push(h('div', { class: 'hud-note' }, `Stopped: ${model.stopReason.replace(/_/g, ' ')}`));
    if (model.note) notes.push(h('div', { class: 'hud-note' }, model.note));

    const btn = (label: string, fn: (e: MouseEvent) => void, cls = ''): HTMLButtonElement =>
      h('button', {
        type: 'button',
        class: cls,
        // Pause / Cancel / Wake & Retry act on the daemon: real clicks only.
        onclick: ((e: MouseEvent) => {
          if (isUserActivation(e, this.opts)) fn(e);
        }) as EventListener,
      }, label);
    const actions = h('div', { class: 'hud-actions' });
    if (model.phase === 'asleep') actions.append(btn('Daemon asleep — Wake & Retry', this.handlers.wakeRetry, 'btn-primary'));
    else if (job && !terminal) {
      actions.append(job.paused ? btn('Resume', this.handlers.resume) : btn('Pause', this.handlers.pause));
      actions.append(btn('Cancel', this.handlers.cancel, 'btn-danger'));
    }
    if (job && model.phase !== 'asleep') {
      if ((c?.failed ?? 0) + (c?.canceled ?? 0) > 0 && (terminal || job.paused)) actions.append(btn('Retry missing', this.handlers.retryMissing));
      if (needs > 0) actions.append(btn('Repair', this.handlers.repair));
    }
    if (terminal || model.phase === 'stopped' || model.phase === 'asleep') actions.append(btn('Close', () => this.handlers.dismiss()));

    this.el.replaceChildren(title, counters, bar, ...notes, actions);
    const wasHidden = this.el.hidden;
    this.el.hidden = false;
    if (wasHidden) this.onVisibilityChange(true);
    this.setUnloadGuard((model.phase === 'collecting' || model.phase === 'submitting') && !sealed);
    if (sealed && prevPhase !== 'sealed' && model.phase === 'sealed') this.root.announce('Collection sealed. You can close this tab.');
  }

  hide(): void {
    this.model = null;
    this.setUnloadGuard(false);
    if (!this.el.hidden) {
      this.el.hidden = true;
      this.onVisibilityChange(false);
    }
  }

  /** beforeunload prompt — ONLY while a collection is still unsealed. */
  setUnloadGuard(active: boolean): void {
    if (active === this.guard) return;
    this.guard = active;
    if (active) window.addEventListener('beforeunload', this.onBeforeUnload);
    else window.removeEventListener('beforeunload', this.onBeforeUnload);
  }

  get unloadGuarded(): boolean {
    return this.guard;
  }

  destroy(): void {
    this.hide();
    this.el.remove();
  }
}
