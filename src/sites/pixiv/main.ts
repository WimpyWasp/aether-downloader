// AetherDownloader for Pixiv — entry point.
import type { CollectionControl } from '../../core/collection.ts';
import { AetherApp, type CollectedPage } from '../../core/app.ts';
import { isComplete, WorkLookup } from '../../core/daemon/lookup.ts';
import { onUrlChange } from '../../core/gm.ts';
import { Router, type Route } from '../../core/nav/router.ts';
import { BadgeOverlay } from '../../core/ui/badges.ts';
import { HoverButton } from '../../core/ui/hover.ts';
import { PreviewEngine, type PreviewAdapter } from '../../core/ui/preview.ts';
import { waitFor } from '../../core/util.ts';
import { createLimiter, limitedJsonFetcher, PixivApi } from './api.ts';
import { artworkIdFromHref, collectBatch, resolveWork, singleError, thumbToRegular, type FailReason } from './collect.ts';
import { classify, routeLabel, type PixivRoute } from './routes.ts';
import { DEFAULTS, SAMPLE_WORK, SITE } from './settings.ts';

const THUMB = 'a[href*="/artworks/"]';
const MAX_PAGES_CAP = 50;

type BatchRoute = Exclude<PixivRoute, { kind: 'artwork' }>;

function main(): void {
  const limiter = createLimiter();
  const api = new PixivApi(limitedJsonFetcher(limiter));
  const app = new AetherApp({
    site: SITE,
    defaults: DEFAULTS,
    sampleWork: () => SAMPLE_WORK,
    badges: true,
    onJobs: (jobs, { replay }) => lookup.observeJobs(jobs, replay),
    onJobTracked: (id) => lookup.trackJob(id),
  });

  // ─── "Already archived" badges (global: home/following/discovery too) ──
  const badgesOn = (): boolean => app.settings.get().badgesEnabled;
  const lookup = new WorkLookup({ client: app.client, enabled: badgesOn });
  app.start();

  // A single click has no route signal: navigating away must not cancel it.
  const single = (id: string): void => {
    app.submitSingle(`Pixiv #${id}`, async () => {
      const r = await resolveWork(id, api);
      if (!r.ok) throw singleError(r);
      return r.work;
    }, { workId: id, cooldownUntil: () => limiter.cooldownUntil(), siteLabel: 'Pixiv' });
  };

  const thumbId = (el: Element): string | null => (el.querySelector('img') ? artworkIdFromHref(el.getAttribute('href')) : null);

  const overlay = new BadgeOverlay({
    root: app.root,
    selector: THUMB,
    getWorkId: thumbId,
    lookup,
    enabled: badgesOn,
    // The main artwork image is never badged.
    exclude: (el) => el.closest('main figure') !== null,
  });
  let wasOn = badgesOn();
  if (wasOn) overlay.attach();
  app.settings.subscribe(() => {
    const on = badgesOn();
    if (on === wasOn) return;
    wasOn = on;
    // Off: observers stop and badges go; lookups stop because `enabled` is
    // false (no new peek() is sent). On: observe again and re-query.
    if (on) {
      overlay.attach();
      lookup.refresh();
    } else overlay.detach();
    lookup.notifyAll(); // repaint the artwork action label
  });

  const hover = new HoverButton({
    root: app.root,
    selector: THUMB,
    getWorkId: thumbId,
    onActivate: (_el, id) => single(id),
    onMiss: (id) => app.clickMissed(id, 'thumbnail'),
  });
  hover.attach();

  const adapter: PreviewAdapter = {
    selector: THUMB,
    getWorkId: thumbId,
    // Regular 1200 px master; the page's own <img> carries the Pixiv Referer.
    getPreviewUrls: (el) => {
      const img = el.querySelector('img');
      const regular = img && (thumbToRegular(img.currentSrc) ?? thumbToRegular(img.src));
      return regular ? [regular] : [];
    },
    // Let short hovers use just the CDN, leaving API capacity for downloads.
    upgradeDelayMs: 350,
    resolvePreviewUrls: async (el, signal) => {
      const id = thumbId(el);
      if (!id) return [];
      const b = await api.illust(id, signal);
      if ((b.pageCount ?? 1) <= 1 || b.illustType === 2) return b.urls?.regular ? [b.urls.regular] : [];
      // A failed page list can still leave a usable cover on the artwork.
      const pages = await api.pages(id, signal).catch(() => []);
      const urls = pages.map((p) => p.urls.regular).filter((u): u is string => !!u);
      return urls.length || !b.urls?.regular ? urls : [b.urls.regular];
    },
    // Synchronous, cache-only (MV3 bug #10).
    getWorkMeta: (el) => {
      const id = thumbId(el);
      const b = id ? api.artworkCache.peek(id) : undefined;
      return b ? { ...(b.width ? { width: b.width } : {}), ...(b.height ? { height: b.height } : {}), pageCount: b.pageCount ?? 1 } : null;
    },
    referrerPolicy: 'origin',
  };
  const preview = new PreviewEngine(app.root, adapter, () => app.settings.get());
  preview.attach();

  // ─── Routes (strict mount/unmount on every SPA navigation) ───────
  const artwork: Route<string> = {
    name: 'artwork',
    match: (_p, url) => {
      const r = classify(url);
      return r?.kind === 'artwork' ? r.id : null;
    },
    mount: async ({ params: id, signal, isCurrent }) => {
      const DEFAULT = 'Download artwork';
      const action = app.setAction({ label: DEFAULT, onClick: () => single(id) });
      // Registered now: a slow teardown cannot clear a newer route's action.
      signal.addEventListener('abort', () => action.dispose(), { once: true });
      // Same geometry for every label (see Dock): the label alone changes.
      const paintAction = (): void => {
        const st = lookup.status(id);
        if (!st) action.setLabel(DEFAULT);
        else if (isComplete(st)) action.setLabel('✓ Archived · Download again');
        else action.setLabel(`Archived ${st.saved}/${st.total}${st.incomplete ? '!' : ''} · Download`);
      };
      const unSource = lookup.addSource(() => [id]);
      const unUpdate = lookup.onUpdate((ids) => {
        if (ids.includes(id)) paintAction();
      });
      paintAction();
      lookup.want([id]);
      let unpin: (() => void) | null = null;
      // Wait for the artwork image (React renders late) — no global retry counter.
      const container = await waitFor(
        () => document.querySelector('main figure, main a[href*="i.pximg.net/img-original"], main [role="presentation"] img'),
        signal,
      );
      if (container && isCurrent()) unpin = hover.pin(container, id);
      return () => {
        unpin?.();
        unUpdate();
        unSource();
        action.dispose();
      };
    },
  };

  const batch: Route<BatchRoute> = {
    name: 'batch',
    match: (_p, url) => {
      const r = classify(url);
      return r && r.kind !== 'artwork' ? r : null;
    },
    mount: ({ params: route, signal }) => {
      const label = route.kind === 'bookmarks' ? 'Download bookmarks' : route.kind === 'search' ? 'Download search results' : route.tag ? 'Download visible results' : 'Download all works';
      const action = app.setAction({ label, onClick: () => startBatch(route, signal) });
      return () => action.dispose();
    },
  };

  // Synchronous from the dock action click (gesture-bound wake inside withDaemon).
  const startBatch = (route: BatchRoute, signal: AbortSignal): void => {
    const maxPages = Math.min(MAX_PAGES_CAP, app.settings.get().maxPages);
    void app
      .withDaemon(async () => {
        app.toast.show('Collecting works…', 'info');
        const { ids, source } = await collectBatch(route, api, maxPages, document, signal);
        if (!ids.length) {
          app.toast.show('No works found to download.', 'error');
          return;
        }
        // Resolve a few works for the dry-run sample before asking.
        const sampleIds = ids.slice(0, 3);
        const sample = [];
        for (const id of sampleIds) {
          const r = await resolveWork(id, api, signal);
          if (r.ok) sample.push(r.work);
        }
        const plan = await app.planSample(sample);
        const ok = await app.review({
          title: `Archive ${routeLabel(route)}`,
          lines: [
            `${ids.length} work${ids.length === 1 ? '' : 's'}${route.kind === 'bookmarks' || route.kind === 'search' ? ` (up to ${maxPages} page${maxPages === 1 ? '' : 's'})` : ''}. Each may contain several pages.`,
            'Metadata is fetched ≥ 0.5 s apart; accepted works keep downloading after the collection is sealed.',
          ],
          ...(source === 'visible' ? { warning: 'Visible results only — the API could not reproduce this view, so only works rendered in the grid are included.' } : {}),
          plan,
          confirmLabel: 'Start archiving',
        });
        if (!ok) return;
        const failures = new Map<FailReason, number>();
        const done = new Map(sample.map((w) => [w.workId, w]));
        // A confirmed batch continues from frozen inputs across SPA navigation,
        // so the route's AbortSignal is NOT used from here on.
        async function* pages(control: CollectionControl): AsyncGenerator<CollectedPage> {
          for (let i = 0; i < ids.length; i++) {
            const id = ids[i]!;
            if (i < sampleIds.length) continue;
            await control.checkpoint();
            const r = await resolveWork(id, api, control.signal);
            if (r.ok) yield { works: [r.work], cursor: { index: i } };
            else failures.set(r.reason, (failures.get(r.reason) ?? 0) + 1);
          }
        }
        for (const id of sampleIds) if (!done.has(id)) failures.set('illust_unavailable', (failures.get('illust_unavailable') ?? 0) + 1);
        await app.runCollection(
          {
            title: `Pixiv: ${routeLabel(route)}`,
            source: { route, maxPages, visibleOnly: source === 'visible' },
            discovered: ids.length,
            pages,
            plan,
            result: () => {
              const parts = [...failures].map(([k, n]) => `${n} ${k.replace(/_/g, ' ')}`);
              return parts.length ? { note: `Unresolved: ${parts.join(', ')}` } : {};
            },
          },
          sample,
        );
      })
      .catch((err) => app.handleError(err));
  };

  const router = new Router([artwork, batch], { subscribe: (cb) => onUrlChange(() => cb()) });
  router.start();
}

main();
