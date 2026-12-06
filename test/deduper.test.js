import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  computeImageFingerprint,
  hammingDistance128,
  decodeColorSig,
  colorDistanceRGB,
} from '../src/hasher.js';
import {
  parseAriaLabel,
  sortGroupBestFirst,
  findDuplicateGroups,
} from '../src/deduper.js';
import { extractMediaKeyFromHref } from '../src/scanner.js';
import { sortQueueItems } from '../src/cleaner.js';
import { parseSizeToGB, parseStorageText } from '../src/empty-trash.js';

/**
 * Generates a synthetic patterned RGB image buffer (non-uniform gradients + shapes)
 * so perceptual hashing can be tested deterministically without external files.
 */
async function createSyntheticImage({ width = 320, height = 240, variant = 'sunset', quality = 90 } = {}) {
  const raw = Buffer.alloc(width * height * 3);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const nx = x / width;
      const ny = y / height;

      let r = 0;
      let g = 0;
      let b = 0;

      if (variant === 'sunset') {
        // Bright orange sun top-left, dark blue sea at bottom
        const dx = nx - 0.25;
        const dy = ny - 0.25;
        const sun = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy) * 3);
        r = Math.min(255, Math.round(40 + sun * 215 + (1 - ny) * 90));
        g = Math.min(255, Math.round(30 + sun * 150 + (ny < 0.6 ? 40 : 10)));
        b = Math.min(255, Math.round(ny > 0.6 ? 130 + (1 - nx) * 60 : 50));
      } else if (variant === 'sunset_shifted_color') {
        // Same brightness gradient as sunset, but green/purple color palette (tests color filter!)
        const dx = nx - 0.25;
        const dy = ny - 0.25;
        const sun = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy) * 3);
        r = Math.min(255, Math.round(ny > 0.6 ? 130 + (1 - nx) * 60 : 50));
        g = Math.min(255, Math.round(40 + sun * 215 + (1 - ny) * 90));
        b = Math.min(255, Math.round(30 + sun * 150 + (ny < 0.6 ? 40 : 10)));
      } else if (variant === 'checker') {
        // High-contrast diagonal/checker pattern (completely different structure)
        const block = ((Math.floor(nx * 6) + Math.floor(ny * 6)) % 2) === 0;
        r = block ? 230 : 20;
        g = block ? 230 : 40;
        b = block ? 210 : 80;
      }

      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
    }
  }

  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality })
    .toBuffer();
}

test('computeImageFingerprint detects resized and recompressed WhatsApp-like duplicates', async () => {
  const original = await createSyntheticImage({ width: 400, height: 300, variant: 'sunset', quality: 95 });
  // Simulate WhatsApp / Google Photos Storage Saver: resize + aggressive JPEG recompression
  const compressed = await sharp(original)
    .resize(200, 150)
    .jpeg({ quality: 45 })
    .toBuffer();
  const different = await createSyntheticImage({ width: 400, height: 300, variant: 'checker', quality: 90 });

  const fpOrig = await computeImageFingerprint(original);
  const fpComp = await computeImageFingerprint(compressed);
  const fpDiff = await computeImageFingerprint(different);

  const distSame = hammingDistance128(fpOrig.dhash, fpComp.dhash);
  const colSame = colorDistanceRGB(decodeColorSig(fpOrig.colorSig), decodeColorSig(fpComp.colorSig));

  const distDiff = hammingDistance128(fpOrig.dhash, fpDiff.dhash);

  assert.ok(distSame <= 8, `Expected low dHash distance for recompressed copy, got ${distSame}`);
  assert.ok(colSame <= 6, `Expected low color distance for recompressed copy, got ${colSame}`);
  assert.ok(distDiff >= 25, `Expected high dHash distance for unrelated image, got ${distDiff}`);
});

test('color signature prevents false positives between different color palettes', async () => {
  const sunset = await createSyntheticImage({ variant: 'sunset' });
  const greenVersion = await createSyntheticImage({ variant: 'sunset_shifted_color' });

  const fp1 = await computeImageFingerprint(sunset);
  const fp2 = await computeImageFingerprint(greenVersion);

  const colDist = colorDistanceRGB(decodeColorSig(fp1.colorSig), decodeColorSig(fp2.colorSig));
  assert.ok(colDist > 30, `Expected high RGB color distance, got ${colDist}`);
});

test('parseAriaLabel parses Portuguese and English Google Photos labels', () => {
  const ptPhoto = parseAriaLabel('Foto - Paisagem - 12 de ago. de 2024 14:32:10');
  assert.equal(ptPhoto.mediaType, 'photo');
  assert.equal(ptPhoto.capturedDateKey, '2024-08-12');

  const ptVideo = parseAriaLabel('Vídeo - 0:23 - 3 de jan. de 2023, 09:15:00');
  assert.equal(ptVideo.mediaType, 'video');
  assert.equal(ptVideo.capturedDateKey, '2023-01-03');

  const enPhoto = parseAriaLabel('Photo - Landscape - Aug 12, 2024, 2:32:10 PM');
  assert.equal(enPhoto.mediaType, 'photo');
  assert.equal(enPhoto.capturedDateKey, '2024-08-12');
  assert.equal(new Date(enPhoto.capturedAtMs).getUTCHours(), 14);

  const enVideo = parseAriaLabel('Video - 0:12 - January 3, 2023, 9:15:00 AM');
  assert.equal(enVideo.mediaType, 'video');
  assert.equal(enVideo.capturedDateKey, '2023-01-03');
});

test('findDuplicateGroups clusters duplicates, keeps best copy, and separates videos', async () => {
  const imgA1 = await createSyntheticImage({ width: 400, height: 300, variant: 'sunset', quality: 95 });
  const imgA2 = await createSyntheticImage({ width: 200, height: 150, variant: 'sunset', quality: 45 });
  const imgB = await createSyntheticImage({ width: 400, height: 300, variant: 'checker', quality: 90 });

  const [fpA1, fpA2, fpB] = await Promise.all([
    computeImageFingerprint(imgA1),
    computeImageFingerprint(imgA2),
    computeImageFingerprint(imgB),
  ]);

  const items = {
    key_orig: {
      mediaKey: 'key_orig',
      url: 'https://photos.google.com/photo/key_orig',
      ariaLabel: 'Foto - 10 de ago. de 2024 10:00:00',
      mediaType: 'photo',
      capturedAtMs: Date.UTC(2024, 7, 10, 10, 0, 0),
      capturedDateKey: '2024-08-10',
      width: 400,
      height: 300,
      aspectRatio: fpA1.aspectRatio,
      dhash: fpA1.dhash,
      colorSig: fpA1.colorSig,
      sha256: fpA1.sha256,
      scanOrder: 2,
    },
    key_wa_copy: {
      mediaKey: 'key_wa_copy',
      url: 'https://photos.google.com/photo/key_wa_copy',
      ariaLabel: 'Foto - 12 de ago. de 2024 15:00:00',
      mediaType: 'photo',
      capturedAtMs: Date.UTC(2024, 7, 12, 15, 0, 0),
      capturedDateKey: '2024-08-12',
      width: 200,
      height: 150,
      aspectRatio: fpA2.aspectRatio,
      dhash: fpA2.dhash,
      colorSig: fpA2.colorSig,
      sha256: fpA2.sha256,
      scanOrder: 1,
    },
    key_video_same_frame: {
      mediaKey: 'key_video_same_frame',
      url: 'https://photos.google.com/photo/key_video_same_frame',
      ariaLabel: 'Vídeo - 0:10 - 10 de ago. de 2024 10:00:00',
      mediaType: 'video',
      capturedAtMs: Date.UTC(2024, 7, 10, 10, 0, 0),
      capturedDateKey: '2024-08-10',
      width: 400,
      height: 300,
      aspectRatio: fpA1.aspectRatio,
      dhash: fpA1.dhash,
      colorSig: fpA1.colorSig,
      sha256: fpA1.sha256,
      scanOrder: 3,
    },
    key_unique: {
      mediaKey: 'key_unique',
      url: 'https://photos.google.com/photo/key_unique',
      ariaLabel: 'Foto - 15 de ago. de 2024 12:00:00',
      mediaType: 'photo',
      capturedAtMs: Date.UTC(2024, 7, 15, 12, 0, 0),
      capturedDateKey: '2024-08-15',
      width: 400,
      height: 300,
      aspectRatio: fpB.aspectRatio,
      dhash: fpB.dhash,
      colorSig: fpB.colorSig,
      sha256: fpB.sha256,
      scanOrder: 4,
    },
  };

  const result = findDuplicateGroups(items, { separateVideos: true });
  assert.equal(result.stats.groupCount, 1);
  assert.equal(result.stats.recommendedTrashCount, 1);

  const grp = result.groups[0];
  assert.equal(grp.items.length, 2);
  // Higher resolution original should be kept; lower resolution copy marked for trash
  assert.equal(grp.items[0].mediaKey, 'key_orig');
  assert.equal(grp.items[0].recommendedAction, 'keep');
  assert.equal(grp.items[1].mediaKey, 'key_wa_copy');
  assert.equal(grp.items[1].recommendedAction, 'trash');
});

test('sortGroupBestFirst keeps oldest when resolutions match', () => {
  const sorted = sortGroupBestFirst([
    { mediaKey: 'newer', width: 300, height: 200, capturedAtMs: 2000, scanOrder: 1 },
    { mediaKey: 'older', width: 300, height: 200, capturedAtMs: 1000, scanOrder: 2 },
  ]);
  assert.equal(sorted[0].mediaKey, 'older');
});

test('extractMediaKeyFromHref handles relative and absolute Google Photos links', () => {
  const rel = extractMediaKeyFromHref('./photo/AF1QipM_abc-123');
  assert.equal(rel.mediaKey, 'AF1QipM_abc-123');
  assert.equal(rel.url, 'https://photos.google.com/photo/AF1QipM_abc-123');

  const abs = extractMediaKeyFromHref('https://photos.google.com/u/1/photo/AF1QipXYZ987');
  assert.equal(abs.mediaKey, 'AF1QipXYZ987');
  assert.equal(abs.url, 'https://photos.google.com/u/1/photo/AF1QipXYZ987');
});

test('sortQueueItems sorts oldest-first using Portuguese/English ariaLabel timestamps', () => {
  const input = [
    { mediaKey: 'c', ariaLabel: 'Foto - 10 de dez. de 2025, 10:00:00' },
    { mediaKey: 'a', ariaLabel: 'Foto - 19 de set. de 2013, 12:40:36' },
    { mediaKey: 'd', ariaLabel: 'Sem data' },
    { mediaKey: 'b', ariaLabel: 'Foto - 7 de fev. de 2019, 14:57:04' },
  ];
  const oldest = sortQueueItems(input, 'oldest').map((x) => x.mediaKey);
  assert.deepEqual(oldest, ['a', 'b', 'c', 'd']);

  const newest = sortQueueItems(input, 'newest').map((x) => x.mediaKey);
  assert.deepEqual(newest, ['c', 'b', 'a', 'd']);
});

test('parseSizeToGB and parseStorageText parse Portuguese and English Google Photos quota strings', () => {
  assert.equal(parseSizeToGB('142,5 GB'), 142.5);
  assert.equal(parseSizeToGB('512 MB'), 0.5);
  assert.equal(parseSizeToGB('2 TB'), 2048);

  const pt = parseStorageText('Armazenamento\n142,3 GB de 200 GB usados\nGoogle Fotos 118,4 GB');
  assert.equal(pt.usedGB, 142.3);
  assert.equal(pt.totalGB, 200);
  assert.equal(pt.photosGB, 118.4);

  const en = parseStorageText('Storage\n1.25 TB of 2 TB used\nGoogle Photos 980.5 GB');
  assert.equal(en.usedGB, 1280);
  assert.equal(en.totalGB, 2048);
  assert.equal(en.photosGB, 980.5);
});
