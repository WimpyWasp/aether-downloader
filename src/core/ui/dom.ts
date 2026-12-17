// Minimal element builder for the shadow UI (no framework).
type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>;
type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = String(v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return el;
}

/** Test-only escape hatch shared by every activation surface. */
export interface ActivationOptions {
  /**
   * Accept synthetic (`isTrusted: false`) events. Unit tests opt in;
   * production leaves it false so page scripts can never trigger a download
   * or an aether://wake by dispatching fake clicks or keys.
   */
  allowUntrustedEvents?: boolean;
}

/** May this event start a download / daemon wake? Only real user input may. */
export function isUserActivation(e: Event, opts: ActivationOptions = {}): boolean {
  return e.isTrusted || opts.allowUntrustedEvents === true;
}
