// Userscript builder (Track B). Stages alongside the legacy MV3 build.js.
//
// For each site descriptor (src/sites/*/meta.ts):
//   1. Vite 6 builds the entry as ONE unminified IIFE in memory (write:false,
//      inlineDynamicImports) — any emitted asset fails the build.
//   2. The header block is rendered ONCE from the descriptor, written to
//      <id>.meta.js and prepended byte-for-byte to the IIFE as <id>.user.js.
//   3. The two-way @grant gate runs on the bundle AST (fail fast; the same
//      check runs again in test/bundle.test.ts).
//
// Usage: node build-userscripts.js [--watch]
import { build } from 'vite';
import { resolve } from 'node:path';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, watch as watchFs } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { analyzeBundle, renderHeader } from './tools/userscript-tools.js';

const ROOT = import.meta.dirname;
const OUT = resolve(ROOT, 'dist-userscripts');
const SITES = ['zerochan', 'pixiv', 'd0-probe'];

// package.json `version` is the single version source for the released
// scripts (those on the update channel, i.e. with an updateURL): it overrides
// `version` in their meta.ts. Read per build so --watch sees edits.
function packageVersion() {
  return JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).version;
}

async function loadDescriptor(site) {
  // Cache-bust so --watch picks up version/header edits.
  const url = pathToFileURL(resolve(ROOT, `src/sites/${site}/meta.ts`)).href + `?t=${Date.now()}`;
  const mod = await import(url);
  return mod.meta;
}

async function bundle(entry) {
  const result = await build({
    configFile: false,
    logLevel: 'warn',
    publicDir: false,
    build: {
      write: false,
      minify: false,
      target: 'es2022',
      sourcemap: false,
      cssCodeSplit: false,
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      modulePreload: false,
      rollupOptions: {
        input: resolve(ROOT, entry),
        output: { format: 'iife', inlineDynamicImports: true, entryFileNames: 'bundle.js' },
      },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) => r.output);
  const assets = outputs.filter((o) => o.type === 'asset');
  if (assets.length) throw new Error(`${entry}: external assets emitted: ${assets.map((a) => a.fileName).join(', ')}`);
  const chunks = outputs.filter((o) => o.type === 'chunk');
  if (chunks.length !== 1) throw new Error(`${entry}: expected exactly one chunk, got ${chunks.length}`);
  return chunks[0].code;
}

function grantGate(id, declared, code) {
  const { grants, extensionApis } = analyzeBundle(code);
  const decl = new Set(declared);
  const undeclared = [...grants].filter((g) => !decl.has(g));
  const unused = [...decl].filter((g) => !grants.has(g));
  if (undeclared.length || unused.length || extensionApis.size) {
    throw new Error(
      `${id}: grant gate failed — undeclared: [${undeclared}] unused: [${unused}] extension APIs: [${[...extensionApis]}]`,
    );
  }
}

async function main() {
  if (existsSync(OUT)) rmSync(OUT, { recursive: true });
  mkdirSync(OUT, { recursive: true });
  console.log('Building userscripts...');
  const version = packageVersion();
  for (const site of SITES) {
    const loaded = await loadDescriptor(site);
    const d = loaded.updateURL ? { ...loaded, version } : loaded;
    const header = renderHeader(d);
    const code = await bundle(d.entry);
    grantGate(d.id, d.grant, code);
    if (d.updateURL) writeFileSync(resolve(OUT, `${d.id}.meta.js`), header);
    writeFileSync(resolve(OUT, `${d.id}.user.js`), header + '\n' + code);
    console.log(`  → ${d.id}.user.js v${d.version} (${(code.length / 1024).toFixed(1)} KB)${d.updateURL ? ` + ${d.id}.meta.js` : ''}`);
  }
  console.log('✓ Userscripts built (dist-userscripts/)');
}

const isWatch = process.argv.includes('--watch');

async function run() {
  await main();
  if (!isWatch) return;
  console.log('\nWatching src/core and src/sites (Ctrl+C to stop)...');
  let timer = null;
  let running = false;
  let queued = false;
  const rebuild = async () => {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    try {
      await main();
    } catch (err) {
      console.error('Rebuild failed:', err.message ?? err);
    }
    running = false;
    if (queued) {
      queued = false;
      void rebuild();
    }
  };
  for (const dir of ['src/core', 'src/sites']) {
    watchFs(resolve(ROOT, dir), { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(rebuild, 150);
    });
  }
}

run().catch((err) => {
  console.error('Userscript build failed:', err.message ?? err);
  process.exit(1);
});
