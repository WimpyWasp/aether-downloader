/** Resolve after ms, rejecting with an AbortError if signal fires first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function abortError(): Error {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

export function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

/** Lowercase RFC 4122 v4 UUID (the daemon requires lowercase). */
export function uuid(): string {
  return crypto.randomUUID().toLowerCase();
}

/** 32-bit FNV-1a as 8 hex chars (short stable op ids). */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** True for inputs, textareas, selects and contenteditable hosts. */
export function isEditableTarget(t: EventTarget | null): boolean {
  if (!(t instanceof Element)) return false;
  if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true;
  const el = t as HTMLElement;
  return el.isContentEditable || el.closest('[contenteditable=""],[contenteditable="true"]') !== null;
}

/**
 * Shortcut gate shared by every global key handler: ignore editable targets,
 * IME composition, auto-repeat and modified keys.
 */
export function isPlainShortcut(e: KeyboardEvent): boolean {
  if (e.isComposing || e.repeat) return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  return !isEditableTarget(e.composedPath()[0] ?? e.target);
}

/** Split items into fixed-size chunks. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Wait for `find()` to return an element, observing DOM mutations. */
export function waitFor<T>(find: () => T | null, signal: AbortSignal, timeoutMs = 10_000): Promise<T | null> {
  const first = find();
  if (first) return Promise.resolve(first);
  return new Promise((resolve) => {
    const done = (v: T | null): void => {
      obs.disconnect();
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(v);
    };
    const onAbort = (): void => done(null);
    const obs = new MutationObserver(() => {
      const v = find();
      if (v) done(v);
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
    const timer = setTimeout(() => done(null), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
