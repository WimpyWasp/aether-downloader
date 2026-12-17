// Shared helpers for build-userscripts.js and test/bundle.test.ts: header
// rendering/parsing and the Acorn AST analysis behind the bundle gates.
import { parse } from 'acorn';

const OPEN = '// ==UserScript==';
const CLOSE = '// ==/UserScript==';
const PAD = 13; // `// @` + key padded to a fixed column

function line(key, value) {
  return `// @${key.padEnd(PAD - 1)}${value}`.trimEnd();
}

/**
 * Render a ScriptDescriptor into its exact header block (ends with "\n").
 * @param {import('../src/core/meta.ts').ScriptDescriptor} d
 * @returns {string}
 */
export function renderHeader(d) {
  const out = [OPEN, line('name', d.name), line('namespace', d.namespace), line('version', d.version)];
  out.push(line('description', d.description));
  for (const m of d.match) out.push(line('match', m));
  for (const c of d.connect) out.push(line('connect', c));
  for (const g of d.grant) out.push(line('grant', g));
  out.push(line('run-at', d.runAt));
  if (d.noframes) out.push('// @noframes');
  if (d.sandbox) out.push(line('sandbox', d.sandbox));
  if (d.updateURL) out.push(line('updateURL', d.updateURL));
  if (d.downloadURL) out.push(line('downloadURL', d.downloadURL));
  if (d.supportURL) out.push(line('supportURL', d.supportURL));
  out.push(CLOSE);
  return out.join('\n') + '\n';
}

/**
 * Parse the leading header of a userscript.
 * @param {string} text
 * @returns {{ header: string, entries: Array<{ key: string, value: string }> }}
 */
export function parseHeader(text) {
  if (!text.startsWith(OPEN)) throw new Error('userscript must start with ' + OPEN);
  const end = text.indexOf(CLOSE);
  if (end < 0) throw new Error('missing ' + CLOSE);
  const header = text.slice(0, end + CLOSE.length + 1);
  const entries = [];
  for (const l of header.split('\n')) {
    const m = /^\/\/ @(\S+)(?:\s+(.*))?$/.exec(l);
    if (m) entries.push({ key: m[1], value: (m[2] ?? '').trim() });
  }
  return { header, entries };
}

/** Generic ESTree walk (no acorn-walk dependency). */
function walk(node, visit, parent = null) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const v = node[key];
    if (Array.isArray(v)) for (const c of v) walk(c, visit, node);
    else if (v && typeof v.type === 'string') walk(v, visit, node);
  }
}

/**
 * Analyse a built IIFE.
 * - grants: every GM_* identifier, GM.* member and window.onurlchange access
 * - extensionApis: `browser.*` / `chrome.*` member accesses
 * - literals: every string literal and template chunk
 * @param {string} code
 */
export function analyzeBundle(code) {
  const ast = parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: false });
  const grants = new Set();
  const extensionApis = new Set();
  const literals = [];
  walk(ast, (n, parent) => {
    if (n.type === 'Identifier' && /^GM_\w+$/.test(n.name)) {
      const isPropKey =
        (parent?.type === 'MemberExpression' && parent.property === n && !parent.computed) ||
        (parent?.type === 'Property' && parent.key === n && !parent.computed && !parent.shorthand);
      if (!isPropKey) grants.add(n.name);
    }
    if (n.type === 'MemberExpression' && !n.computed && n.property.type === 'Identifier') {
      if (n.object.type === 'Identifier' && n.object.name === 'GM') grants.add('GM.' + n.property.name);
      if (n.property.name === 'onurlchange') grants.add('window.onurlchange');
      if (n.object.type === 'Identifier' && (n.object.name === 'browser' || n.object.name === 'chrome')) {
        extensionApis.add(`${n.object.name}.${n.property.name}`);
      }
    }
    if (n.type === 'Literal' && typeof n.value === 'string') literals.push(n.value);
    if (n.type === 'TemplateElement') literals.push(n.value.cooked ?? n.value.raw);
  });
  return { grants, extensionApis, literals };
}
