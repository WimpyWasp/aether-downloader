import { BASE_DEFAULTS, type UiSettings } from '../../core/settings.ts';
import type { WorkFacts } from '../../core/daemon/types.ts';

export const SITE = 'zerochan';

export const DEFAULTS: UiSettings = { ...BASE_DEFAULTS, maxPages: 1 };

/** Representative work for the settings path preview. */
export const SAMPLE_WORK: WorkFacts = {
  workId: '3912345',
  outputs: [{ page: 0, url: 'https://static.zerochan.net/Hatsune.Miku.full.3912345.png', inferred: true }],
  zerochan: { character: 'Hatsune Miku', tag: 'Hatsune Miku', width: 1200, height: 1800 },
};
