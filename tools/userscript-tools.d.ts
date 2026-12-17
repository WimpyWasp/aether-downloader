import type { ScriptDescriptor } from '../src/core/meta.ts';

export function renderHeader(d: ScriptDescriptor): string;
export function parseHeader(text: string): { header: string; entries: Array<{ key: string; value: string }> };
export function analyzeBundle(code: string): { grants: Set<string>; extensionApis: Set<string>; literals: string[] };
