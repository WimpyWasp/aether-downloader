/// <reference types="node" />
// Release gates on the BUILT userscripts (dist-userscripts/). The suite
// rebuilds first so it always checks the current sources; set
// AETHER_SKIP_BUILD=1 to test an existing build.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { Browser } from 'happy-dom';
import { beforeAll, describe, expect, it } from 'vitest';
import { analyzeBundle, parseHeader } from '../tools/userscript-tools.js';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist-userscripts');

interface Script {
  id: string;
  site: 'zerochan' | 'pixiv' | null;
  url: string;
  fixture: string;
}

const FIXTURE_HEAD = `<style>h1{color:rgb(10,20,30);margin:7px} button{padding:3px} .static{color:red}</style>`;
const SCRIPTS: Script[] = [
  {
    id: 'aether-zerochan',
    site: 'zerochan',
    url: 'https://www.zerochan.net/Hatsune+Miku',
    fixture: `<html><head>${FIXTURE_HEAD}</head><body><h1>Hatsune Miku</h1><button id="host-btn">Page button</button>
      <nav class="breadcrumbs"><a href="/">Z</a><a href="/Hatsune+Miku">Hatsune Miku</a></nav>
      <ul id="thumbs"><li data-id="3912345"><a href="/3912345"><img id="host-img" src="https://s1.zerochan.net/Hatsune.Miku.240.3912345.jpg" title="2649x3808 3301 KB png"></a></li></ul></body></html>`,
  },
  {
    id: 'aether-pixiv',
    site: 'pixiv',
    url: 'https://www.pixiv.net/en/users/5/artworks',
    fixture: `<html><head>${FIXTURE_HEAD}</head><body><h1>artist</h1><button id="host-btn">Follow</button>
      <main><section><ul><li><a href="/en/artworks/111"><img id="host-img" src="https://i.pximg.net/c/250x250_80_a2/img-master/img/2024/01/02/03/04/05/111_p0_square1200.jpg"></a></li></ul></section></main></body></html>`,
  },
  {
    id: 'aether-d0-probe',
    site: null,
    url: 'https://www.zerochan.net/',
    fixture: `<html><head>${FIXTURE_HEAD}</head><body><h1>x</h1><button id="host-btn">b</button><img id="host-img" src="x.png"></body></html>`,
  },
];

const read = (f: string): string => readFileSync(join(DIST, f), 'utf8');

beforeAll(() => {
  if (process.env['AETHER_SKIP_BUILD'] && existsSync(join(DIST, 'aether-pixiv.user.js'))) return;
  execFileSync(process.execPath, [join(ROOT, 'build-userscripts.js')], { cwd: ROOT, stdio: 'pipe' });
}, 120_000);

describe.each(SCRIPTS)('$id', (s) => {
  const user = (): string => read(`${s.id}.user.js`);
  const headerEntries = (): Array<{ key: string; value: string }> => parseHeader(user()).entries;
  const values = (key: string): string[] => headerEntries().filter((e) => e.key === key).map((e) => e.value);

  it('starts with the header; .meta.js is the leading header byte-for-byte', () => {
    const text = user();
    expect(text.startsWith('// ==UserScript==\n')).toBe(true);
    if (s.site) {
      const meta = read(`${s.id}.meta.js`);
      expect(text.startsWith(meta)).toBe(true);
      expect(meta).toBe(parseHeader(text).header);
      expect(values('updateURL')).toEqual([`https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/${s.id}.meta.js`]);
      expect(values('downloadURL')).toEqual([`https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts/${s.id}.user.js`]);
      const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
      expect(values('version')).toEqual([pkg.version]); // package.json is the version source
    }
  });

  it('@grant matches the bundle AST both ways', () => {
    const declared = new Set(values('grant'));
    const { grants } = analyzeBundle(user().slice(parseHeader(user()).header.length));
    expect([...grants].filter((g) => !declared.has(g))).toEqual([]); // used but not granted
    expect([...declared].filter((g) => !grants.has(g))).toEqual([]); // granted but unused
  });

  it('forbids GM_download, extension APIs, @require and CDN @connect', () => {
    const text = user();
    const body = text.slice(parseHeader(text).header.length);
    const { extensionApis } = analyzeBundle(body);
    expect(text).not.toMatch(/GM_download|GM\.download/);
    expect([...extensionApis]).toEqual([]);
    expect(values('require')).toEqual([]);
    expect(values('resource')).toEqual([]);
    expect(values('connect')).toEqual(['127.0.0.1']);
    expect(values('connect').some((c) => /pximg\.net|zerochan\.net/.test(c))).toBe(false);
    expect(values('noframes')).toHaveLength(1);
    expect(values('sandbox')).toEqual(['DOM']);
    expect(values('run-at')).toEqual(['document-idle']);
  });

  it('contains no unrelated site strings in the bundle body', () => {
    const other = !s.site ? /pixiv|pximg|zerochan/i : s.site === 'zerochan' ? /pixiv|pximg/i : /zerochan/i;
    const { literals } = analyzeBundle(user().slice(parseHeader(user()).header.length));
    expect(literals.filter((l) => other.test(l))).toEqual([]);
  });

  it('runs in a fixture page without leaking styles into it', async () => {
    const browser = new Browser({ settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, navigation: { disableChildPageNavigation: true } } });
    try {
      const page = browser.newPage();
      page.url = s.url;
      page.content = s.fixture;
      const win = page.mainFrame.window as unknown as Window & Record<string, unknown>;
      const doc = win.document;
      // Fake ONLY the declared grants; anything else is a ReferenceError.
      const store = new Map<string, unknown>();
      const fakes: Record<string, unknown> = {
        GM_getValue: (k: string, d: unknown) => (store.has(k) ? store.get(k) : d),
        GM_setValue: (k: string, v: unknown) => void store.set(k, v),
        GM_addValueChangeListener: () => 1,
        GM_removeValueChangeListener: () => {},
        GM_registerMenuCommand: () => 1,
        GM_info: { script: { version: '1.0.0' }, scriptHandler: 'Tampermonkey', version: '5.4' },
        GM_xmlhttpRequest: (d: { onerror?: () => void }) => {
          setTimeout(() => d.onerror?.(), 0);
          return { abort() {} };
        },
      };
      for (const g of values('grant')) if (g in fakes) win[g] = fakes[g];

      const probe = ['h1', '#host-btn', '#host-img'].map((sel) => doc.querySelector(sel)!);
      const props = ['color', 'margin-top', 'padding-top', 'display', 'position', 'font-size', 'box-sizing', 'background-color', 'line-height'];
      const snapshot = (): string[][] => probe.map((el) => props.map((p) => win.getComputedStyle(el).getPropertyValue(p)));
      const before = { sheets: doc.styleSheets.length, styles: doc.querySelectorAll('style').length, computed: snapshot(), buttons: doc.querySelectorAll('button').length };
      const errors: string[] = [];
      win.addEventListener('error', (e) => errors.push(String((e as ErrorEvent).message)));

      page.evaluate(user());
      await page.waitUntilComplete();
      // Exercise the hover path too.
      doc.querySelector('#host-img')!.dispatchEvent(new (win as unknown as typeof globalThis).PointerEvent('pointerover', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));

      expect(errors).toEqual([]);
      expect(doc.styleSheets.length).toBe(before.sheets);
      expect(doc.querySelectorAll('style').length).toBe(before.styles);
      expect(snapshot()).toEqual(before.computed);
      expect(doc.querySelectorAll('button').length).toBe(before.buttons);
      expect(probe.map((el) => el.getAttribute('style'))).toEqual([null, null, null]);
      const hosts = doc.querySelectorAll('[data-aether-root]');
      if (s.site) {
        expect(hosts).toHaveLength(1);
        expect(hosts[0]!.parentElement).toBe(doc.documentElement);
        expect((hosts[0] as HTMLElement).shadowRoot).toBeNull(); // closed
      } else {
        expect(hosts).toHaveLength(0); // probe UI only opens from the menu
      }
    } finally {
      await browser.close();
    }
  });
});

describe('source boundaries', () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
    });
  const code = (p: string): string =>
    readFileSync(p, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  const imports = (p: string): string[] => [...readFileSync(p, 'utf8').matchAll(/^\s*import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]!);
  const SRC = join(ROOT, 'src');

  it('src/core never imports src/sites', () => {
    for (const f of files(join(SRC, 'core'))) {
      for (const i of imports(f)) expect(resolve(f, '..', i), relative(ROOT, f)).not.toContain(join(SRC, 'sites'));
    }
  });

  it('site scripts never import each other', () => {
    for (const site of ['zerochan', 'pixiv', 'd0-probe']) {
      for (const f of files(join(SRC, 'sites', site))) {
        for (const i of imports(f)) {
          const target = resolve(f, '..', i);
          if (target.startsWith(join(SRC, 'sites'))) expect(target.startsWith(join(SRC, 'sites', site)), `${relative(ROOT, f)} → ${i}`).toBe(true);
        }
      }
    }
  });

  it('only src/core/gm.ts touches GM_* or @types/tampermonkey', () => {
    for (const f of [...files(join(SRC, 'core')), ...files(join(SRC, 'sites'))]) {
      // gm.ts is the port; meta.ts files are header descriptors (grant names as data).
      if (f.endsWith(join('core', 'gm.ts')) || f.endsWith('meta.ts')) continue;
      expect(code(f), relative(ROOT, f)).not.toMatch(/\bGM_\w+|\bGM\.\w+|tampermonkey|unsafeWindow/);
    }
  });
});
