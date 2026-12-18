export const CHANNEL_FILES: string[];
export function parseVersion(v: unknown): [number, number, number] | null;
export function compareVersions(a: string, b: string): -1 | 0 | 1;
export function checkTag(tag: string, pkgVersion: string): string;
export function headerVersion(text: string): string | null;
export function checkOrder(version: string, published: Record<string, string> | null): void;
export function checkPublish(
  version: string,
  built: Record<string, string>,
  published: Record<string, string> | null,
): 'update' | 'unchanged';
export function sha256(buf: string | Uint8Array): string;
export function compareDirs(expectedDir: string, actualDir: string, files: string[]): void;
