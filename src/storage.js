import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DATA_DIR,
  THUMBS_DIR,
  INDEX_FILE,
  QUEUE_FILE,
  DELETED_LOG_FILE,
} from './config.js';

export async function ensureDataDirs() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(THUMBS_DIR, { recursive: true });
}

export async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
}

export async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return fallback;
    }
    throw err;
  }
}

export async function loadIndex() {
  const data = await readJsonSafe(INDEX_FILE, null);
  if (!data || typeof data !== 'object' || !data.items) {
    return {
      version: 1,
      updatedAt: null,
      items: {},
    };
  }
  return data;
}

export async function saveIndex(index) {
  index.updatedAt = new Date().toISOString();
  await writeJsonAtomic(INDEX_FILE, index);
}

export function sanitizeMediaKey(mediaKey) {
  return String(mediaKey).replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function getThumbPath(mediaKey) {
  return path.join(THUMBS_DIR, `${sanitizeMediaKey(mediaKey)}.jpg`);
}

export async function loadQueue() {
  return readJsonSafe(QUEUE_FILE, {
    createdAt: null,
    settings: null,
    items: [],
  });
}

export async function saveQueue(queue) {
  queue.createdAt = new Date().toISOString();
  await writeJsonAtomic(QUEUE_FILE, queue);
}

export async function loadDeletedLog() {
  return readJsonSafe(DELETED_LOG_FILE, {
    updatedAt: null,
    entries: {},
  });
}

export async function saveDeletedLog(log) {
  log.updatedAt = new Date().toISOString();
  await writeJsonAtomic(DELETED_LOG_FILE, log);
}
