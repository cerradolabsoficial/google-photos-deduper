import { DEFAULTS } from './config.js';
import {
  ensureDataDirs,
  loadQueue,
  loadDeletedLog,
  saveDeletedLog,
} from './storage.js';
import { openBrowser, ensurePhotosLoggedIn } from './browser.js';
import { parseAriaLabel } from './deduper.js';

const TRASH_BUTTON_SELECTORS = [
  'button[aria-label*="Mover para a lixeira" i]',
  'button[aria-label*="Move to trash" i]',
  'button[aria-label*="Move to bin" i]',
  'button[aria-label*="Excluir" i]',
  'button[aria-label*="Delete" i]',
  '[role="button"][aria-label*="Mover para a lixeira" i]',
  '[role="button"][aria-label*="Move to trash" i]',
  '[role="button"][aria-label*="Excluir" i]',
  '[role="button"][aria-label*="Delete" i]',
];

const EXACT_TRASH_CONFIRM_PATTERNS = [
  /^mover para a lixeira$/i,
  /^move to trash$/i,
  /^move to bin$/i,
];

const SECONDARY_CONFIRM_PATTERNS = [
  /^entendi(?:,\s*continuar)?$/i,
  /^got it(?:,\s*continue)?$/i,
];

const PERMANENT_BUTTON_GUARD = /permanent|definitiv|para sempre|forever|esvaziar/i;
const IRREVERSIBLE_BODY_GUARD = /não pode ser desfeit|nao pode ser desfeit|cannot be undone|can't be undone|muito grande para a lixeira|too big for trash|too large for trash/i;

export function sortQueueItems(items, order = 'queue') {
  if (order === 'queue') return [...items];

  const withTs = items.map((item, idx) => {
    const ts =
      typeof item.capturedAtMs === 'number'
        ? item.capturedAtMs
        : parseAriaLabel(item.ariaLabel).capturedAtMs;
    return { item, idx, ts };
  });

  withTs.sort((a, b) => {
    const aHas = a.ts !== null && a.ts !== undefined;
    const bHas = b.ts !== null && b.ts !== undefined;
    if (aHas && bHas && a.ts !== b.ts) {
      return order === 'oldest' ? a.ts - b.ts : b.ts - a.ts;
    }
    if (aHas !== bHas) {
      // Items with valid date always come before undated items
      return aHas ? -1 : 1;
    }
    return a.idx - b.idx;
  });

  return withTs.map((x) => x.item);
}

async function interruptibleSleep(ms, isStopping) {
  const end = Date.now() + ms;
  while (Date.now() < end && !isStopping()) {
    const remaining = end - Date.now();
    await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(0, remaining))));
  }
}

async function findVisibleTrashButton(page) {
  for (const selector of TRASH_BUTTON_SELECTORS) {
    const locator = page.locator(selector).first();
    try {
      if (await locator.isVisible({ timeout: 400 })) {
        return locator;
      }
    } catch {
      // Try next selector
    }
  }
  return null;
}

async function confirmMoveToTrashDialog(page) {
  // Handle up to 2 sequential safe dialogs (e.g. Google's "30 dias na lixeira -> Entendi, continuar"
  // followed by the standard "Mover para a lixeira" confirmation).
  let clickedAny = false;

  for (let step = 0; step < 2; step++) {
    const dialog = page.locator('[role="dialog"], [role="alertdialog"]').last();
    const visible = await dialog.isVisible({ timeout: step === 0 ? 3500 : 1200 }).catch(() => false);
    if (!visible) {
      return { confirmed: true, viaDialog: clickedAny };
    }

    const dialogText = ((await dialog.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
    const buttons = dialog.locator('button, [role="button"]');
    const count = await buttons.count();
    const buttonInfos = [];

    for (let i = 0; i < count; i++) {
      const btn = buttons.nth(i);
      const txt = ((await btn.innerText().catch(() => '')) || '').trim();
      if (txt) {
        buttonInfos.push({ btn, txt });
      }
    }

    const buttonLabels = buttonInfos.map((b) => b.txt);

    // Hard safety guard: never confirm if any button says permanent/forever/empty trash
    // or if the dialog warns the action cannot be undone / item is too large for trash.
    if (
      buttonInfos.some((b) => PERMANENT_BUTTON_GUARD.test(b.txt)) ||
      IRREVERSIBLE_BODY_GUARD.test(dialogText)
    ) {
      return {
        confirmed: false,
        viaDialog: true,
        abortedReason: `Dialogo de exclusao permanente detectado — abortado por seguranca. Botoes: [${buttonLabels.join(' | ')}] | Texto: ${dialogText.slice(0, 180)}`,
      };
    }

    let clickedThisStep = false;

    // 1. Prefer explicit "Mover para a lixeira" / "Move to trash" confirmation button
    for (const { btn, txt } of buttonInfos) {
      if (EXACT_TRASH_CONFIRM_PATTERNS.some((rx) => rx.test(txt))) {
        await btn.click({ timeout: 5000 });
        clickedAny = true;
        clickedThisStep = true;
        await page.waitForTimeout(450);
        break;
      }
    }

    // 2. Allow safe Trash retention notice ("Entendi, continuar" / "Got it") when no permanent-delete button or irreversible warning exists
    if (!clickedThisStep) {
      for (const { btn, txt } of buttonInfos) {
        if (SECONDARY_CONFIRM_PATTERNS.some((rx) => rx.test(txt))) {
          await btn.click({ timeout: 5000 });
          clickedAny = true;
          clickedThisStep = true;
          await page.waitForTimeout(450);
          break;
        }
      }
    }

    if (!clickedThisStep) {
      return {
        confirmed: false,
        viaDialog: true,
        abortedReason: `Botao seguro de confirmacao nao encontrado. Botoes: [${buttonLabels.join(' | ')}] | Texto: ${dialogText.slice(0, 180)}`,
      };
    }
  }

  return { confirmed: true, viaDialog: clickedAny };
}

/**
 * Safely moves queued duplicate items into Google Photos Trash (never permanent delete).
 * Supports ordering (oldest/newest/queue) and repeating batches with cooldown pauses.
 */
export async function runClean(options = {}) {
  const {
    dryRun = false,
    limit = Infinity,
    delayMs = DEFAULTS.cleanDelayMs,
    batchSize = Infinity,
    batchPauseSec = 0,
    order = 'queue',
    cdpUrl = null,
  } = options;

  await ensureDataDirs();
  const queue = await loadQueue();
  const deletedLog = await loadDeletedLog();

  const rawPending = (queue.items || []).filter((item) => {
    const prev = deletedLog.entries[item.mediaKey];
    return !prev || (prev.status !== 'trashed' && prev.status !== 'already_gone');
  });

  if (rawPending.length === 0) {
    console.log('[clean] Nenhum item pendente na fila (data/delete-queue.json).');
    console.log('[clean] Execute "npm run review" para selecionar duplicatas e salvar a fila.');
    return;
  }

  const orderedPending = sortQueueItems(rawPending, order);
  const allToProcess = Number.isFinite(limit) ? orderedPending.slice(0, limit) : orderedPending;

  // Split into batches
  const effectiveBatchSize =
    Number.isFinite(batchSize) && batchSize > 0 ? Math.floor(batchSize) : allToProcess.length;
  const batches = [];
  for (let i = 0; i < allToProcess.length; i += effectiveBatchSize) {
    batches.push(allToProcess.slice(i, i + effectiveBatchSize));
  }

  console.log(
    `[clean] Modo: ${dryRun ? 'DRY-RUN (simulacao — nada sera movido)' : 'MOVER PARA LIXEIRA (recuperavel por 60 dias)'}`
  );
  console.log(
    `[clean] Itens pendentes: ${rawPending.length} | Total a processar: ${allToProcess.length} | Ordem: ${order}`
  );
  if (batches.length > 1) {
    console.log(
      `[clean] Lotes: ${batches.length} lotes de ate ${effectiveBatchSize} itens | Pausa entre lotes: ${batchPauseSec}s | Delay por item: ${delayMs}ms`
    );
  }
  if (allToProcess[0]?.ariaLabel) {
    console.log(`[clean] Primeiro item: ${allToProcess[0].ariaLabel}`);
  }
  if (allToProcess[allToProcess.length - 1]?.ariaLabel) {
    console.log(`[clean] Ultimo item:   ${allToProcess[allToProcess.length - 1].ariaLabel}`);
  }
  console.log('');

  let stopping = false;
  const onSigint = () => {
    if (!stopping) {
      stopping = true;
      console.log('\n[clean] Interrupcao solicitada (Ctrl+C). Finalizando item atual e salvando log...');
    }
  };
  process.on('SIGINT', onSigint);

  let totalTrashed = 0;
  let totalSkipped = 0;
  let totalFailed = 0;
  let globalIndex = 0;

  try {
    for (let bIdx = 0; bIdx < batches.length; bIdx++) {
      if (stopping) break;
      const batch = batches[bIdx];
      const batchNum = bIdx + 1;

      console.log(
        `\n==================== LOTE ${batchNum}/${batches.length} (${batch.length} itens) ====================`
      );

      let batchTrashed = 0;
      let batchSkipped = 0;
      let batchFailed = 0;

      const { context, page: initialPage, close } = await openBrowser({ cdpUrl });
      let page = initialPage;

      try {
        page = await ensurePhotosLoggedIn(context, page);

        for (let idx = 0; idx < batch.length; idx++) {
          if (stopping) break;

          // Rotate tab every 150 items to prevent Chrome SPA renderer memory crashes
          if (idx > 0 && idx % 150 === 0) {
            try {
              const freshPage = await context.newPage();
              await page.close().catch(() => {});
              page = freshPage;
            } catch {
              // Let the main error handler recover if context died
            }
          }

          globalIndex += 1;
          const item = batch[idx];
          const prefix = `[L${batchNum} ${idx + 1}/${batch.length} | Total ${globalIndex}/${allToProcess.length}] ${item.mediaKey}`;

          try {
            try {
              await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
            } catch (navErr) {
              if (/Timeout/i.test(navErr.message)) {
                await page.waitForTimeout(1500);
                await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 35000 });
              } else {
                throw navErr;
              }
            }
            await page.waitForTimeout(1000);

            const currentUrl = page.url();
            const isNotFound = await page.evaluate(() => {
              const text = (document.body?.innerText || '').toLowerCase();
              return (
                text.includes('404') ||
                text.includes('não foi possível encontrar') ||
                text.includes('can’t find') ||
                text.includes("can't find")
              );
            });

            if (isNotFound || !currentUrl.includes('/photo/')) {
              console.log(`${prefix} -> ja nao existe na galeria (pulado).`);
              batchSkipped += 1;
              totalSkipped += 1;
              if (!dryRun) {
                deletedLog.entries[item.mediaKey] = {
                  status: 'already_gone',
                  url: item.url,
                  at: new Date().toISOString(),
                };
                await saveDeletedLog(deletedLog);
              }
              continue;
            }

            // Move mouse slightly so Google Photos photo-viewer toolbar stays visible
            await page.mouse.move(680, 120);
            await page.waitForTimeout(220);

            const trashBtn = await findVisibleTrashButton(page);

            if (dryRun) {
              console.log(
                `${prefix} -> [DRY-RUN] ${trashBtn ? 'OK (botao Lixeira localizado)' : 'Botao nao visivel (usaria atalho #)'} | ${item.ariaLabel || ''}`
              );
              batchTrashed += 1;
              totalTrashed += 1;
              continue;
            }

            if (trashBtn) {
              await trashBtn.click({ timeout: 5000 });
            } else {
              // Google Photos built-in keyboard shortcut '#' moves current item to Trash
              await page.keyboard.press('#');
            }

            const confirmResult = await confirmMoveToTrashDialog(page);
            if (!confirmResult.confirmed) {
              console.warn(`${prefix} -> ABORTADO: ${confirmResult.abortedReason}`);
              batchFailed += 1;
              totalFailed += 1;
              deletedLog.entries[item.mediaKey] = {
                status: 'failed',
                reason: confirmResult.abortedReason,
                url: item.url,
                at: new Date().toISOString(),
              };
              await saveDeletedLog(deletedLog);
              continue;
            }

            await page.waitForTimeout(650);
            batchTrashed += 1;
            totalTrashed += 1;

            // Log every item for small runs, or compact progress for huge batches
            if (allToProcess.length <= 50 || (idx + 1) % 10 === 0 || idx === 0 || idx === batch.length - 1) {
              console.log(
                `${prefix} -> Lixeira OK | ${item.ariaLabel || ''} (acumulado: ${totalTrashed} movidos, ${totalSkipped} pulados, ${totalFailed} falhas)`
              );
            }

            deletedLog.entries[item.mediaKey] = {
              status: 'trashed',
              url: item.url,
              ariaLabel: item.ariaLabel || '',
              at: new Date().toISOString(),
            };
            await saveDeletedLog(deletedLog);
          } catch (err) {
            batchFailed += 1;
            totalFailed += 1;
            console.error(`${prefix} -> ERRO: ${err.message}`);
            if (!dryRun) {
              deletedLog.entries[item.mediaKey] = {
                status: 'failed',
                reason: err.message,
                url: item.url,
                at: new Date().toISOString(),
              };
              await saveDeletedLog(deletedLog);
            }
            // Recover automatically if a tab or browser renderer crashes
            if (/Target crashed|Page crashed|Target page, context or browser has been closed/i.test(err.message)) {
              console.warn('[clean] Aba/navegador reiniciando apos crash de memoria...');
              try {
                const freshPage = await context.newPage();
                await page.close().catch(() => {});
                page = freshPage;
              } catch {
                console.warn('[clean] Contexto fechado; avancando para reabrir Chrome no proximo lote.');
                break;
              }
            }
          }

          if (!stopping && idx < batch.length - 1) {
            const jitter = Math.floor(Math.random() * 350);
            await interruptibleSleep(delayMs + jitter, () => stopping);
          }
        }
      } finally {
        if (!dryRun) {
          await saveDeletedLog(deletedLog);
        }
        await close().catch(() => {});
      }

      console.log(
        `[clean] Fim do Lote ${batchNum}/${batches.length}: ${batchTrashed} movidos | ${batchSkipped} pulados | ${batchFailed} falhas.`
      );

      if (!stopping && bIdx < batches.length - 1 && batchPauseSec > 0) {
        console.log(
          `[clean] Aguardando ${batchPauseSec}s de pausa antes do Lote ${batchNum + 1}/${batches.length}...`
        );
        await interruptibleSleep(batchPauseSec * 1000, () => stopping);
      }
    }

    console.log('\n====================================================================');
    console.log(` Resumo Final (${dryRun ? 'DRY-RUN' : 'LIXEIRA'}):`);
    console.log(`  - ${dryRun ? 'Verificados' : 'Movidos para Lixeira'}: ${totalTrashed}`);
    console.log(`  - Ja ausentes/pulados: ${totalSkipped}`);
    console.log(`  - Falhas: ${totalFailed}`);
    if (!dryRun && totalTrashed > 0) {
      console.log(' Os itens permanecem na Lixeira do Google Fotos por 60 dias caso queira restaurar.');
    }
    console.log('====================================================================\n');
  } finally {
    process.off('SIGINT', onSigint);
    if (!dryRun) {
      await saveDeletedLog(deletedLog);
    }
  }
}
