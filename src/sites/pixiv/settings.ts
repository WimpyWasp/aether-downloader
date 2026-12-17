import { BASE_DEFAULTS, type UiSettings } from '../../core/settings.ts';
import type { WorkFacts } from '../../core/daemon/types.ts';

export const SITE = 'pixiv';

export const DEFAULTS: UiSettings = { ...BASE_DEFAULTS, maxPages: 1 };

/** Representative work for the settings path preview. */
export const SAMPLE_WORK: WorkFacts = {
  workId: '123456789',
  title: 'Sample title',
  outputs: [
    { page: 0, url: 'https://i.pximg.net/img-original/img/2024/01/02/03/04/05/123456789_p0.png' },
    { page: 1, url: 'https://i.pximg.net/img-original/img/2024/01/02/03/04/05/123456789_p1.jpg' },
  ],
  pixiv: { userId: '5', userName: 'artist', type: 'manga', pageCount: 2, createDate: '2024-01-02T03:04:05+00:00' },
};
