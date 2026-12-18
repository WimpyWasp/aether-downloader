import { describe, expect, it } from 'vitest';
import { CHANNEL_FILES, checkOrder, checkPublish, checkTag, compareVersions } from '../../tools/release-guard.mjs';

const script = (version: string, body = 'code') => `// ==UserScript==\n// @version      ${version}\n// ==/UserScript==\n${body}\n`;
const channel = (version: string, body = 'code'): Record<string, string> =>
  Object.fromEntries(CHANNEL_FILES.map((f) => [f, script(version, `${f}:${body}`)]));

describe('release version guard', () => {
  it('compares semver numerically, not as strings', () => {
    expect(compareVersions('1.10.0', '1.2.0')).toBe(1);
    expect(compareVersions('1.2.0', '1.10.0')).toBe(-1);
    expect(compareVersions('2.0.0', '2.0.0')).toBe(0);
    expect(() => compareVersions('1.2', '1.0.0')).toThrow();
  });

  it('requires a strict tag equal to v + package.json version', () => {
    expect(checkTag('v1.1.0', '1.1.0')).toBe('1.1.0');
    expect(() => checkTag('v1.1.0', '1.2.0')).toThrow(/package\.json/);
    expect(() => checkTag('v1.1.0-rc1', '1.1.0-rc1')).toThrow(/does not match/);
    expect(() => checkTag('1.1.0', '1.1.0')).toThrow(/does not match/);
  });

  it('allows a missing userscripts branch and rejects older tags', () => {
    expect(() => checkOrder('1.1.0', null)).not.toThrow();
    expect(checkPublish('1.1.0', channel('1.1.0'), null)).toBe('update');
    expect(() => checkOrder('1.10.0', channel('1.2.0'))).not.toThrow();
    expect(() => checkOrder('1.2.0', channel('1.10.0'))).toThrow(/older/);
  });

  it('re-publishes the same version only with identical content', () => {
    expect(checkPublish('1.1.0', channel('1.1.0'), channel('1.1.0'))).toBe('unchanged');
    expect(() => checkPublish('1.1.0', channel('1.1.0', 'new'), channel('1.1.0', 'old'))).toThrow(/different content/);
    expect(checkPublish('1.2.0', channel('1.2.0'), channel('1.1.0'))).toBe('update');
  });

  it('rejects built files whose @version does not match the tag', () => {
    expect(() => checkPublish('1.1.0', channel('1.0.0'), null)).toThrow(/@version 1\.0\.0 != 1\.1\.0/);
  });
});
