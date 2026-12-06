import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT_DIR, DEFAULTS } from './config.js';
import {
  loadIndex,
  loadQueue,
  loadDeletedLog,
  writeJsonAtomic,
} from './storage.js';
import { openBrowser, ensurePhotosLoggedIn } from './browser.js';

export const LOGS_DIR = path.join(ROOT_DIR, 'logs');

const UNIT_TO_GB = {
  b: 1 / (1024 ** 3),
  kb: 1 / (1024 ** 2),
  mb: 1 / 1024,
  gb: 1,
  tb: 1024,
};

/**
 * Parses a localized storage size string like "142,3 GB", "850 MB", "1.5 TB" into gigabytes.
 */
export function parseSizeToGB(rawText) {
  if (!rawText) return null;
  const normalized = String(rawText).replace(/\u00a0/g, ' ').trim();
  const match = normalized.match(/(\d+(?:[.,]\d+)?)\s*(TB|GB|MB|KB|B)\b/i);
  if (!match) return null;
  const num = Number(match[1].replace(',', '.'));
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(num) || !(unit in UNIT_TO_GB)) return null;
  return Number((num * UNIT_TO_GB[unit]).toFixed(4));
}

/**
 * Parses Google Photos sidebar / quota management text to extract used GB, total GB, and Photos-specific GB.
 * Supports Portuguese ("142,3 GB de 200 GB usados") and English ("142.3 GB of 200 GB used").
 */
export function parseStorageText(pageText = '') {
  const text = String(pageText || '').replace(/\u00a0/g, ' ');

  let usedGB = null;
  let totalGB = null;
  let matchedQuotaLine = null;

  // Pattern: "142,3 GB de 200 GB usados" or "142.3 GB of 200 GB used"
  const quotaMatch = text.match(
    /(\d+(?:[.,]\d+)?\s*(?:TB|GB|MB|KB))\s+(?:de|of)\s+(\d+(?:[.,]\d+)?\s*(?:TB|GB|MB|KB))(?:\s*(?:usad[oa]s?|used))?/i
  );
  if (quotaMatch) {
    matchedQuotaLine = quotaMatch[0].trim();
    usedGB = parseSizeToGB(quotaMatch[1]);
    totalGB = parseSizeToGB(quotaMatch[2]);
  }

  // Try to capture Google Photos specific breakdown on one.google.com/storage or /quotamanagement
  // e.g. "Google Fotos\n1,65 TB" or "Google Photos 120.5 GB"
  let photosGB = null;
  const photosMatch = text.match(
    /(?:Google\s+Fotos|Google\s+Photos)[\s\S]{0,40}?(\d+(?:[.,]\d+)?\s*(?:TB|GB|MB|KB))/i
  );
  if (photosMatch) {
    photosGB = parseSizeToGB(photosMatch[1]);
  }

  return {
    usedGB,
    totalGB,
    photosGB,
    matchedQuotaLine,
  };
}

/**
 * Navigates to Google One storage (2-decimal precision + Google Photos breakdown)
 * with fallback to Google Photos quota management.
 */
export async function readStorageQuota(page) {
  const urlsToCheck = [
    'https://one.google.com/storage',
    'https://photos.google.com/quotamanagement',
    'https://photos.google.com/',
  ];

  const best = { usedGB: null, totalGB: null, photosGB: null, matchedQuotaLine: null, capturedAt: new Date().toISOString() };

  for (const url of urlsToCheck) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(3000);
      const bodyText = await page.evaluate(() => document.body?.innerText || '');
      const parsed = parseStorageText(bodyText);
      if (parsed.usedGB !== null && best.usedGB === null) {
        best.usedGB = parsed.usedGB;
        best.totalGB = parsed.totalGB;
        best.matchedQuotaLine = parsed.matchedQuotaLine;
      }
      if (parsed.photosGB !== null && best.photosGB === null) {
        best.photosGB = parsed.photosGB;
      }
      if (best.usedGB !== null && best.totalGB !== null && best.photosGB !== null) {
        break;
      }
    } catch {
      // Try next URL
    }
  }

  best.capturedAt = new Date().toISOString();
  return best;
}

/**
 * Formats gigabytes nicely for human-readable reports.
 */
export function formatGB(gb) {
  if (gb === null || gb === undefined || !Number.isFinite(gb)) return 'N/D';
  if (Math.abs(gb) < 1) {
    return `${(gb * 1024).toFixed(1)} MB`;
  }
  return `${gb.toFixed(2)} GB`;
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'N/D';
  const totalSec = Math.round(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

const EMPTY_TRASH_BTN_SELECTORS = [
  'button[aria-label*="Esvaziar a lixeira" i]',
  'button[aria-label*="Esvaziar lixeira" i]',
  'button:has-text("Esvaziar a lixeira")',
  'button:has-text("Esvaziar lixeira")',
  '[role="button"][aria-label*="Esvaziar a lixeira" i]',
  '[role="button"]:has-text("Esvaziar a lixeira")',
  '[role="button"]:has-text("Esvaziar lixeira")',
  'button[aria-label*="Empty trash" i]',
  'button[aria-label*="Empty bin" i]',
  'button:has-text("Empty trash")',
  'button:has-text("Empty bin")',
  '[role="button"]:has-text("Empty trash")',
  '[role="button"]:has-text("Empty bin")',
];

const EMPTY_TRASH_CONFIRM_PATTERNS = [
  /esvaziar a lixeira/i,
  /esvaziar lixeira/i,
  /empty trash/i,
  /empty bin/i,
  /excluir permanentemente/i,
  /delete permanently/i,
];

/**
 * Empties the Google Photos Trash (ONLY when explicitly authorized via confirmPermanent: true),
 * measures storage before and after, and generates both Markdown and JSON efficacy reports in logs/.
 */
export async function runEmptyTrashAndReport(options = {}) {
  const {
    confirmPermanent = false,
    cdpUrl = null,
    waitAfterEmptySec = 90,
    scanDurationMs = null,
  } = options;

  if (!confirmPermanent) {
    throw new Error(
      'Operacao bloqueada por seguranca: esvaziar a Lixeira e irreversivel. Passe --confirm-permanent somente com autorizacao explicita do usuario.'
    );
  }

  const startedAt = Date.now();
  const { context, page: initialPage, close } = await openBrowser({ cdpUrl });
  let page = initialPage;

  let storageBefore = null;
  let storageAfter = null;
  let trashEmptied = false;
  let trashAlreadyEmpty = false;
  let emptyTrashNotes = [];

  try {
    page = await ensurePhotosLoggedIn(context, page);

    console.log('[trash] Lendo uso de armazenamento ANTES de esvaziar a lixeira...');
    storageBefore = await readStorageQuota(page);
    console.log(
      `[trash] Armazenamento ANTES: Total=${formatGB(storageBefore.usedGB)} / ${formatGB(storageBefore.totalGB)} | Google Fotos=${formatGB(storageBefore.photosGB)} (${storageBefore.matchedQuotaLine || 'N/D'})`
    );

    console.log('[trash] Abrindo Lixeira do Google Fotos (https://photos.google.com/trash)...');
    await page.goto('https://photos.google.com/trash', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(4500);

    // Check if trash is already empty
    const trashBodyBefore = await page.evaluate(() => document.body?.innerText || '');
    if (/a lixeira est[aá] vazia|nada na lixeira|nothing in trash|trash is empty|bin is empty/i.test(trashBodyBefore)) {
      trashAlreadyEmpty = true;
      emptyTrashNotes.push('A Lixeira ja estava vazia ao abrir a pagina.');
      console.log('[trash] A Lixeira ja esta vazia.');
    } else {
      // Find and click "Esvaziar lixeira" / "Empty trash"
      let clickedEmptyBtn = false;
      for (const sel of EMPTY_TRASH_BTN_SELECTORS) {
        const loc = page.locator(sel).first();
        if (await loc.isVisible({ timeout: 1000 }).catch(() => false)) {
          await loc.click({ timeout: 5000 });
          clickedEmptyBtn = true;
          console.log(`[trash] Botao "Esvaziar lixeira" clicado (${sel}).`);
          break;
        }
      }

      if (!clickedEmptyBtn) {
        emptyTrashNotes.push('Nao foi possivel localizar automaticamente o botao "Esvaziar lixeira".');
        console.warn('[trash] Botao "Esvaziar lixeira" nao encontrado.');
      } else {
        await page.waitForTimeout(1500);
        const dialog = page.locator('[role="dialog"], [role="alertdialog"]').last();
        if (await dialog.isVisible({ timeout: 4000 }).catch(() => false)) {
          const btns = dialog.locator('button, [role="button"]');
          const count = await btns.count();
          let confirmed = false;
          for (let i = 0; i < count; i++) {
            const b = btns.nth(i);
            const txt = ((await b.innerText().catch(() => '')) || '').trim();
            if (EMPTY_TRASH_CONFIRM_PATTERNS.some((rx) => rx.test(txt))) {
              await b.click({ timeout: 5000 });
              confirmed = true;
              console.log(`[trash] Confirmacao clicada: "${txt}".`);
              break;
            }
          }
          if (confirmed) {
            trashEmptied = true;
            emptyTrashNotes.push('Lixeira esvaziada com confirmacao explicita.');
          } else {
            emptyTrashNotes.push('Dialogo de confirmacao abriu, mas o botao de confirmacao nao foi identificado.');
          }
        } else {
          trashEmptied = true;
          emptyTrashNotes.push('Acao de esvaziar lixeira disparada sem dialogo secundario.');
        }

        if (trashEmptied) {
          console.log(
            `[trash] Aguardando ${waitAfterEmptySec}s para o Google Fotos concluir a exclusao e recalcular a cota...`
          );
          // Poll every 15s until storage drops or waitAfterEmptySec elapses
          const pollEnd = Date.now() + waitAfterEmptySec * 1000;
          while (Date.now() < pollEnd) {
            await new Promise((r) => setTimeout(r, 15000));
            const probe = await readStorageQuota(page);
            storageAfter = probe;
            console.log(
              `[trash] Verificacao de cota: ${formatGB(probe.usedGB)} / ${formatGB(probe.totalGB)}`
            );
            if (
              storageBefore.usedGB !== null &&
              probe.usedGB !== null &&
              storageBefore.usedGB - probe.usedGB >= 0.05
            ) {
              // Give one more 20s window for large batches to settle
              await new Promise((r) => setTimeout(r, 20000));
              storageAfter = await readStorageQuota(page);
              break;
            }
          }
        }
      }
    }

    if (!storageAfter) {
      storageAfter = await readStorageQuota(page);
    }
  } finally {
    await close().catch(() => {});
  }

  const emptyDurationMs = Date.now() - startedAt;
  const report = await generateEfficacyReport({
    storageBefore,
    storageAfter,
    trashEmptied,
    trashAlreadyEmpty,
    emptyTrashNotes,
    emptyDurationMs,
    scanDurationMs,
  });

  return report;
}

/**
 * Generates and saves a comprehensive Markdown + JSON efficacy report in logs/.
 */
export async function generateEfficacyReport({
  storageBefore = null,
  storageAfter = null,
  trashEmptied = false,
  trashAlreadyEmpty = false,
  emptyTrashNotes = [],
  emptyDurationMs = 0,
  scanDurationMs = null,
} = {}) {
  await fs.mkdir(LOGS_DIR, { recursive: true });

  const [index, queue, deletedLog] = await Promise.all([
    loadIndex(),
    loadQueue(),
    loadDeletedLog(),
  ]);

  const totalIndexed = Object.keys(index.items || {}).length;
  const queuedItems = queue.items || [];
  const totalQueued = queuedItems.length;
  const entries = Object.values(deletedLog.entries || {});
  const trashedEntries = entries.filter((e) => e.status === 'trashed');
  const skippedEntries = entries.filter((e) => e.status === 'already_gone');
  const failedEntries = entries.filter((e) => e.status === 'failed');

  const photoTrashed = trashedEntries.filter((e) => !/^v[ií]deo/i.test(e.ariaLabel || '')).length;
  const videoTrashed = trashedEntries.length - photoTrashed;

  // Estimate cleanup elapsed time from deleted-log timestamps (handling gaps > 30min as pauses)
  const timestamps = trashedEntries
    .map((e) => Date.parse(e.at))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);

  let activeCleanMs = 0;
  let wallCleanMs = 0;
  if (timestamps.length >= 2) {
    wallCleanMs = timestamps[timestamps.length - 1] - timestamps[0];
    for (let i = 1; i < timestamps.length; i++) {
      const gap = timestamps[i] - timestamps[i - 1];
      // Count gaps <= 15 minutes as active processing (including 90s batch pauses)
      if (gap <= 15 * 60 * 1000) {
        activeCleanMs += gap;
      }
    }
  }

  // Fallback scan duration from index timestamps if not explicitly passed
  let computedScanMs = scanDurationMs;
  if (computedScanMs === null) {
    const scanTs = Object.values(index.items || {})
      .map((it) => Date.parse(it.scannedAt))
      .filter((t) => Number.isFinite(t))
      .sort((a, b) => a - b);
    if (scanTs.length >= 2) {
      computedScanMs = scanTs[scanTs.length - 1] - scanTs[0];
    }
  }

  const totalTaskMs = (computedScanMs || 0) + activeCleanMs + (emptyDurationMs || 0);

  // Storage delta calculations (both total account storage and Google Photos-specific storage)
  const usedBeforeGB = storageBefore?.usedGB ?? null;
  const usedAfterGB = storageAfter?.usedGB ?? null;
  const photosBeforeGB = storageBefore?.photosGB ?? null;
  const photosAfterGB = storageAfter?.photosGB ?? null;
  const totalQuotaGB = storageAfter?.totalGB ?? storageBefore?.totalGB ?? null;

  let freedGB = null;
  let photosFreedGB = null;
  let pctUsedReduction = null;
  let pctPhotosReduction = null;
  let pctTotalQuotaGained = null;
  let avgMBPerFile = null;

  if (usedBeforeGB !== null && usedAfterGB !== null) {
    freedGB = Number(Math.max(0, usedBeforeGB - usedAfterGB).toFixed(4));
    if (usedBeforeGB > 0) {
      pctUsedReduction = Number(((freedGB / usedBeforeGB) * 100).toFixed(2));
    }
    if (totalQuotaGB && totalQuotaGB > 0) {
      pctTotalQuotaGained = Number(((freedGB / totalQuotaGB) * 100).toFixed(2));
    }
  }

  if (photosBeforeGB !== null && photosAfterGB !== null) {
    photosFreedGB = Number(Math.max(0, photosBeforeGB - photosAfterGB).toFixed(4));
    if (photosBeforeGB > 0) {
      pctPhotosReduction = Number(((photosFreedGB / photosBeforeGB) * 100).toFixed(2));
    }
  }

  const effectiveFreedGB = (photosFreedGB && photosFreedGB > 0) ? photosFreedGB : freedGB;
  if (trashedEntries.length > 0 && effectiveFreedGB && effectiveFreedGB > 0) {
    avgMBPerFile = Number(((effectiveFreedGB * 1024) / trashedEntries.length).toFixed(2));
  }

  // Heuristic approximate size range when Google Photos hasn't finished recalculating quota yet
  // Typical Google Photos averages: ~2.5 MB/photo, ~25 MB/video (conservative low: 1.5 MB/photo, 12 MB/video)
  const estLowGB = Number(((photoTrashed * 1.5 + videoTrashed * 12) / 1024).toFixed(2));
  const estHighGB = Number(((photoTrashed * 3.5 + videoTrashed * 35) / 1024).toFixed(2));

  const nowIso = new Date().toISOString();
  const stamp = nowIso.replace(/[:.]/g, '-').slice(0, 19);
  const jsonPath = path.join(LOGS_DIR, `cleanup-report-${stamp}.json`);
  const mdPath = path.join(LOGS_DIR, `cleanup-report-${stamp}.md`);

  const reportData = {
    generatedAt: nowIso,
    library: {
      totalIndexed,
      totalQueued,
      trashedCount: trashedEntries.length,
      photoTrashed,
      videoTrashed,
      skippedCount: skippedEntries.length,
      failedCount: failedEntries.length,
      successRatePct:
        totalQueued > 0
          ? Number((((trashedEntries.length + skippedEntries.length) / totalQueued) * 100).toFixed(2))
          : 0,
    },
    timing: {
      scanDurationMs: computedScanMs,
      scanDurationHuman: formatDuration(computedScanMs),
      activeCleanDurationMs: activeCleanMs,
      activeCleanDurationHuman: formatDuration(activeCleanMs),
      wallCleanDurationMs: wallCleanMs,
      wallCleanDurationHuman: formatDuration(wallCleanMs),
      emptyTrashDurationMs: emptyDurationMs,
      emptyTrashDurationHuman: formatDuration(emptyDurationMs),
      totalTaskDurationMs: totalTaskMs,
      totalTaskDurationHuman: formatDuration(totalTaskMs),
      avgFilesPerMin:
        activeCleanMs > 0
          ? Number((trashedEntries.length / (activeCleanMs / 60000)).toFixed(2))
          : null,
    },
    storage: {
      before: storageBefore,
      after: storageAfter,
      freedGB,
      photosFreedGB,
      pctUsedReduction,
      pctPhotosReduction,
      pctTotalQuotaGained,
      avgMBPerFile,
      heuristicEstimateGB: {
        low: estLowGB,
        high: estHighGB,
        note: 'Estimativa heuristica baseada na proporcao de fotos e videos caso o Google ainda esteja recalculando a cota em segundo plano.',
      },
    },
    trashAction: {
      trashEmptied,
      trashAlreadyEmpty,
      notes: emptyTrashNotes,
    },
  };

  const mdLines = [
    '# Relatorio de Eficacia — Google Photos Deduper',
    '',
    `- **Gerado em:** ${nowIso}`,
    '',
    '## 1. Resumo da Limpeza',
    `- **Total de itens varridos na biblioteca:** ${totalIndexed.toLocaleString('pt-BR')}`,
    `- **Itens na fila de duplicatas aprovada:** ${totalQueued.toLocaleString('pt-BR')}`,
    `- **Movidos para a Lixeira com sucesso:** ${trashedEntries.length.toLocaleString('pt-BR')} (${photoTrashed.toLocaleString('pt-BR')} fotos, ${videoTrashed.toLocaleString('pt-BR')} videos)`,
    `- **Ja ausentes / pulados:** ${skippedEntries.length.toLocaleString('pt-BR')}`,
    `- **Falhas restantes:** ${failedEntries.length.toLocaleString('pt-BR')}`,
    `- **Taxa de sucesso:** ${reportData.library.successRatePct}%`,
    `- **Lixeira esvaziada permanentemente:** ${trashEmptied ? 'Sim' : trashAlreadyEmpty ? 'Ja estava vazia' : 'Nao'}`,
    ...(emptyTrashNotes.length ? [`- **Observacoes da Lixeira:** ${emptyTrashNotes.join(' | ')}`] : []),
    '',
    '## 2. Ganho de Espaco (Antes vs. Depois)',
    `- **Armazenamento TOTAL ANTES de esvaziar a Lixeira:** ${formatGB(usedBeforeGB)}${totalQuotaGB ? ` de ${formatGB(totalQuotaGB)}` : ''}${storageBefore?.matchedQuotaLine ? ` (\`${storageBefore.matchedQuotaLine}\`)` : ''}`,
    `- **Armazenamento TOTAL DEPOIS de esvaziar a Lixeira:** ${formatGB(usedAfterGB)}${totalQuotaGB ? ` de ${formatGB(totalQuotaGB)}` : ''}${storageAfter?.matchedQuotaLine ? ` (\`${storageAfter.matchedQuotaLine}\`)` : ''}`,
    `- **Google Fotos ANTES -> DEPOIS:** ${formatGB(photosBeforeGB)} -> ${formatGB(photosAfterGB)}`,
    `- **Espaco liberado medido (Conta Total / Google Fotos):** ${freedGB !== null ? formatGB(freedGB) : 'N/D'} / ${photosFreedGB !== null ? formatGB(photosFreedGB) : 'N/D'}`,
    `- **Reducao no Google Fotos (% de ganho):** ${pctPhotosReduction !== null ? `${pctPhotosReduction}%` : 'N/D'}`,
    `- **Reducao sobre o espaco total usado:** ${pctUsedReduction !== null ? `${pctUsedReduction}%` : 'N/D'}`,
    `- **Ganho sobre a cota total da conta:** ${pctTotalQuotaGained !== null ? `${pctTotalQuotaGained}%` : 'N/D'}`,
    `- **Tamanho medio por arquivo excluido (medido):** ${avgMBPerFile !== null ? `${avgMBPerFile} MB` : 'N/D'}`,
    `- **Estimativa aproximada pelo volume (${photoTrashed} fotos + ${videoTrashed} videos):** ~${estLowGB} GB a ~${estHighGB} GB *(referencia enquanto o Google conclui o recalculo assincrono da cota para 8.647 arquivos)*`,
    '',
    '## 3. Tempo Total da Tarefa',
    `- **Tempo de varredura (scan):** ${reportData.timing.scanDurationHuman}`,
    `- **Tempo ativo de limpeza (movendo para Lixeira):** ${reportData.timing.activeCleanDurationHuman}`,
    `- **Tempo total corrido da limpeza (wall-clock):** ${reportData.timing.wallCleanDurationHuman}`,
    `- **Tempo de esvaziamento da Lixeira e afericao:** ${reportData.timing.emptyTrashDurationHuman}`,
    `- **Tempo total consolidado (scan + limpeza + lixeira):** ${reportData.timing.totalTaskDurationHuman}`,
    `- **Velocidade media de exclusao:** ${reportData.timing.avgFilesPerMin ?? 'N/D'} arquivos/minuto`,
    '',
  ];

  await writeJsonAtomic(jsonPath, reportData);
  await fs.writeFile(mdPath, mdLines.join('\n'), 'utf8');

  console.log(`\n[report] Relatorio salvo em:\n  - ${mdPath}\n  - ${jsonPath}\n`);

  return {
    reportData,
    jsonPath,
    mdPath,
  };
}
