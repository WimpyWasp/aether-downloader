// In-shadow modals: Daemon Pairing & Wake card, Settings (UI prefs + daemon
// folder template with a live /v1/plan dry run), and the Batch Review &
// Confirm dialog that replaces window.confirm (MV3 bug #20).
import type { ActivityLog } from '../activity.ts';
import { STATE_LABEL, type DaemonClient, DaemonError } from '../daemon/client.ts';
import type { PlanResponse, WorkFacts } from '../daemon/types.ts';
import type { SettingsStore, UiSettings } from '../settings.ts';
import { h, isUserActivation, type ActivationOptions } from './dom.ts';
import type { UiRoot } from './root.ts';

export interface ModalHandle {
  el: HTMLElement;
  close(): void;
  closed: Promise<void>;
}

export interface ModalOptions {
  title: string;
  body: Node[];
  actions?: Node[];
  onClose?: () => void;
}

const FOCUSABLE = 'button:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function openModal(root: UiRoot, opts: ModalOptions): ModalHandle {
  const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const titleId = `aether-modal-${Math.random().toString(36).slice(2)}`;
  const modal = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
    h('h2', { id: titleId }, opts.title), ...opts.body,
    h('div', { class: 'modal-actions' }, ...(opts.actions ?? [])));
  const backdrop = h('div', { class: 'backdrop' }, modal);
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  let open = true;
  const close = (): void => {
    if (!open) return;
    open = false;
    backdrop.remove();
    root.popModal();
    opts.onClose?.();
    restore?.focus?.();
    resolveClosed();
  };
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close();
  });
  modal.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Tab') {
      const items = [...modal.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      const active = root.shadow.activeElement;
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });
  root.pushModal();
  root.layer.append(backdrop);
  (modal.querySelector<HTMLElement>('input,select') ?? modal.querySelector<HTMLElement>(FOCUSABLE))?.focus();
  return { el: modal, close, closed };
}

const button = (label: string, onClick: (e: MouseEvent) => void, cls = ''): HTMLButtonElement =>
  h('button', { type: 'button', class: cls, onclick: onClick as EventListener }, label);

/** A button that wakes the daemon or prompts for a secret: real clicks only. */
const gatedButton = (label: string, onClick: (e: MouseEvent) => void, opts: ActivationOptions, cls = ''): HTMLButtonElement =>
  button(label, (e) => {
    if (isUserActivation(e, opts)) onClick(e);
  }, cls);

export const NOT_PAIRED_LABEL = 'Not paired';
export const UNVERIFIED_LABEL = 'Saved (unverified)';
export const VERIFIED_LABEL = 'Verified';
export const REJECTED_LABEL = 'Rejected';

/**
 * Token line: Not paired / Saved (unverified) / Verified / Rejected, plus the
 * daemon version once known. The token itself is never rendered. `toggles`
 * (Wake, Clear Token) are disabled while unpaired.
 */
function pairedStatus(client: DaemonClient, hasToken: () => boolean, toggles: HTMLButtonElement[] = []): { el: HTMLElement; version: HTMLElement; paint: () => void; dispose: () => void } {
  const el = h('span', { class: 'paired-status' });
  const version = h('span', { class: 'daemon-version' });
  const paint = (): void => {
    const paired = hasToken();
    const label = !paired ? NOT_PAIRED_LABEL
      : client.state === 'auth_error' ? REJECTED_LABEL
        : client.identityVerified ? VERIFIED_LABEL : UNVERIFIED_LABEL;
    el.dataset['paired'] = String(paired);
    el.textContent = label;
    version.textContent = client.version ?? '—';
    for (const b of toggles) b.disabled = !paired;
  };
  paint();
  const offState = client.onState(paint);
  const offPairing = client.onPairing(paint);
  return { el, version, paint, dispose: () => {
    offState();
    offPairing();
  } };
}

function statePill(client: DaemonClient): { el: HTMLElement; dispose: () => void } {
  const el = h('span', { class: 'state-pill' });
  const paint = (): void => {
    el.dataset['state'] = client.state;
    el.textContent = STATE_LABEL[client.state];
  };
  paint();
  return { el, dispose: client.onState(paint) };
}

// ─── Pairing & Wake card ────────────────────────────────────────────

export interface PairingCardOptions extends ActivationOptions {
  site: string;
  client: DaemonClient;
  /** Script/manager version line. */
  about?: string;
  hasToken: () => boolean;
  /**
   * "Set Token…": collects the token OUTSIDE the page DOM (window.prompt, a
   * browser-chrome dialog). Called synchronously from the trusted click.
   */
  onSetToken: (e: MouseEvent) => void;
  onClearToken: () => void;
  /** Called synchronously from the Wake click (gesture-bound). */
  onWake: (e: MouseEvent) => void;
}

export function openPairingCard(root: UiRoot, opts: PairingCardOptions): ModalHandle {
  const pill = statePill(opts.client);
  const clearBtn = gatedButton('Clear Token', () => {
    opts.onClearToken();
    status.paint();
  }, opts, 'btn-danger');
  const wakeBtn = gatedButton('Wake', (e) => opts.onWake(e), opts);
  // No token field lives in the page-hosted DOM: only the paired status.
  const status = pairedStatus(opts.client, opts.hasToken, [clearBtn, wakeBtn]);
  const m = openModal(root, {
    title: 'Pair with aetherd',
    body: [
      h('p', {}, 'Daemon: ', pill.el, ' · version ', status.version),
      h('p', {}, 'Token: ', status.el),
      h('p', {}, 'Create a site token on this PC, then click "Set Token…" and paste it into the browser dialog:'),
      h('pre', {}, `& "$env:LOCALAPPDATA\\Aether\\aetherd.exe" token create --site ${opts.site}`),
      h('p', { class: 'hint' }, 'Set a token before clicking "Wake". When asleep, "Wake" launches aetherdw.exe via aether:// (registered by aetherd.exe install).'),
      opts.about ? h('p', { class: 'hint' }, opts.about) : null,
    ].filter((n): n is NonNullable<typeof n> => n !== null),
    actions: [
      clearBtn,
      wakeBtn,
      gatedButton('Set Token…', (e) => {
        opts.onSetToken(e);
        status.paint();
      }, opts, 'btn-primary'),
      button('Close', () => m.close()),
    ],
    onClose: () => {
      pill.dispose();
      status.dispose();
    },
  });
  return m;
}

// ─── Settings ───────────────────────────────────────────────────────

export interface SettingsModalOptions extends ActivationOptions {
  site: string;
  store: SettingsStore;
  client: DaemonClient;
  /** A representative work for the live path preview (null → no preview). */
  sampleWork: () => WorkFacts | null;
  /** Gesture-bound daemon gate (wake.ts runWithDaemon). */
  withDaemon: <T>(task: () => Promise<T>) => Promise<T | undefined>;
  openPairing: () => void;
  hasToken: () => boolean;
  /** "Set Token…" (window.prompt, synchronous from the trusted click). */
  onSetToken: (e: MouseEvent) => void;
  onClearToken: () => void;
  /** The site draws archive badges: show their on/off setting. */
  badges?: boolean;
  /** Recent download clicks and their results (Copy / Clear). */
  activity?: ActivityLog;
}

/** Settings section: the activity log, newest first, with Copy and Clear. */
function activitySection(log: ActivityLog): Node[] {
  const pre = h('pre', { class: 'activity-log', tabindex: '0', 'aria-label': 'Activity log' });
  const status = h('p', { class: 'hint' });
  const paint = (): void => {
    pre.textContent = log.text() || 'No downloads yet.';
  };
  paint();
  const copy = button('Copy', () => {
    const text = log.text();
    const done = (ok: boolean): void => {
      status.textContent = ok ? 'Copied.' : 'Copy failed: select the text above and copy it.';
    };
    try {
      void navigator.clipboard.writeText(text).then(() => done(true), () => done(false));
    } catch {
      done(false);
    }
  });
  const clear = button('Clear', () => {
    log.clear();
    paint();
    status.textContent = 'Cleared.';
  }, 'btn-danger');
  return [
    h('h2', {}, 'Activity log'),
    h('p', { class: 'hint' }, 'Your recent download clicks and what happened to them. It holds no token, titles, tags or page addresses.'),
    pre,
    h('div', { class: 'hud-actions' }, copy, clear),
    status,
  ];
}

type NumKey = 'daemonPort' | 'maxPages' | 'previewDelay' | 'previewMaxHeight' | 'previewMaxWidth';

export function openSettingsModal(root: UiRoot, opts: SettingsModalOptions): ModalHandle {
  const s = opts.store.get();
  const num = (key: NumKey, label: string, min: number, max: number): [HTMLElement, () => [NumKey, number]] => {
    const input = h('input', { type: 'number', min, max, value: s[key] });
    return [h('div', { class: 'field' }, h('label', {}, label), input), () => [key, Number(input.value)]];
  };
  const fields = [
    num('maxPages', 'Batch: listing pages to walk', 1, 50),
    num('previewDelay', 'Preview delay (ms)', 0, 3000),
    num('previewMaxHeight', 'Preview max height (% of viewport)', 20, 100),
    num('previewMaxWidth', 'Preview max width (% of viewport)', 20, 100),
    num('daemonPort', 'Daemon port (127.0.0.1)', 1024, 65535),
  ];
  const previewToggle = h('input', { type: 'checkbox', checked: s.previewEnabled, id: 'aether-preview-enabled' });
  const badgesToggle = opts.badges ? h('input', { type: 'checkbox', checked: s.badgesEnabled, id: 'aether-badges-enabled' }) : null;

  // Daemon-side folder template with a live dry-run preview.
  const pill = statePill(opts.client);
  const clearBtn = gatedButton('Clear Token', () => {
    opts.onClearToken();
    paired.paint();
  }, opts, 'btn-danger');
  const paired = pairedStatus(opts.client, opts.hasToken, [clearBtn]);
  const tplInput = h('input', { type: 'text', spellcheck: 'false', placeholder: 'loading…', disabled: true, 'aria-label': 'Folder template' });
  const tokens = h('p', { class: 'hint' });
  const preview = h('pre', {}, '—');
  const tplStatus = h('p', { class: 'hint' });
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let seq = 0;

  const runPreview = (): void => {
    const work = opts.sampleWork();
    if (!work || opts.client.state !== 'ready') return;
    const mine = ++seq;
    opts.client
      .plan({ works: [work], options: { template: tplInput.value } })
      .then((p: PlanResponse) => {
        if (mine !== seq) return;
        preview.textContent = (p.items ?? []).map((i) => `${i.path}  [${i.status}]`).join('\n') || '—';
        tplStatus.textContent = '';
      })
      .catch((err: unknown) => {
        if (mine !== seq) return;
        preview.textContent = '—';
        tplStatus.textContent = err instanceof DaemonError && err.body ? `${err.code}: ${String(err.body['detail'] ?? '')}` : 'Preview unavailable';
        tplStatus.classList.add('error-text');
      });
  };
  const loadTemplate = (): Promise<void> =>
    opts.client.getTemplates().then((t) => {
      tplInput.disabled = false;
      tplInput.value = t.template.folder;
      tplInput.placeholder = t.default;
      tokens.textContent = `Tokens: ${t.tokens.map((k) => `{${k}}`).join(' ')} · default ${t.default}`;
      runPreview();
    });
  tplInput.addEventListener('input', () => {
    tplStatus.classList.remove('error-text');
    if (debounce !== null) clearTimeout(debounce);
    debounce = setTimeout(runPreview, 350);
  });
  const connectBtn = gatedButton('Connect / Wake', () => {
    if (!opts.client.paired) {
      opts.openPairing();
      return;
    }
    void opts.withDaemon(loadTemplate);
  }, opts);
  if (opts.client.state === 'ready') void loadTemplate().catch(() => undefined);

  const saveTemplate = (reset: boolean): void => {
    void opts.withDaemon(async () => {
      const t = reset ? await opts.client.resetTemplate() : await opts.client.putTemplate(tplInput.value.trim());
      tplInput.value = t.template.folder;
      tplStatus.classList.remove('error-text');
      tplStatus.textContent = t.template.isDefault ? 'Using the default template.' : 'Template saved on the daemon.';
      runPreview();
    }).catch((err: unknown) => {
      tplStatus.classList.add('error-text');
      tplStatus.textContent = err instanceof DaemonError && err.body ? `${err.code}: ${String(err.body['detail'] ?? '')}` : 'Save failed';
    });
  };

  const unsub = opts.store.subscribe((next, remote) => {
    if (!remote) return;
    previewToggle.checked = next.previewEnabled;
    if (badgesToggle) badgesToggle.checked = next.badgesEnabled;
  });

  const m = openModal(root, {
    title: 'AetherDownloader settings',
    body: [
      h('div', { class: 'field row' }, previewToggle, h('label', { for: 'aether-preview-enabled' }, 'Hover preview')),
      ...(badgesToggle ? [h('div', { class: 'field row' }, badgesToggle, h('label', { for: 'aether-badges-enabled' }, 'Mark archived works on thumbnails'))] : []),
      ...fields.map(([el]) => el),
      h('h2', {}, 'Folder template (daemon)'),
      h('p', {}, 'Daemon: ', pill.el, ' ', connectBtn),
      h('p', {}, 'Token: ', paired.el, ' ',
        gatedButton('Set Token…', (e) => {
          opts.onSetToken(e);
          paired.paint();
        }, opts),
        ' ',
        clearBtn),
      h('div', { class: 'field' }, tplInput),
      tokens,
      h('p', { class: 'hint' }, 'Live path preview:'),
      preview,
      tplStatus,
      h('div', { class: 'hud-actions' }, gatedButton('Save template', () => saveTemplate(false), opts), gatedButton('Reset to default', () => saveTemplate(true), opts)),
      ...(opts.activity ? activitySection(opts.activity) : []),
    ],
    actions: [
      button('Pairing…', () => opts.openPairing()),
      button('Cancel', () => m.close()),
      gatedButton('Save', () => {
        const patch: Partial<UiSettings> = { previewEnabled: previewToggle.checked };
        if (badgesToggle) patch.badgesEnabled = badgesToggle.checked;
        for (const [, read] of fields) {
          const [k, v] = read();
          patch[k] = v;
        }
        opts.store.update(patch);
        m.close();
      }, opts, 'btn-primary'),
    ],
    onClose: () => {
      unsub();
      pill.dispose();
      paired.dispose();
      if (debounce !== null) clearTimeout(debounce);
    },
  });
  return m;
}

// ─── Batch review & confirm ─────────────────────────────────────────

export interface ReviewOptions extends ActivationOptions {
  title: string;
  lines: string[];
  /** Daemon dry run of the first works (paths + new/skip/elsewhere). */
  plan?: PlanResponse | null;
  warning?: string;
  confirmLabel?: string;
}

export function openBatchReview(root: UiRoot, opts: ReviewOptions): Promise<boolean> {
  return new Promise((resolve) => {
    let answer = false;
    const body: Node[] = opts.lines.map((l) => h('p', {}, l));
    if (opts.warning) body.push(h('p', { class: 'hint error-text' }, opts.warning));
    if (opts.plan) {
      const items = opts.plan.items ?? [];
      body.push(
        h('p', { class: 'hint' }, `Sample plan (${opts.plan.template}): ${opts.plan.new} new · ${opts.plan.skip} already saved · ${opts.plan.elsewhere} saved elsewhere`),
        h('pre', {}, items.slice(0, 12).map((i) => `${i.path}  [${i.status}]`).join('\n') || '—'),
      );
    }
    const m = openModal(root, {
      title: opts.title,
      body,
      actions: [
        button('Cancel', () => m.close()),
        gatedButton(opts.confirmLabel ?? 'Start', () => {
          answer = true;
          m.close();
        }, opts, 'btn-primary'),
      ],
      onClose: () => resolve(answer),
    });
  });
}
