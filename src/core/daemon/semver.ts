// Daemon version checks. Only a strict `X.Y.Z` (optional leading `v`) is a
// "known" version; dev builds (`0.1.0-dev`, `-dirty`) and null are unknown and
// never treated as outdated.
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;

export function parseSemver(v: string | null | undefined): [number, number, number] | null {
  const m = v ? SEMVER.exec(v) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True only when `v` is a known version strictly older than `min`. */
export function isKnownOlder(v: string | null | undefined, min: string): boolean {
  const a = parseSemver(v);
  const b = parseSemver(min);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}
