// Userscript header descriptor. Each site's meta.ts exports one of these; the
// builder (build-userscripts.js) renders it into the exact `// ==UserScript==`
// block written to `<id>.meta.js` and prepended byte-for-byte to `<id>.user.js`.
//
// This file must stay type-only: Node imports the site meta.ts files directly
// (type stripping), so they may only `import type` from here.

export interface ScriptDescriptor {
  /** Output file stem, e.g. `aether-zerochan`. */
  id: string;
  /** Entry module, relative to the repository root. */
  entry: string;
  name: string;
  namespace: string;
  /**
   * Overridden by build-userscripts.js with package.json `version` for scripts
   * on the update channel (with `updateURL`); used as-is otherwise.
   */
  version: string;
  description: string;
  match: string[];
  /** `@connect` hosts. Track B: loopback only, never a CDN. */
  connect: string[];
  /** Every `@grant`; the bundle gate requires each to be referenced. */
  grant: string[];
  runAt: 'document-start' | 'document-end' | 'document-idle';
  noframes: boolean;
  sandbox?: 'raw' | 'JavaScript' | 'DOM';
  updateURL?: string;
  downloadURL?: string;
  supportURL?: string;
}
