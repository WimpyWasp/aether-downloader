import type { ScriptDescriptor } from '../../core/meta.ts';

const RAW = 'https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts';

export const meta: ScriptDescriptor = {
  id: 'aether-pixiv',
  entry: 'src/sites/pixiv/main.ts',
  name: 'AetherDownloader for Pixiv',
  namespace: 'https://github.com/WimpyWasp/aether-downloader',
  version: '0.0.0', // overridden by build-userscripts.js with package.json `version`
  description:
    'Original-quality Pixiv archiving through the local aetherd companion: artworks, users, bookmarks and searches, ugoira ZIP + frames, hover preview.',
  match: ['https://www.pixiv.net/*'],
  connect: ['127.0.0.1'],
  grant: [
    'GM_xmlhttpRequest',
    'GM_getValue',
    'GM_setValue',
    'GM_addValueChangeListener',
    'GM_removeValueChangeListener',
    'GM_registerMenuCommand',
    'GM_info',
    'window.onurlchange',
  ],
  runAt: 'document-idle',
  noframes: true,
  sandbox: 'DOM',
  updateURL: `${RAW}/aether-pixiv.meta.js`,
  downloadURL: `${RAW}/aether-pixiv.user.js`,
  supportURL: 'https://github.com/WimpyWasp/aether-downloader/issues',
};
