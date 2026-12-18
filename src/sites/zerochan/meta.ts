import type { ScriptDescriptor } from '../../core/meta.ts';

const RAW = 'https://raw.githubusercontent.com/WimpyWasp/aether-downloader/userscripts';

export const meta: ScriptDescriptor = {
  id: 'aether-zerochan',
  entry: 'src/sites/zerochan/main.ts',
  name: 'AetherDownloader for Zerochan',
  namespace: 'https://github.com/WimpyWasp/aether-downloader',
  version: '0.0.0', // overridden by build-userscripts.js with package.json `version`
  description:
    'Full-resolution Zerochan archiving through the local aetherd companion: tag/listing batches, hover preview, daemon folder templates.',
  match: ['https://www.zerochan.net/*'],
  connect: ['127.0.0.1'],
  grant: [
    'GM_xmlhttpRequest',
    'GM_getValue',
    'GM_setValue',
    'GM_addValueChangeListener',
    'GM_removeValueChangeListener',
    'GM_registerMenuCommand',
    'GM_info',
  ],
  runAt: 'document-idle',
  noframes: true,
  sandbox: 'DOM',
  updateURL: `${RAW}/aether-zerochan.meta.js`,
  downloadURL: `${RAW}/aether-zerochan.user.js`,
  supportURL: 'https://github.com/WimpyWasp/aether-downloader/issues',
};
