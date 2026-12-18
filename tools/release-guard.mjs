#!/usr/bin/env node
// Release guards for .github/workflows/release.yml. The pure functions are
// exported for test/tools/release-guard.test.ts; the CLI wraps them with git
// and file reads.
//
//   node tools/release-guard.mjs tag <tag>
//       Tag is strict vX.Y.Z and equals "v" + package.json version.
//   node tools/release-guard.mjs order <tag> <ref>
//       Early guard: tag version >= the version published on <ref> (e.g.
//       origin/userscripts). A missing ref passes.
//   node tools/release-guard.mjs publish <tag> <ref> <distDir>
//       After the build: every channel file in <distDir> has @version ==
//       tag version; re-publishing the same version needs identical content.
//       Prints "update" (commit needed) or "unchanged" (branch already holds
//       exactly these files).
//   node tools/release-guard.mjs compare <expectedDir> <actualDir> <file>...
//       Every file exists in both dirs with the same SHA-256.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The four files on the `userscripts` update channel. */
export const CHANNEL_FILES = [
  'aether-pixiv.meta.js',
  'aether-pixiv.user.js',
  'aether-zerochan.meta.js',
  'aether-zerochan.user.js',
];

const TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** Strict `X.Y.Z` → numbers, or null. */
export function parseVersion(v) {
  const m = typeof v === 'string' ? VERSION.exec(v) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Numeric semver compare of strict `X.Y.Z` strings: -1, 0 or 1. Throws on non-semver. */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa) throw new Error(`not a X.Y.Z version: ${JSON.stringify(a)}`);
  if (!pb) throw new Error(`not a X.Y.Z version: ${JSON.stringify(b)}`);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/** `vX.Y.Z` → `X.Y.Z`; throws unless the tag is strict and matches package.json. */
export function checkTag(tag, pkgVersion) {
  if (!TAG.test(tag)) throw new Error(`tag ${JSON.stringify(tag)} does not match ^v\\d+\\.\\d+\\.\\d+$`);
  const version = tag.slice(1);
  if (version !== pkgVersion) throw new Error(`tag ${tag} != v${pkgVersion} (package.json version)`);
  return version;
}

/** `@version` from a userscript header, or null. */
export function headerVersion(text) {
  const m = /^\/\/ @version\s+(\S+)\s*$/m.exec(text);
  return m ? m[1] : null;
}

/**
 * Early ordering guard. `published` maps channel file → content on the
 * branch, or is null when the branch does not exist.
 */
export function checkOrder(version, published) {
  if (!published) return;
  for (const [file, text] of Object.entries(published)) {
    const v = headerVersion(text);
    if (!v) throw new Error(`${file} on the userscripts branch has no @version`);
    if (compareVersions(version, v) < 0) {
      throw new Error(`tag version ${version} is older than ${v} on the userscripts branch (${file})`);
    }
  }
}

/**
 * Pre-publish guard. `built` maps channel file → built content; `published`
 * as in checkOrder. Returns 'update' or 'unchanged'.
 */
export function checkPublish(version, built, published) {
  for (const file of CHANNEL_FILES) {
    if (typeof built[file] !== 'string') throw new Error(`missing built file ${file}`);
    const v = headerVersion(built[file]);
    if (v !== version) throw new Error(`${file}: @version ${v} != ${version}`);
  }
  checkOrder(version, published);
  if (!published) return 'update';
  const same = CHANNEL_FILES.filter((f) => published[f] !== undefined && headerVersion(published[f]) === version);
  if (same.length === 0) return 'update';
  const differ = same.filter((f) => published[f] !== built[f]);
  if (differ.length) {
    throw new Error(`version ${version} is already published with different content: ${differ.join(', ')} (bump the version)`);
  }
  return same.length === CHANNEL_FILES.length ? 'unchanged' : 'update';
}

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/** Throws unless every file exists in both dirs with identical SHA-256. */
export function compareDirs(expectedDir, actualDir, files) {
  const problems = [];
  for (const f of files) {
    const a = join(expectedDir, f);
    const b = join(actualDir, f);
    if (!existsSync(a)) problems.push(`${f}: missing from ${expectedDir}`);
    else if (!existsSync(b)) problems.push(`${f}: missing from ${actualDir}`);
    else if (sha256(readFileSync(a)) !== sha256(readFileSync(b))) problems.push(`${f}: SHA-256 differs`);
  }
  if (problems.length) throw new Error(problems.join('\n'));
}

// ─── CLI ─────────────────────────────────────────────────────

const ROOT = resolve(import.meta.dirname, '..');

function pkgVersion() {
  return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
}

function refExists(ref) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Channel files present on `ref`, or null when the ref does not exist. */
function readPublished(ref) {
  if (!refExists(ref)) return null;
  const out = {};
  for (const f of CHANNEL_FILES) {
    try {
      out[f] = execFileSync('git', ['show', `${ref}:${f}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      // File not on the branch yet.
    }
  }
  return out;
}

function main(argv) {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case 'tag': {
      const version = checkTag(args[0] ?? '', pkgVersion());
      console.log(version);
      return;
    }
    case 'order': {
      const version = checkTag(args[0] ?? '', pkgVersion());
      const published = readPublished(args[1]);
      checkOrder(version, published);
      console.error(published ? `ok: ${version} >= ${args[1]}` : `ok: ${args[1]} does not exist`);
      return;
    }
    case 'publish': {
      const version = checkTag(args[0] ?? '', pkgVersion());
      const built = Object.fromEntries(
        CHANNEL_FILES.filter((f) => existsSync(join(args[2], f))).map((f) => [f, readFileSync(join(args[2], f), 'utf8')]),
      );
      console.log(checkPublish(version, built, readPublished(args[1])));
      return;
    }
    case 'compare': {
      compareDirs(args[0], args[1], args.slice(2));
      console.error(`ok: ${args.length - 2} files identical`);
      return;
    }
    default:
      throw new Error('usage: release-guard.mjs tag|order|publish|compare ...');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`release-guard: ${err.message ?? err}`);
    process.exit(1);
  }
}
