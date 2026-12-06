import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const THUMBS_DIR = path.join(DATA_DIR, 'thumbs');
export const INDEX_FILE = path.join(DATA_DIR, 'index.json');
export const QUEUE_FILE = path.join(DATA_DIR, 'delete-queue.json');
export const DELETED_LOG_FILE = path.join(DATA_DIR, 'deleted-log.json');
export const CHROME_PROFILE_DIR = path.join(ROOT_DIR, '.chrome-profile');

export const DEFAULTS = {
  photosUrl: 'https://photos.google.com/',
  reviewPort: 3456,
  // 128-bit dHash Hamming distance threshold (0 = identical, 128 = opposite)
  // Typical values: 8 (strict/recompressed), 14 (balanced), 22 (burst/near-similar)
  hammingThreshold: 14,
  // 4x4 RGB mean absolute difference threshold (0..255)
  // Prevents false positives between images with similar shapes but different colors
  colorThreshold: 24,
  // Maximum allowed relative aspect-ratio difference (0.15 = 15%)
  aspectRatioTolerance: 0.15,
  // Keep photos and videos in separate buckets so Live/Motion photo + video pairs don't collide
  separateVideos: true,
  scrollStepPx: 750,
  scrollDelayMs: 900,
  maxStagnantScrolls: 14,
  checkpointEvery: 25,
  cleanDelayMs: 1800,
};
