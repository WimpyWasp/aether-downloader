import { DaemonClient, type Transport } from '../../src/core/daemon/client.ts';
import { GmRequestError, type GmRequest, type GmResponse } from '../../src/core/gm.ts';
import type { Counts, Job } from '../../src/core/daemon/types.ts';

export function res(status: number, body?: unknown, headers: Record<string, string> = {}): GmResponse {
  return { status, headers, text: body === undefined ? '' : JSON.stringify(body), finalUrl: '' };
}

export const refused = (): GmRequestError => new GmRequestError('network', 'connection refused');
export const timedOut = (): GmRequestError => new GmRequestError('timeout', 'deadline');

export type Reply = GmResponse | Error;

/** Transport that records every request and answers from `handler`. */
export function fakeTransport(handler: (req: GmRequest, n: number) => Reply | Promise<Reply>): Transport & { calls: GmRequest[] } {
  const calls: GmRequest[] = [];
  const t = (async (req: GmRequest) => {
    calls.push(req);
    const r = await handler(req, calls.length);
    if (r instanceof Error) throw r;
    return r;
  }) as Transport & { calls: GmRequest[] };
  t.calls = calls;
  return t;
}

export function makeClient(transport: Transport, token = 'tok', port = 17841): DaemonClient {
  return new DaemonClient('testsite', () => ({ port, token }), transport);
}

export const ping = (ready: boolean, incarnation = 'inc-1', api = 1): GmResponse => res(200, { ok: true, ready, site: 'testsite', incarnation, api, rev: 0 });

/** Complete the normal page-load identity check before exercising API calls. */
export async function readyClient(transport: Transport): Promise<DaemonClient> {
  const client = makeClient((req) => req.url.endsWith('/v1/ping') ? Promise.resolve(ping(true)) : transport(req));
  await client.ping();
  return client;
}

const zero: Counts = { accepted: 0, queued: 0, running: 0, saved: 0, skipped: 0, needsBrowser: 0, failed: 0, unknown: 0, canceled: 0 };

export function job(id: string, patch: Partial<Job> = {}): Job {
  return {
    id,
    site: 'testsite',
    kind: 'collection',
    template: '{x}',
    skipScope: 'work',
    sealed: false,
    nextSeq: 0,
    paused: false,
    canceled: false,
    status: 'running',
    discovered: 0,
    counts: { ...zero },
    createdAt: 0,
    updatedAt: 0,
    rev: 1,
    ...patch,
  };
}
