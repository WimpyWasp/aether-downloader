import type { ScriptDescriptor } from '../../core/meta.ts';

// D0 spike helper (docs/tampermonkey-design/10-local-service-verdict.md §5).
// Not released on the update channel: install it by hand, run the checks on
// Windows Chrome and Firefox, then remove it.
export const meta: ScriptDescriptor = {
  id: 'aether-d0-probe',
  entry: 'src/sites/d0-probe/main.ts',
  name: 'AetherDownloader D0 Probe',
  namespace: 'https://github.com/WimpyWasp/aether-downloader/d0-probe',
  version: '0.1.0',
  description: 'D0 spike: loopback GM_xmlhttpRequest, aether://wake gesture variants and /v1/ping latency.',
  match: ['https://www.zerochan.net/*', 'https://www.pixiv.net/*'],
  connect: ['127.0.0.1'],
  grant: ['GM_xmlhttpRequest', 'GM_getValue', 'GM_setValue', 'GM_registerMenuCommand', 'GM_info'],
  runAt: 'document-idle',
  noframes: true,
  sandbox: 'DOM',
};
