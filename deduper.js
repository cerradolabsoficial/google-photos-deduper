#!/usr/bin/env node
import { DEFAULTS } from './src/config.js';
import { loadIndex, loadQueue, loadDeletedLog } from './src/storage.js';
import { findDuplicateGroups } from './src/deduper.js';
import { runScan } from './src/scanner.js';
import { startReviewServer } from './src/review-server.js';
import { runClean } from './src/cleaner.js';
import { runEmptyTrashAndReport, generateEfficacyReport } from './src/empty-trash.js';

function parseArgs(argv) {
  const command = argv[0] || 'help';
  const flags = {};

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
    } else {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    }
  }

  return { command, flags };
}

function printHelp() {
  console.log(`
Google Photos Deduper (sem Google Takeout)
------------------------------------------
Uso:
  node deduper.js scan [opcoes]         Varre sua galeria no Google Fotos e indexa hashes perceptuais
  node deduper.js review [opcoes]       Abre interface web local para revisar duplicatas lado a lado
  node deduper.js clean [opcoes]        Move itens aprovados na fila para a Lixeira do Google Fotos
  node deduper.js empty-trash [opcoes]  Esvazia a Lixeira (requer --confirm-permanent) e gera relatorio
  node deduper.js report                Gera relatorio de eficacia em logs/ com base nos dados atuais
  node deduper.js status                Mostra resumo do indice, duplicatas e fila atual

Opcoes de "scan":
  --max <N>               Limita a quantidade de novos itens indexados nesta execucao
  --fresh                 Ignora indice anterior e recomeca do zero
  --cdp <URL>             Conecta a um Chrome ja aberto (ex: http://localhost:9222)
  --scroll-delay <ms>     Atraso entre rolagens (padrao: ${DEFAULTS.scrollDelayMs})
  --scroll-step <px>      Pixels por rolagem (padrao: ${DEFAULTS.scrollStepPx})

Opcoes de "review":
  --port <N>              Porta do servidor local (padrao: ${DEFAULTS.reviewPort})

Opcoes de "clean":
  --dry-run               Simula a limpeza sem mover nada para a lixeira
  --limit <N>             Processa no maximo N itens no total (otimo para testar)
  --batch-size <N>        Divide em lotes de N itens (fecha/reabre o Chrome entre lotes)
  --batch-pause <seg>     Pausa em segundos entre cada lote (padrao: 0)
  --order <modo>          Ordenacao: oldest (mais antigos), newest (mais recentes), queue (padrao)
  --delay <ms>            Atraso entre itens em ms (padrao: ${DEFAULTS.cleanDelayMs})
  --cdp <URL>             Conecta a um Chrome ja aberto (ex: http://localhost:9222)

Opcoes de "empty-trash":
  --confirm-permanent     Obrigatorio para confirmar exclusao definitiva da Lixeira
  --wait <seg>            Segundos aguardando recalculo de cota apos esvaziar (padrao: 90)
  --cdp <URL>             Conecta a um Chrome ja aberto (ex: http://localhost:9222)

Fluxo recomendado:
  1) npm run scan
  2) npm run review
  3) npm run clean:dry -- --limit 5
  4) npm run clean
`);
}

async function showStatus() {
  const [index, queue, deletedLog] = await Promise.all([
    loadIndex(),
    loadQueue(),
    loadDeletedLog(),
  ]);

  const totalIndexed = Object.keys(index.items || {}).length;
  const entries = Object.values(deletedLog.entries || {});
  const trashedCount = entries.filter((e) => e.status === 'trashed').length;
  const failedCount = entries.filter((e) => e.status === 'failed').length;
  const excludeDeletedKeys = new Set(
    Object.entries(deletedLog.entries || {})
      .filter(([, e]) => e.status === 'trashed' || e.status === 'already_gone')
      .map(([k]) => k)
  );

  const preview = findDuplicateGroups(index.items, { excludeDeletedKeys });

  console.log('\n=== Status do Google Photos Deduper ===');
  console.log(`Itens indexados:            ${totalIndexed}`);
  console.log(`Grupos de duplicatas*:      ${preview.stats.groupCount} (${preview.stats.recommendedTrashCount} sugeridos p/ lixeira)`);
  console.log(`Itens na fila de limpeza:   ${(queue.items || []).length}`);
  console.log(`Ja movidos para Lixeira:    ${trashedCount}`);
  console.log(`Falhas registradas:         ${failedCount}`);
  console.log('(*usando configuracao balanceada padrao; ajuste fino em "npm run review")\n');
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));

  switch (command) {
    case 'scan':
      await runScan({
        maxItems: flags.max ? Number(flags.max) : Infinity,
        resume: !flags.fresh,
        cdpUrl: typeof flags.cdp === 'string' ? flags.cdp : null,
        scrollDelayMs: flags['scroll-delay'] ? Number(flags['scroll-delay']) : DEFAULTS.scrollDelayMs,
        scrollStepPx: flags['scroll-step'] ? Number(flags['scroll-step']) : DEFAULTS.scrollStepPx,
      });
      break;

    case 'review':
      await startReviewServer({
        port: flags.port ? Number(flags.port) : DEFAULTS.reviewPort,
      });
      break;

    case 'clean':
      await runClean({
        dryRun: Boolean(flags['dry-run']),
        limit: flags.limit ? Number(flags.limit) : Infinity,
        batchSize: flags['batch-size'] ? Number(flags['batch-size']) : Infinity,
        batchPauseSec: flags['batch-pause'] ? Number(flags['batch-pause']) : 0,
        order: typeof flags.order === 'string' ? flags.order : 'queue',
        delayMs: flags.delay ? Number(flags.delay) : DEFAULTS.cleanDelayMs,
        cdpUrl: typeof flags.cdp === 'string' ? flags.cdp : null,
      });
      break;

    case 'empty-trash':
      await runEmptyTrashAndReport({
        confirmPermanent: Boolean(flags['confirm-permanent']),
        waitAfterEmptySec: flags.wait ? Number(flags.wait) : 90,
        cdpUrl: typeof flags.cdp === 'string' ? flags.cdp : null,
      });
      break;

    case 'report':
      await generateEfficacyReport();
      break;

    case 'status':
      await showStatus();
      break;

    case 'help':
    case '--help':
    case '-h':
    default:
      printHelp();
      break;
  }
}

main().catch((err) => {
  console.error('\n[erro]', err.message || err);
  process.exit(1);
});
