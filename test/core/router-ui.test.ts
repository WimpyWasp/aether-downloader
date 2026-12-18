import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Router, stripLocale, type Route } from '../../src/core/nav/router.ts';
import { BASE_DEFAULTS, SettingsStore } from '../../src/core/settings.ts';
import { HoverButton } from '../../src/core/ui/hover.ts';
import { openModal } from '../../src/core/ui/modal.ts';
import { PreviewEngine, type PreviewAdapter } from '../../src/core/ui/preview.ts';
import { createUiRoot, type UiRoot } from '../../src/core/ui/root.ts';
import { h } from '../../src/core/ui/dom.ts';
import { installGm, type GmStub } from '../helpers/gm.ts';

let gm: GmStub;
let root: UiRoot | null = null;
beforeEach(() => {
  gm = installGm();
});
afterEach(() => {
  root?.destroy();
  root = null;
  gm.uninstall();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('router', () => {
  it.each([
    ['/en/users/1', '/users/1'],
    ['/ja/tags/x/artworks', '/tags/x/artworks'],
    ['/zh-tw/artworks/5', '/artworks/5'],
    ['/ko', '/'],
    ['/users/1', '/users/1'],
    ['/english/users', '/english/users'],
  ])('strips the locale prefix of %s', (input, want) => {
    expect(stripLocale(input)).toBe(want);
  });

  it('mounts on navigation, tears down the previous route and aborts its signal', () => {
    let href = 'https://www.example.net/en/users/1';
    const events: string[] = [];
    const signals: AbortSignal[] = [];
    let notify: () => void = () => {};
    const users: Route<string> = {
      name: 'users',
      match: (p) => /^\/users\/(\d+)$/.exec(p)?.[1] ?? null,
      mount: ({ params, signal }) => {
        events.push(`mount users ${params}`);
        signals.push(signal);
        return () => events.push(`unmount users ${params}`);
      },
    };
    const art: Route<string> = {
      name: 'artwork',
      match: (p) => /^\/artworks\/(\d+)$/.exec(p)?.[1] ?? null,
      mount: ({ params }) => {
        events.push(`mount artwork ${params}`);
        return () => events.push(`unmount artwork ${params}`);
      },
    };
    const r = new Router([users, art], {
      location: () => href,
      subscribe: (cb) => {
        notify = cb;
        return () => {};
      },
    });
    r.start();
    expect(r.current).toBe('users');
    href = 'https://www.example.net/en/artworks/9';
    notify();
    notify(); // same href: no remount
    href = 'https://www.example.net/novels';
    notify();
    expect(events).toEqual(['mount users 1', 'unmount users 1', 'mount artwork 9', 'unmount artwork 9']);
    expect(signals[0]!.aborted).toBe(true);
    expect(r.current).toBeNull();
    r.stop();
  });

  it('tears down an async mount that resolves after navigating away', async () => {
    let href = 'https://www.example.net/a';
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const teardown = vi.fn();
    const slow: Route<true> = {
      name: 'a',
      match: (p) => (p === '/a' ? true : null),
      mount: async ({ isCurrent }) => {
        await gate;
        expect(isCurrent()).toBe(false);
        return teardown;
      },
    };
    const r = new Router([slow], { location: () => href, subscribe: () => () => {} });
    r.start();
    href = 'https://www.example.net/b';
    r.check();
    release();
    await gate;
    await Promise.resolve();
    expect(teardown).toHaveBeenCalledTimes(1);
    r.stop();
  });
});

describe('shadow UI root', () => {
  it('lives in a closed shadow root on <html> with pointer-events:none', () => {
    root = createUiRoot();
    expect(root.host.parentElement).toBe(document.documentElement);
    expect(root.host.shadowRoot).toBeNull(); // closed
    expect(root.shadow.querySelector('style')?.textContent).toContain(':host');
    expect(document.querySelectorAll('style')).toHaveLength(0);
  });

  it('key firewall: page listeners never see keys typed in our modal', () => {
    root = createUiRoot();
    const input = h('input', { type: 'text' });
    const m = openModal(root, { title: 'x', body: [input] });
    const docSpy = vi.fn();
    const winSpy = vi.fn();
    document.addEventListener('keydown', docSpy);
    window.addEventListener('keyup', winSpy);
    input.focus();
    expect(root.shadow.activeElement).toBe(input);
    for (const type of ['keydown', 'keyup', 'keypress']) {
      input.dispatchEvent(new KeyboardEvent(type, { key: 'ArrowRight', bubbles: true, composed: true }));
    }
    expect(docSpy).not.toHaveBeenCalled();
    expect(winSpy).not.toHaveBeenCalled();
    // While the modal is open, keys aimed at the page are held back too.
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(docSpy).not.toHaveBeenCalled();
    m.close();
    // Closed and unfocused: page shortcuts work normally again.
    input.blur();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(docSpy).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', docSpy);
    window.removeEventListener('keyup', winSpy);
  });
});

function grid(): { li: HTMLElement; a: HTMLElement; img: HTMLImageElement; outside: HTMLElement } {
  document.body.innerHTML = `
    <ul id="thumbs"><li data-id="1"><a href="/1"><div class="wrap"><img src="https://s1.example/1.jpg" title="2649x3808 3301 KB png"></div></a><p class="t">caption</p></li></ul>
    <div id="outside">x</div>`;
  return {
    li: document.querySelector('li')!,
    a: document.querySelector('a')!,
    img: document.querySelector('img')!,
    outside: document.querySelector('#outside')!,
  };
}

describe('hover preview', () => {
  const settings = () => ({ ...BASE_DEFAULTS, previewDelay: 0 });

  it('child-to-child transitions inside one thumbnail do not hide the preview', async () => {
    vi.useFakeTimers();
    root = createUiRoot();
    const { li, img, outside } = grid();
    const adapter: PreviewAdapter = {
      selector: '#thumbs > li',
      getWorkId: () => '1',
      getPreviewUrls: () => ['https://s1.example/1.600.jpg'],
      getWorkMeta: () => null,
    };
    const p = new PreviewEngine(root, adapter, settings);
    p.attach();
    img.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(p.state?.thumb).toBe(li);
    const gen = p.currentGeneration;
    // img → caption <p> (same li): mouseout + mouseover, no flicker.
    const caption = li.querySelector('p')!;
    img.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: caption }));
    caption.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: img }));
    expect(p.state?.thumb).toBe(li);
    expect(p.currentGeneration).toBe(gen);
    // Leaving the thumbnail hides it.
    caption.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: outside }));
    expect(p.state).toBeNull();
    p.detach();
  });

  it('reads work metadata synchronously and keeps a bounded per-work page index', async () => {
    vi.useFakeTimers();
    root = createUiRoot();
    const { li } = grid();
    const getWorkMeta = vi.fn(() => ({ width: 2649, height: 3808, fileSize: '3301KB', format: 'png' }));
    const p = new PreviewEngine(root, { selector: '#thumbs > li', getWorkId: () => '1', getPreviewUrls: () => ['u0', 'u1', 'u2'], getWorkMeta }, settings, { allowUntrustedEvents: true });
    p.attach();
    p.show(li);
    expect(getWorkMeta).toHaveReturnedWith(expect.objectContaining({ width: 2649 }));
    const bar = root.shadow.querySelector('.preview-bar')!;
    expect(bar.textContent).toContain('1 / 3');
    expect(bar.textContent).toContain('2649 × 3808');
    expect(bar.textContent).toContain('PNG');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(p.state?.index).toBe(1);
    expect(p.indexRecord.peek('1')).toBe(1);
    // Ignored while typing in a page field.
    const field = document.createElement('input');
    document.body.append(field);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(p.state?.index).toBe(1);
    for (let i = 0; i < 250; i++) p.indexRecord.set(String(i + 100), 1);
    expect(p.indexRecord.size).toBe(200);
    p.detach();
  });

  it('uses the API immediately when a thumbnail has no recognizable quick URL', async () => {
    root = createUiRoot();
    const { li } = grid();
    const p = new PreviewEngine(root, {
      selector: 'li', getWorkId: () => '1', getPreviewUrls: () => [], getWorkMeta: () => null,
      upgradeDelayMs: 350, resolvePreviewUrls: async () => ['cover', 'second'],
    }, settings, { allowUntrustedEvents: true });
    p.attach();
    p.show(li);
    await Promise.resolve();
    const image = root.shadow.querySelector('.preview img')!;
    expect(image.getAttribute('src')).toBe('cover');
    // happy-dom's WheelEvent extends UIEvent and omits mouse coordinates.
    const wheel = () => document.dispatchEvent(Object.assign(
      new WheelEvent('wheel', { deltaY: 1, cancelable: true }), { clientX: 0, clientY: 0 },
    ));
    expect(wheel()).toBe(true);
    image.dispatchEvent(new Event('load'));
    expect(wheel()).toBe(false);
    expect(p.state?.index).toBe(1);
    p.hide();
    expect(wheel()).toBe(true);
    p.detach();
  });

  it('skips optional API requests on brief hovers while loading the quick image immediately', async () => {
    vi.useFakeTimers();
    root = createUiRoot();
    const { li } = grid();
    const resolvePreviewUrls = vi.fn(async () => ['cover', 'second']);
    const p = new PreviewEngine(root, {
      selector: 'li', getWorkId: () => '1', getPreviewUrls: () => ['cover'], getWorkMeta: () => null,
      upgradeDelayMs: 350, resolvePreviewUrls,
    }, settings);
    p.show(li);
    expect(root.shadow.querySelector('.preview img')?.getAttribute('src')).toBe('cover');
    await vi.advanceTimersByTimeAsync(300);
    p.hide();
    await vi.advanceTimersByTimeAsync(500);
    expect(resolvePreviewUrls).not.toHaveBeenCalled();
    p.show(li);
    await vi.advanceTimersByTimeAsync(350);
    expect(resolvePreviewUrls).toHaveBeenCalledTimes(1);
    expect(p.state?.urls).toEqual(['cover', 'second']);
    p.hide();
  });

  it('drops a stale async upgrade after the hover moved on', async () => {
    root = createUiRoot();
    const { li } = grid();
    let resolve!: (u: string[]) => void;
    const p = new PreviewEngine(root, {
      selector: '#thumbs > li',
      getWorkId: () => '1',
      getPreviewUrls: () => ['quick'],
      getWorkMeta: () => null,
      resolvePreviewUrls: () => new Promise((r) => (resolve = r)),
    }, settings);
    p.show(li);
    p.hide();
    resolve(['late-1', 'late-2']);
    await Promise.resolve();
    expect(p.state).toBeNull();
  });
});

describe('floating thumbnail button', () => {
  it('survives the hand-off onto our button (closed-root retargeting) and locks the target on pointerdown', async () => {
    vi.useFakeTimers();
    root = createUiRoot();
    const { li, img, outside } = grid();
    const activate = vi.fn();
    const hb = new HoverButton({ root, allowUntrustedEvents: true, selector: '#thumbs > li', getWorkId: () => '1', onActivate: activate });
    hb.attach();
    img.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    expect(hb.visible).toBe(true);
    expect(hb.current).toBe(li);
    // Pointer moves onto our button: the page sees relatedTarget = host.
    img.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: root.host }));
    await vi.advanceTimersByTimeAsync(200);
    expect(hb.visible).toBe(true);
    hb.button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    hb.button.click();
    expect(activate).toHaveBeenCalledWith(li, '1', expect.any(MouseEvent));
    // Leaving to the page hides after the 120 ms grace.
    img.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: outside }));
    await vi.advanceTimersByTimeAsync(119);
    expect(hb.visible).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(hb.visible).toBe(false);
    // Host thumbnails are never mutated.
    expect(li.querySelector('button')).toBeNull();
    expect((li.querySelector('a') as HTMLElement).style.position).toBe('');
    hb.detach();
  });

  it('rejects page-generated shortcuts and clicks by default', () => {
    root = createUiRoot();
    const { img } = grid();
    const activate = vi.fn();
    const hb = new HoverButton({ root, selector: '#thumbs > li', getWorkId: () => '1', onActivate: activate });
    hb.attach();
    img.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd' }));
    hb.button.click();
    expect(activate).not.toHaveBeenCalled();
    hb.detach();
  });

  it('revalidates recycled thumbnails after pointerdown', () => {
    root = createUiRoot();
    const { li, img } = grid();
    const activate = vi.fn();
    const hb = new HoverButton({ root, allowUntrustedEvents: true, selector: '#thumbs > li', getWorkId: el => el.getAttribute('data-id'), onActivate: activate });
    hb.attach();
    img.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    hb.button.dispatchEvent(new PointerEvent('pointerdown'));
    li.dataset.id = '2';
    hb.button.click();
    expect(activate).not.toHaveBeenCalled();
    expect(hb.visible).toBe(false);
    hb.detach();
  });

  it('keyboard D activates the hovered work; not while typing', () => {
    root = createUiRoot();
    const { img } = grid();
    const activate = vi.fn();
    const hb = new HoverButton({ root, allowUntrustedEvents: true, selector: '#thumbs > li', getWorkId: () => '1', onActivate: activate });
    hb.attach();
    img.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    const field = document.createElement('textarea');
    document.body.append(field);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true }));
    expect(activate).not.toHaveBeenCalled();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd' }));
    expect(activate).toHaveBeenCalledTimes(1);
    hb.detach();
  });
});

describe('settings', () => {
  it('loads synchronously with defaults, clamps values and syncs across tabs', () => {
    gm.store.set('settings', { daemonPort: 99999, maxPages: '3', previewEnabled: false });
    const s = new SettingsStore(BASE_DEFAULTS);
    expect(s.get()).toMatchObject({ daemonPort: 65535, maxPages: 3, previewEnabled: false, daemonToken: '', previewDelay: 400 });
    const seen = vi.fn();
    const unsub = s.subscribe(seen);
    gm.remoteSet('settings', { ...s.get(), maxPages: 7 });
    expect(s.get().maxPages).toBe(7);
    expect(seen).toHaveBeenCalledWith(expect.objectContaining({ maxPages: 7 }), true);
    unsub();
    gm.remoteSet('settings', { ...s.get(), maxPages: 9 });
    expect(s.get().maxPages).toBe(7); // listener removed with the last subscriber
  });
});
