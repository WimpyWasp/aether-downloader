import { MAX_WORKS_PER_CHUNK, type ChunkRequest, type PlanRequest, type WorkFacts } from './types.ts';

export const MAX_BATCH_BYTES = 200 * 1024;
const utf8 = new TextEncoder();
const bytes = (value: unknown): number => utf8.encode(JSON.stringify(value)).length;

/** Largest leading batch that fits, counting the envelope and array commas. */
export function packWorks(works: readonly WorkFacts[], envelope: Omit<ChunkRequest, 'works'> | Omit<PlanRequest, 'works'>): WorkFacts[] {
  let size = bytes({ works: [], ...envelope });
  const batch: WorkFacts[] = [];
  for (const work of works) {
    size += bytes(work) + (batch.length ? 1 : 0);
    if (size > MAX_BATCH_BYTES) {
      if (!batch.length) throw new RangeError(`Work ${work.workId} exceeds the 200 KiB request limit.`);
      break;
    }
    batch.push(work);
    if (batch.length === MAX_WORKS_PER_CHUNK) break;
  }
  return batch;
}
