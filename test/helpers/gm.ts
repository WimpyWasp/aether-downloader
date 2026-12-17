// In-memory Tampermonkey stand-ins for unit tests. Installed on globalThis so
// src/core/gm.ts resolves the bare GM_* identifiers exactly like in a sandbox.
import { vi } from 'vitest';

type Listener = (name: string, oldValue: unknown, newValue: unknown, remote: boolean) => void;

export interface GmStub {
  store: Map<string, unknown>;
  xhr: ReturnType<typeof vi.fn>;
  menu: ReturnType<typeof vi.fn>;
  /** Simulate a write from another tab. */
  remoteSet(key: string, value: unknown): void;
  uninstall(): void;
}

const NAMES = ['GM_getValue', 'GM_setValue', 'GM_addValueChangeListener', 'GM_removeValueChangeListener', 'GM_registerMenuCommand', 'GM_info', 'GM_xmlhttpRequest'];

export function installGm(): GmStub {
  const g = globalThis as Record<string, unknown>;
  const store = new Map<string, unknown>();
  const listeners = new Map<number, { key: string; cb: Listener }>();
  let nextId = 1;
  const notify = (key: string, oldV: unknown, newV: unknown, remote: boolean): void => {
    for (const l of listeners.values()) if (l.key === key) l.cb(key, oldV, newV, remote);
  };
  const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
  g['GM_getValue'] = (k: string, d: unknown) => (store.has(k) ? clone(store.get(k)) : d);
  g['GM_setValue'] = (k: string, v: unknown) => {
    const old = store.get(k);
    store.set(k, clone(v));
    notify(k, old, v, false);
  };
  g['GM_addValueChangeListener'] = (key: string, cb: Listener) => {
    const id = nextId++;
    listeners.set(id, { key, cb });
    return id;
  };
  g['GM_removeValueChangeListener'] = (id: number) => listeners.delete(id);
  const menu = vi.fn();
  g['GM_registerMenuCommand'] = menu;
  g['GM_info'] = { script: { version: '1.0.0' }, scriptHandler: 'Tampermonkey', version: '5.4' };
  const xhr = vi.fn();
  g['GM_xmlhttpRequest'] = xhr;
  return {
    store,
    xhr,
    menu,
    remoteSet(key, value) {
      const old = store.get(key);
      store.set(key, clone(value));
      notify(key, old, value, true);
    },
    uninstall() {
      for (const n of NAMES) delete g[n];
    },
  };
}
