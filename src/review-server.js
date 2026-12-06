import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, INDEX_FILE } from './config.js';
import {
  loadIndex,
  loadQueue,
  saveQueue,
  loadDeletedLog,
  getThumbPath,
} from './storage.js';
import { findDuplicateGroups } from './deduper.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_HTML_PATH = path.join(__dirname, 'review-ui.html');

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readBodyJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

export async function startReviewServer({ port = DEFAULTS.reviewPort } = {}) {
  let cachedIndex = await loadIndex();
  let cachedIndexMtime = (await fs.stat(INDEX_FILE).catch(() => null))?.mtimeMs || 0;
  let lastQueryKey = null;
  let lastQueryPayload = null;

  const totalIndexed = Object.keys(cachedIndex.items).length;

  if (totalIndexed === 0) {
    console.log('[review] Nenhum item indexado encontrado em data/index.json.');
    console.log('[review] Execute primeiro: npm run scan');
    return null;
  }

  const getFreshIndex = async () => {
    const stat = await fs.stat(INDEX_FILE).catch(() => null);
    const mtime = stat?.mtimeMs || 0;
    if (mtime !== cachedIndexMtime) {
      cachedIndex = await loadIndex();
      cachedIndexMtime = mtime;
      lastQueryKey = null;
      lastQueryPayload = null;
    }
    return cachedIndex;
  };

  const uiHtml = await fs.readFile(UI_HTML_PATH, 'utf8');

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);

      if (req.method === 'GET' && reqUrl.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(uiHtml);
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname.startsWith('/thumbs/')) {
        const key = decodeURIComponent(reqUrl.pathname.slice('/thumbs/'.length)).replace(/\.jpg$/, '');
        const filePath = getThumbPath(key);
        try {
          const buf = await fs.readFile(filePath);
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'public, max-age=86400',
          });
          res.end(buf);
        } catch {
          res.writeHead(404);
          res.end('Not found');
        }
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/groups') {
        const hammingThreshold = Number(reqUrl.searchParams.get('hamming') ?? DEFAULTS.hammingThreshold);
        const colorThreshold = Number(reqUrl.searchParams.get('color') ?? DEFAULTS.colorThreshold);
        const separateVideos = reqUrl.searchParams.get('separateVideos') !== 'false';
        const sameDayOnly = reqUrl.searchParams.get('sameDayOnly') === 'true';

        const [freshIndex, deletedLog, existingQueue] = await Promise.all([
          getFreshIndex(),
          loadDeletedLog(),
          loadQueue(),
        ]);

        const excludeDeletedKeys = new Set(
          Object.entries(deletedLog.entries || {})
            .filter(([, entry]) => entry.status === 'trashed' || entry.status === 'already_gone')
            .map(([k]) => k)
        );

        const queryKey = `${cachedIndexMtime}|${excludeDeletedKeys.size}|${hammingThreshold}|${colorThreshold}|${separateVideos}|${sameDayOnly}`;
        if (queryKey === lastQueryKey && lastQueryPayload) {
          sendJson(res, 200, {
            ...lastQueryPayload,
            savedQueueCount: (existingQueue.items || []).length,
          });
          return;
        }

        const t0 = Date.now();
        const result = findDuplicateGroups(freshIndex.items, {
          hammingThreshold,
          colorThreshold,
          separateVideos,
          sameDayOnly,
          excludeDeletedKeys,
        });
        const computeMs = Date.now() - t0;

        lastQueryKey = queryKey;
        lastQueryPayload = {
          ...result,
          computeMs,
          alreadyDeletedCount: excludeDeletedKeys.size,
          savedQueueCount: (existingQueue.items || []).length,
          settings: {
            hammingThreshold,
            colorThreshold,
            separateVideos,
            sameDayOnly,
          },
        };

        sendJson(res, 200, lastQueryPayload);
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/queue') {
        const body = await readBodyJson(req);
        const items = Array.isArray(body.items) ? body.items : [];
        const settings = body.settings || null;

        // Deduplicate by mediaKey
        const uniqueMap = new Map();
        for (const it of items) {
          if (it && it.mediaKey && it.url) {
            uniqueMap.set(it.mediaKey, {
              mediaKey: it.mediaKey,
              url: it.url,
              ariaLabel: it.ariaLabel || '',
              mediaType: it.mediaType || 'photo',
              groupId: it.groupId || null,
            });
          }
        }

        const queueList = Array.from(uniqueMap.values());
        await saveQueue({
          settings,
          items: queueList,
        });

        sendJson(res, 200, {
          ok: true,
          savedCount: queueList.length,
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

  console.log('\n====================================================================');
  console.log(` Revisao visual ativa em: http://127.0.0.1:${port}`);
  console.log(' Abra esse endereco no navegador para conferir os grupos lado a lado.');
  console.log(' Clique em "Salvar Fila para Lixeira" quando terminar.');
  console.log(' Pressione Ctrl+C aqui para encerrar o servidor.');
  console.log('====================================================================\n');

  return server;
}
