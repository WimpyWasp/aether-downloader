// Per-site UI settings in script-private GM storage, read synchronously at
// startup (fixes MV3 bug #14: no async race before the FAB mounts) and kept
// live across tabs with GM_addValueChangeListener.
//
// Folder templates are NOT stored here: they live on the daemon
// (/v1/settings/templates) so every path is rendered in one place.
import { addValueChangeListener, getValue, removeValueChangeListener, setValue } from './gm.ts';

export const SETTINGS_SCHEMA_VERSION = 1;
export const SETTINGS_KEY = 'settings';
export const DEFAULT_DAEMON_PORT = 17841;

export interface UiSettings {
  schemaVersion: number;
  daemonPort: number;
  /** Site-scoped pairing token. Never rendered back into the page. */
  daemonToken: string;
  /** Listing pages walked by a batch (1 = current page). */
  maxPages: number;
  previewEnabled: boolean;
  previewDelay: number;
  /** Viewport percentages. */
  previewMaxHeight: number;
  previewMaxWidth: number;
  /** "Already archived" thumbnail badges (sites that draw them). */
  badgesEnabled: boolean;
}

export const BASE_DEFAULTS: UiSettings = {
  schemaVersion: SETTINGS_SCHEMA_VERSION,
  daemonPort: DEFAULT_DAEMON_PORT,
  daemonToken: '',
  maxPages: 1,
  previewEnabled: true,
  previewDelay: 400,
  previewMaxHeight: 85,
  previewMaxWidth: 50,
  badgesEnabled: true,
};

function int(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number.parseInt(v, 10) : Number.NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
}

/** Coerce any stored value into a valid settings object (migrations live here). */
export function normalizeSettings(raw: unknown, defaults: UiSettings): UiSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const token = typeof r['daemonToken'] === 'string' ? r['daemonToken'].trim() : defaults.daemonToken;
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    daemonPort: int(r['daemonPort'], defaults.daemonPort, 1024, 65535),
    daemonToken: /^[\x21-\x7e]{0,256}$/.test(token) ? token : '',
    maxPages: int(r['maxPages'], defaults.maxPages, 1, 50),
    previewEnabled: typeof r['previewEnabled'] === 'boolean' ? r['previewEnabled'] : defaults.previewEnabled,
    previewDelay: int(r['previewDelay'], defaults.previewDelay, 0, 3000),
    previewMaxHeight: int(r['previewMaxHeight'], defaults.previewMaxHeight, 20, 100),
    previewMaxWidth: int(r['previewMaxWidth'], defaults.previewMaxWidth, 20, 100),
    badgesEnabled: typeof r['badgesEnabled'] === 'boolean' ? r['badgesEnabled'] : defaults.badgesEnabled,
  };
}

export type SettingsListener = (s: UiSettings, remote: boolean) => void;

export class SettingsStore {
  private current: UiSettings;
  private readonly listeners = new Set<SettingsListener>();
  private listenerId: number | null = null;

  constructor(private readonly defaults: UiSettings = BASE_DEFAULTS) {
    this.current = normalizeSettings(getValue<unknown>(SETTINGS_KEY, null), defaults);
  }

  get(): UiSettings {
    return this.current;
  }

  update(patch: Partial<UiSettings>): UiSettings {
    this.current = normalizeSettings({ ...this.current, ...patch }, this.defaults);
    setValue(SETTINGS_KEY, this.current);
    this.emit(false);
    return this.current;
  }

  /** Subscribe to local and cross-tab changes. The GM listener lives only while someone listens. */
  subscribe(cb: SettingsListener): () => void {
    this.listeners.add(cb);
    if (this.listenerId === null) {
      this.listenerId = addValueChangeListener<unknown>(SETTINGS_KEY, (_k, _old, next, remote) => {
        if (!remote) return;
        this.current = normalizeSettings(next, this.defaults);
        this.emit(true);
      });
    }
    return () => {
      this.listeners.delete(cb);
      if (this.listeners.size === 0 && this.listenerId !== null) {
        removeValueChangeListener(this.listenerId);
        this.listenerId = null;
      }
    };
  }

  private emit(remote: boolean): void {
    for (const cb of [...this.listeners]) {
      try {
        cb(this.current, remote);
      } catch (err) {
        console.error('[Aether] settings listener', err);
      }
    }
  }
}
