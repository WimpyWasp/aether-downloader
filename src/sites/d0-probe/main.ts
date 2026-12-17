// D0 spike probe (verdict §5): run on www.zerochan.net and www.pixiv.net in
// Windows Chrome and Firefox. Open from the Tampermonkey menu → "D0 probe".
//
// Checks:
//   1. Loopback GM_xmlhttpRequest to 127.0.0.1 (@connect 127.0.0.1,
//      anonymous, redirect:'error'): status, latency, raw headers, body.
//   2. Unauthenticated ping must be an empty 401 with no Server header.
//   3. Connection-refused latency on an unused port (Windows SYN retry).
//   4. aether://wake gesture variants, each followed by a 150 ms ping loop
//      (10 s budget) that records time-to-listening and time-to-ready:
//        A  synthetic .click() on an anchor in our closed ShadowRoot (production)
//        B  the user clicks a real, visible aether://wake link directly
//        C  synthetic .click() AFTER an awaited ping (does activation survive?)
import { getScriptInfo, getValue, gmRequest, GmRequestError, registerMenuCommand, setValue, type GmResponse } from '../../core/gm.ts';
import { h, isUserActivation } from '../../core/ui/dom.ts';
import { createUiRoot, type UiRoot } from '../../core/ui/root.ts';

const WAKE = 'aether://wake';

interface Probe {
  at: string;
  test: string;
  ok: boolean;
  ms: number;
  [k: string]: unknown;
}

function ms(start: number): number {
  return Math.round(performance.now() - start);
}

function openPanel(root: UiRoot): void {
  if (root.layer.querySelector('[data-probe]')) return;
  const results: Probe[] = [];
  const port = h('input', { type: 'number', value: getValue<number>('probe:port', 17841), 'aria-label': 'Port' });
  const tok = (): string => getValue<string>('probe:token', '');
  const status = h('span', {}, tok() ? 'Token saved' : 'No token');
  const out = h('pre', {}, '');
  const info = getScriptInfo();
  const env = { origin: location.origin, ua: navigator.userAgent, handler: info.handler, handlerVersion: info.handlerVersion, script: info.version };

  const base = (p = Number(port.value)): string => {
    setValue('probe:port', Number(port.value));
    return `http://127.0.0.1:${p}`;
  };
  const record = (p: { test: string; ok: boolean; ms: number; [k: string]: unknown }): void => {
    results.push({ ...p, at: new Date().toISOString() });
    out.textContent = JSON.stringify({ env, results }, null, 2);
  };
  const shape = (r: GmResponse): Record<string, unknown> => ({ status: r.status, finalUrl: r.finalUrl, headers: r.headers, body: r.text.slice(0, 400) });
  const call = async (test: string, url: string, headers: Record<string, string>, timeoutMs = 1500): Promise<GmResponse | null> => {
    const t = performance.now();
    try {
      const r = await gmRequest({ method: 'GET', url, headers, timeoutMs });
      record({ test, ok: true, ms: ms(t), ...shape(r) });
      return r;
    } catch (err) {
      record({ test, ok: false, ms: ms(t), error: err instanceof GmRequestError ? err.kind : String(err) });
      return null;
    }
  };

  const wakeLoop = async (variant: string, t0: number): Promise<void> => {
    let listening = -1;
    let starting = 0;
    const deadline = t0 + 10_000;
    while (performance.now() < deadline) {
      try {
        const r = await gmRequest({ method: 'GET', url: `${base()}/v1/ping`, headers: { 'X-Aether-Token': tok() }, timeoutMs: 1500 });
        if (listening < 0) listening = ms(t0);
        if (r.status === 200 && (JSON.parse(r.text) as { ready?: boolean }).ready) {
          record({ test: `wake ${variant}`, ok: true, ms: ms(t0), listeningMs: listening, startingPolls: starting });
          return;
        }
        starting++;
        if (r.status === 401) {
          record({ test: `wake ${variant}`, ok: false, ms: ms(t0), error: '401 token rejected' });
          return;
        }
      } catch {
        /* refused: still launching */
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    record({ test: `wake ${variant}`, ok: false, ms: ms(t0), listeningMs: listening, error: 'not ready within 10 s' });
  };

  const shadowAnchor = (): HTMLAnchorElement => {
    let a = root.shadow.querySelector<HTMLAnchorElement>('a[data-probe-wake]');
    if (!a) {
      a = h('a', { href: WAKE, 'data-probe-wake': '', hidden: true });
      root.shadow.append(a);
    }
    return a;
  };

  const btn = (label: string, fn: (e: MouseEvent) => void): HTMLButtonElement => h('button', { type: 'button', onclick: ((e: MouseEvent) => { if (isUserActivation(e)) fn(e); }) as EventListener }, label);
  const visibleWake = h('a', { href: WAKE, class: 'btn' }, 'B: click this aether://wake link');
  visibleWake.addEventListener('click', (e) => {
    if (!isUserActivation(e)) return e.preventDefault();
    void wakeLoop('B (direct user click)', performance.now());
  });

  const panel = h(
    'div',
    { class: 'modal', 'data-probe': '', style: 'position:fixed;left:16px;bottom:16px;pointer-events:auto;width:min(560px,calc(100vw - 32px))' },
    h('h2', {}, 'Aether D0 probe'),
    h('div', { class: 'field row' }, h('label', {}, 'Port'), port, status,
      btn('Set Token…', () => {
        const value = window.prompt('Paste the aetherd site token for this probe')?.trim();
        if (!value) return;
        setValue('probe:token', value);
        status.textContent = 'Token saved';
      }),
      btn('Clear Token', () => {
        setValue('probe:token', '');
        status.textContent = 'No token';
      }),
    ),
    h('div', { class: 'hud-actions' },
      btn('1. Ping (token)', () => void call('ping', `${base()}/v1/ping`, { 'X-Aether-Token': tok() })),
      btn('2. Ping (no token → 401)', () => void call('ping-unauth', `${base()}/v1/ping`, {})),
      btn('3. Refused-port latency', () => void call('refused', base(Number(port.value) + 1) + '/v1/ping', {}, 5000)),
      btn('Capabilities', () => void call('capabilities', `${base()}/v1/capabilities`, { 'X-Aether-Token': tok() }, 5000)),
    ),
    h('div', { class: 'hud-actions' },
      btn('A: shadow anchor .click()', () => {
        const t0 = performance.now();
        shadowAnchor().click(); // synchronous, inside the gesture
        void wakeLoop('A (shadow anchor)', t0);
      }),
      visibleWake,
      btn('C: .click() after await', () => {
        void (async () => {
          await call('ping-before-C', `${base()}/v1/ping`, { 'X-Aether-Token': tok() });
          const t0 = performance.now();
          shadowAnchor().click(); // activation may have expired: that is the test
          await wakeLoop('C (after await)', t0);
        })();
      }),
    ),
    h('div', { class: 'hud-actions' },
      btn('Copy results', () => void navigator.clipboard?.writeText(out.textContent ?? '')),
      btn('Close', () => panel.remove()),
    ),
    out,
  );
  out.textContent = JSON.stringify({ env, results }, null, 2);
  root.layer.append(panel);
}

let root: UiRoot | null = null;
registerMenuCommand('D0 probe', () => {
  root ??= createUiRoot();
  openPanel(root);
});
