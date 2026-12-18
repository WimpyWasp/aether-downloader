// AetherDownloader for Zerochan — entry point.
import type { CollectionControl } from '../../core/collection.ts';
import { AetherApp, type CollectedPage } from '../../core/app.ts';
import { DaemonError } from '../../core/daemon/client.ts';
import type { Job, WorkFacts } from '../../core/daemon/types.ts';
import { Router, type Route } from '../../core/nav/router.ts';
import { HoverButton } from '../../core/ui/hover.ts';
import { PreviewEngine, type PreviewAdapter } from '../../core/ui/preview.ts';
import { createLimiter, limitedFetcher, ListingCrawler, MAX_PAGES_CAP, repairNeedsBrowser, resolveItem } from './collect.ts';
import {
  currentPage,
  extractCharacter,
  isDetailDocument,
  itemWorkId,
  metaToWorkMeta,
  parseDetail,
  parseImgTitle,
  parseListing,
  parseListingItem,
  thumbSrc,
  thumbToFull,
  thumbToSample,
  type ListingItem,
} from './parse.ts';
import { DEFAULTS, SAMPLE_WORK, SITE } from './settings.ts';

const THUMB = '#thumbs > li';

function main(): void {
  const limiter = createLimiter();
  const repaired = new Set<number>();

  const autoRepair = (jobs: Job[]): void => {
    for (const job of jobs) {
      // Background repair only for this tab's jobs; others use the HUD button.
      if (job.site !== SITE || !app.owns(job.id) || !job.needsBrowser?.length) continue;
      if (job.needsBrowser.every((n) => repaired.has(n.outputId))) continue;
      void repairNeedsBrowser(job, app.client, limiter, repaired)
        .then((r) => {
          if (r.repaired) app.poller.start();
          if (r.unavailable) app.toast.show(`${r.unavailable} original${r.unavailable === 1 ? '' : 's'} unavailable on Zerochan.`, 'warn');
        })
        .catch((err: unknown) => {
          if (!(err instanceof DaemonError && err.needsWake)) console.warn('[Aether] repair', err);
        });
    }
  };

  const app = new AetherApp({
    site: SITE,
    defaults: DEFAULTS,
    sampleWork: () => SAMPLE_WORK,
    onJobs: autoRepair,
    onRepair: async (job) => {
      // Manual repair retries everything the daemon still reports.
      for (const n of job.needsBrowser ?? []) repaired.delete(n.outputId);
      const r = await repairNeedsBrowser(job, app.client, limiter, repaired);
      app.toast.show(`Repair: ${r.repaired} resubmitted, ${r.unavailable} unavailable.`, r.unavailable ? 'warn' : 'success');
      app.poller.start();
    },
  });
  app.start();

  const downloadItem = (li: Element, workId: string): void => {
    const character = extractCharacter(document);
    const item = parseListingItem(li, location.href) ?? { workId, thumbUrl: null, fullUrl: null, inferred: false, meta: null };
    if (item.workId !== workId) {
      app.clickMissed(workId, 'thumbnail');
      return;
    }
    app.submitSingle(`Zerochan #${workId}`, async () => {
      const r = await resolveItem(item, character, limiter);
      if (!r.ok) throw new Error(`Original unavailable for #${workId}`);
      return r.work;
    }, { workId, cooldownUntil: () => limiter.cooldownUntil(), siteLabel: 'Zerochan' });
  };

  // ─── Thumbnail button + hover preview (all pages with a grid) ─────
  const hover = new HoverButton({
    root: app.root,
    selector: THUMB,
    getWorkId: (li) => itemWorkId(li, location.href),
    onActivate: (li, workId) => downloadItem(li, workId),
    onMiss: (workId) => app.clickMissed(workId, 'thumbnail'),
  });
  hover.attach();

  const adapter: PreviewAdapter = {
    selector: THUMB,
    getWorkId: (li) => itemWorkId(li, location.href),
    getPreviewUrls: (li) => {
      const src = thumbSrc(li);
      const abs = src ? new URL(src, location.href).href : null;
      const sample = abs ? thumbToSample(abs) : null;
      return sample ? [sample] : abs ? [abs] : [];
    },
    getWorkMeta: (li) => metaToWorkMeta(parseImgTitle(li.querySelector('img')?.getAttribute('title'))),
    // Z: explicit upgrade to the full image (never on plain hover).
    getZoomUrl: (li) => {
      const it = parseListingItem(li, location.href);
      if (it?.fullUrl) return it.fullUrl;
      const src = thumbSrc(li);
      const meta = parseImgTitle(li.querySelector('img')?.getAttribute('title'));
      return src && meta ? thumbToFull(new URL(src, location.href).href, meta.format) : null;
    },
  };
  const preview = new PreviewEngine(app.root, adapter, () => app.settings.get());
  preview.attach();

  // ─── Routes ───────────────────────────────────────────────────────
  const detail: Route<{ id: string }> = {
    name: 'detail',
    match: (path) => {
      const m = /^\/([1-9]\d{0,11})$/.exec(path);
      return m && isDetailDocument(document, location.href) ? { id: m[1]! } : null;
    },
    mount: ({ params }) => {
      const action = app.setAction({ label: 'Download original', onClick: () => {
        app.submitSingle(`Zerochan #${params.id}`, async () => {
          const d = parseDetail(document, location.href);
          if (!d?.fullUrl || d.workId !== params.id) throw new Error('Original unavailable on this page.');
          return {
            workId: d.workId,
            outputs: [{ page: 0, url: d.fullUrl }],
            zerochan: {
              ...(d.character ? { character: d.character, tag: d.character } : {}),
              ...(d.tags.length ? { tags: d.tags } : {}),
              ...(d.width ? { width: d.width } : {}),
              ...(d.height ? { height: d.height } : {}),
            },
          } satisfies WorkFacts;
        }, { workId: params.id, cooldownUntil: () => limiter.cooldownUntil(), siteLabel: 'Zerochan' });
      } });
      return () => action.dispose();
    },
  };

  const listing: Route<true> = {
    name: 'listing',
    match: () => (document.querySelector('#thumbs') ? true : null),
    mount: ({ signal }) => {
      const label = (): string => {
        const n = app.settings.get().maxPages;
        return n > 1 ? `Download all (${n} pages)` : 'Download all on this page';
      };
      const action = app.setAction({ label: label(), onClick: () => startBatch(signal) });
      const unsub = app.settings.subscribe(() => action.setLabel(label()));
      return () => {
        unsub();
        action.dispose();
      };
    },
  };

  // Synchronous from the dock action click (gesture-bound wake inside withDaemon).
  const startBatch = (signal: AbortSignal): void => {
    const startUrl = location.href;
    const maxPages = Math.min(MAX_PAGES_CAP, app.settings.get().maxPages);
    const character = extractCharacter(document);
    void app
      .withDaemon(async () => {
        const items = parseListing(document, startUrl);
        if (!items.length) {
          app.toast.show('No images found on this page.', 'error');
          return;
        }
        const ready = items.filter((i): i is ListingItem & { fullUrl: string } => i.fullUrl !== null);
        const sample = ready.slice(0, 25).map((i) => ({
          workId: i.workId,
          outputs: [{ page: 0, url: i.fullUrl, ...(i.inferred ? { inferred: true } : {}) }],
          zerochan: character ? { character, tag: character } : {},
        }));
        const plan = await app.planSample(sample);
        const unresolved = items.length - ready.length;
        const ok = await app.review({
          title: `Archive “${character || 'this listing'}”`,
          lines: [
            `${items.length} works on this page${maxPages > 1 ? `, up to ${maxPages} pages from page ${currentPage(startUrl)}` : ''}.`,
            unresolved ? `${unresolved} need a detail-page lookup (≥ 1 s apart).` : 'Every original on this page is resolvable.',
            'Pages are fetched ≥ 1 s apart; accepted works keep downloading if you close the tab after sealing.',
          ],
          plan,
          confirmLabel: 'Start archiving',
        });
        if (!ok) return;
        let crawler: ListingCrawler;
        const unavailable: string[] = [];
        async function* pages(control: CollectionControl): AsyncGenerator<CollectedPage> {
          const combined = AbortSignal.any([signal, control.signal]);
          crawler = new ListingCrawler(startUrl, currentPage(startUrl), maxPages, items.map((i) => i.workId), character, limiter, limitedFetcher(limiter), combined, control.checkpoint);
          const rest: WorkFacts[] = [];
          for (const it of items) {
            if (it.fullUrl) continue;
            await control.checkpoint();
            const r = await resolveItem(it, character, limiter, combined);
            if (r.ok) rest.push(r.work);
            else unavailable.push(r.workId);
          }
          if (rest.length) yield { works: rest, cursor: { page: currentPage(startUrl) } };
          yield* crawler;
        }
        const initial: WorkFacts[] = ready.map((i) => ({
          workId: i.workId,
          outputs: [{ page: 0, url: i.fullUrl, ...(i.inferred ? { inferred: true } : {}) }],
          zerochan: {
            ...(character ? { character, tag: character } : {}),
            ...(i.meta ? { width: i.meta.width, height: i.meta.height } : {}),
          },
        }));
        await app.runCollection(
          {
            title: `Zerochan: ${character || 'listing'}`,
            source: { url: startUrl, maxPages },
            pages,
            plan,
            result: () => {
              const missing = unavailable.length + crawler.unavailable.length;
              return {
                ...(crawler.stopReason && crawler.stopReason !== 'end' ? { stopReason: crawler.stopReason } : {}),
                note: `Last page: ${crawler.lastPage}${missing ? ` · ${missing} original${missing === 1 ? '' : 's'} unavailable` : ''}`,
              };
            },
          },
          initial,
        );
      })
      .catch((err) => app.handleError(err));
  };

  const router = new Router([detail, listing]);
  router.start();
}

main();
