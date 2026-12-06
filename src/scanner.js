import fs from 'node:fs/promises';
import { DEFAULTS } from './config.js';
import {
  ensureDataDirs,
  loadIndex,
  saveIndex,
  getThumbPath,
} from './storage.js';
import { openBrowser, ensurePhotosLoggedIn } from './browser.js';
import { computeImageFingerprint } from './hasher.js';
import { parseAriaLabel, findDuplicateGroups } from './deduper.js';

/**
 * Normalizes a Google Photos link href into { mediaKey, url }.
 */
export function extractMediaKeyFromHref(href) {
  if (!href) return null;
  const match = String(href).match(/\/photo\/([a-zA-Z0-9_-]+)/);
  if (!match) return null;
  const mediaKey = match[1];
  const url = href.startsWith('http')
    ? href
    : new URL(href, 'https://photos.google.com/').toString();
  return { mediaKey, url };
}

function isGooglePhotoImageUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return (
    url.includes('googleusercontent.com') ||
    url.includes('usercontent.google.com')
  );
}

/**
 * Extracts currently rendered photo tiles from the Google Photos virtualized DOM.
 */
async function collectVisibleTiles(page) {
  return page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll('a[href*="/photo/"]'));
    const results = [];
    const seen = new Set();

    const isPhotoImgUrl = (u) =>
      typeof u === 'string' &&
      u.startsWith('https://') &&
      (u.includes('googleusercontent.com') || u.includes('usercontent.google.com'));

    const extractBgUrl = (el) => {
      if (!el) return null;
      const bg = el.style?.backgroundImage || window.getComputedStyle(el).backgroundImage;
      if (bg && bg !== 'none') {
        const m = bg.match(/url\(["']?(https:\/\/[^"')]+)["']?\)/);
        if (m && isPhotoImgUrl(m[1])) {
          return m[1];
        }
      }
      return null;
    };

    for (const a of anchors) {
      const href = a.getAttribute('href') || '';
      const m = href.match(/\/photo\/([a-zA-Z0-9_-]+)/);
      if (!m) continue;
      const mediaKey = m[1];
      if (seen.has(mediaKey)) continue;
      seen.add(mediaKey);

      const rect = a.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;

      let thumbUrl = null;

      // 1. Check <img> inside anchor or immediate parent tile
      const tileRoot = a.closest('[data-latest-bg]') || a.parentElement || a;
      const imgs = [
        ...a.querySelectorAll('img'),
        ...tileRoot.querySelectorAll('img'),
      ];
      for (const img of imgs) {
        const src = img.currentSrc || img.src || '';
        if (isPhotoImgUrl(src)) {
          thumbUrl = src;
          break;
        }
      }

      // 2. Check data-latest-bg attribute (Google Photos often stores the URL here)
      if (!thumbUrl) {
        const bgHost = a.querySelector('[data-latest-bg]') || a.closest('[data-latest-bg]');
        const latestBg = bgHost?.getAttribute('data-latest-bg');
        if (isPhotoImgUrl(latestBg)) {
          thumbUrl = latestBg;
        }
      }

      // 3. Check inline / computed background-image on anchor, children, or parent tile
      if (!thumbUrl) {
        thumbUrl = extractBgUrl(a) || extractBgUrl(tileRoot);
      }
      if (!thumbUrl) {
        const styledNodes = tileRoot.querySelectorAll('div, span');
        for (const node of styledNodes) {
          const found = extractBgUrl(node);
          if (found) {
            thumbUrl = found;
            break;
          }
        }
      }

      results.push({
        mediaKey,
        href: a.href,
        ariaLabel: a.getAttribute('aria-label') || tileRoot.getAttribute('aria-label') || '',
        thumbUrl,
        tileWidth: Math.round(rect.width),
        tileHeight: Math.round(rect.height),
      });
    }

    // Identify the main scrollable container (Google Photos sometimes scrolls a nested div instead of window)
    const scrollInfo = (() => {
      const main = document.querySelector('[role="main"]');
      const candidates = [
        main?.parentElement,
        main,
        document.scrollingElement,
        document.documentElement,
      ].filter(Boolean);

      for (const el of candidates) {
        if (el.scrollHeight > el.clientHeight + 200) {
          return {
            scrollTop: el.scrollTop,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
          };
        }
      }
      return {
        scrollTop: window.scrollY,
        scrollHeight: document.documentElement.scrollHeight,
        clientHeight: window.innerHeight,
      };
    })();

    return { tiles: results, scrollInfo };
  });
}

/**
 * Scrolls the active Google Photos timeline container down by `stepPx`.
 */
async function scrollTimeline(page, stepPx) {
  await page.evaluate((delta) => {
    const main = document.querySelector('[role="main"]');
    const candidates = [
      main?.parentElement,
      main,
      document.scrollingElement,
      document.documentElement,
    ].filter(Boolean);

    for (const el of candidates) {
      if (el.scrollHeight > el.clientHeight + 200) {
        el.scrollBy({ top: delta, behavior: 'instant' });
        return;
      }
    }
    window.scrollBy(0, delta);
  }, stepPx);
}

/**
 * Runs the Google Photos library scanner.
 */
export async function runScan(options = {}) {
  const {
    maxItems = Infinity,
    resume = true,
    cdpUrl = null,
    scrollStepPx = DEFAULTS.scrollStepPx,
    scrollDelayMs = DEFAULTS.scrollDelayMs,
    maxStagnantScrolls = DEFAULTS.maxStagnantScrolls,
    startUrl = DEFAULTS.photosUrl,
  } = options;

  await ensureDataDirs();
  const index = resume ? await loadIndex() : { version: 1, updatedAt: null, items: {} };
  const initialCount = Object.keys(index.items).length;
  let scanOrderCounter = initialCount;

  console.log(`[scan] Itens ja indexados anteriormente: ${initialCount}`);
  if (Number.isFinite(maxItems)) {
    console.log(`[scan] Limite definido para esta sessao: ${maxItems} novos itens.`);
  }

  const { context, page: initialPage, close } = await openBrowser({ cdpUrl });
  let page = initialPage;

  // Passive in-memory buffer cache of thumbnail responses already fetched by Chrome
  const responseCache = new Map();
  const MAX_CACHE_SIZE = 400;

  const attachResponseListener = (targetPage) => {
    targetPage.on('response', async (res) => {
      try {
        const url = res.url();
        if (!isGooglePhotoImageUrl(url)) return;
        if (res.status() !== 200) return;
        const contentType = res.headers()['content-type'] || '';
        if (!contentType.startsWith('image/')) return;
        const body = await res.body();
        if (body && body.length > 200) {
          if (responseCache.size >= MAX_CACHE_SIZE) {
            const oldestKey = responseCache.keys().next().value;
            responseCache.delete(oldestKey);
          }
          responseCache.set(url, body);
        }
      } catch {
        // Ignore evicted / aborted image responses during fast scrolling
      }
    });
  };
  attachResponseListener(page);

  let stopping = false;
  const onSigint = () => {
    if (!stopping) {
      stopping = true;
      console.log('\n[scan] Interrupcao solicitada (Ctrl+C). Salvando progresso com seguranca...');
    }
  };
  process.on('SIGINT', onSigint);

  let newlyIndexed = 0;
  let errorsCount = 0;
  let loggedErrors = 0;
  let stagnantScrolls = 0;
  let lastScrollTop = -1;
  let firstViewLogged = false;

  try {
    page = await ensurePhotosLoggedIn(context, page, startUrl);
    if (page !== initialPage) {
      attachResponseListener(page);
    }
    console.log(`[scan] Pagina ativa: ${page.url()}`);
    console.log('[scan] Iniciando varredura da galeria... (Pressione Ctrl+C a qualquer momento para pausar e salvar)\n');

    // Wait briefly for initial thumbnails to populate
    await page.waitForTimeout(2000);

    while (!stopping && newlyIndexed < maxItems) {
      const { tiles, scrollInfo } = await collectVisibleTiles(page);
      if (!firstViewLogged) {
        firstViewLogged = true;
        const withThumb = tiles.filter((t) => Boolean(t.thumbUrl)).length;
        console.log(
          `[scan] Primeira tela: ${tiles.length} itens visiveis (${withThumb} com thumbnail detectada) | cache passivo: ${responseCache.size}`
        );
      }
      let foundNewInView = 0;

      for (const tile of tiles) {
        if (stopping || newlyIndexed >= maxItems) break;
        if (index.items[tile.mediaKey]) continue;
        if (!tile.thumbUrl) continue;

        try {
          let imgBuffer = responseCache.get(tile.thumbUrl);
          if (!imgBuffer) {
            const resp = await context.request.get(tile.thumbUrl, { timeout: 15000 });
            if (resp.ok()) {
              imgBuffer = await resp.body();
            }
          }
          if (!imgBuffer || imgBuffer.length < 200) continue;

          const fp = await computeImageFingerprint(imgBuffer);
          const thumbPath = getThumbPath(tile.mediaKey);
          await fs.writeFile(thumbPath, fp.thumbBuffer);

          const parsed = parseAriaLabel(tile.ariaLabel);
          scanOrderCounter += 1;

          index.items[tile.mediaKey] = {
            mediaKey: tile.mediaKey,
            url: tile.href,
            ariaLabel: tile.ariaLabel,
            mediaType: parsed.mediaType,
            capturedAtMs: parsed.capturedAtMs,
            capturedDateKey: parsed.capturedDateKey,
            width: fp.width || tile.tileWidth,
            height: fp.height || tile.tileHeight,
            aspectRatio: fp.aspectRatio,
            dhash: fp.dhash,
            colorSig: fp.colorSig,
            sha256: fp.sha256,
            scanOrder: scanOrderCounter,
            scannedAt: new Date().toISOString(),
          };

          newlyIndexed += 1;
          foundNewInView += 1;

          if (newlyIndexed % DEFAULTS.checkpointEvery === 0) {
            await saveIndex(index);
            const total = Object.keys(index.items).length;
            console.log(
              `[scan] Progresso: ${total} indexados (+${newlyIndexed} nesta sessao) | erros: ${errorsCount}`
            );
          }
        } catch (err) {
          errorsCount += 1;
          if (loggedErrors < 3) {
            loggedErrors += 1;
            console.warn(`[scan] Aviso ao processar ${tile.mediaKey}: ${err.message}`);
          }
        }
      }

      if (foundNewInView === 0 && scrollInfo.scrollTop === lastScrollTop) {
        stagnantScrolls += 1;
      } else {
        stagnantScrolls = 0;
      }
      lastScrollTop = scrollInfo.scrollTop;

      if (stagnantScrolls >= maxStagnantScrolls) {
        console.log('\n[scan] Fim da galeria detectado (sem novos itens apos varias rolagens).');
        break;
      }

      await scrollTimeline(page, scrollStepPx);
      await page.waitForTimeout(scrollDelayMs);
    }

    await saveIndex(index);
    const total = Object.keys(index.items).length;
    console.log(`\n\n[scan] Varredura concluida! Total no indice: ${total} (+${newlyIndexed} novos).`);

    // Quick preview of duplicates found with default thresholds
    const preview = findDuplicateGroups(index.items);
    console.log(
      `[scan] Previa rapida (padrao): ${preview.stats.groupCount} grupos de duplicatas (${preview.stats.recommendedTrashCount} itens sugeridos para Lixeira).`
    );
    console.log('[scan] Proximo passo: execute "npm run review" para revisar visualmente antes de apagar.\n');
  } finally {
    process.off('SIGINT', onSigint);
    await saveIndex(index);
    await close();
  }
}
