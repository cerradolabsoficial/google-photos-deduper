import crypto from 'node:crypto';
import sharp from 'sharp';

// Precomputed 8-bit popcount lookup table for ultra-fast Hamming distance
export const POPCOUNT8 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let x = i;
  let count = 0;
  while (x) {
    count += x & 1;
    x >>>= 1;
  }
  POPCOUNT8[i] = count;
}

function popcount32(x) {
  return (
    POPCOUNT8[x & 0xff] +
    POPCOUNT8[(x >>> 8) & 0xff] +
    POPCOUNT8[(x >>> 16) & 0xff] +
    POPCOUNT8[(x >>> 24) & 0xff]
  );
}

/**
 * Computes a 64-bit horizontal dHash (9x8 grayscale) and 64-bit vertical dHash (8x9 grayscale),
 * returning a 32-char hex string (128 bits total) + 4x4 RGB color fingerprint (base64).
 */
export async function computeImageFingerprint(imageBuffer, { saveThumbWidth = 320 } = {}) {
  const base = sharp(imageBuffer, { failOn: 'none' }).rotate();
  const metadata = await base.metadata();
  const width = metadata.width || 0;
  const height = metadata.height || 0;
  const aspectRatio = width > 0 && height > 0 ? Number((width / height).toFixed(4)) : 1;

  // Run all sharp pipelines in parallel on the rotated image
  const [horizBuf, vertBuf, colorBuf, thumbBuffer] = await Promise.all([
    sharp(imageBuffer, { failOn: 'none' })
      .rotate()
      .greyscale()
      .resize(9, 8, { fit: 'fill', kernel: sharp.kernel.mitchell })
      .raw()
      .toBuffer(),
    sharp(imageBuffer, { failOn: 'none' })
      .rotate()
      .greyscale()
      .resize(8, 9, { fit: 'fill', kernel: sharp.kernel.mitchell })
      .raw()
      .toBuffer(),
    sharp(imageBuffer, { failOn: 'none' })
      .rotate()
      .removeAlpha()
      .resize(4, 4, { fit: 'fill', kernel: sharp.kernel.mitchell })
      .raw()
      .toBuffer(),
    sharp(imageBuffer, { failOn: 'none' })
      .rotate()
      .resize({ width: saveThumbWidth, height: saveThumbWidth, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78, mozjpeg: true })
      .toBuffer(),
  ]);

  // 64-bit horizontal gradient hash
  let hBits = 0n;
  for (let y = 0; y < 8; y++) {
    const rowOffset = y * 9;
    for (let x = 0; x < 8; x++) {
      hBits = (hBits << 1n) | (horizBuf[rowOffset + x] > horizBuf[rowOffset + x + 1] ? 1n : 0n);
    }
  }

  // 64-bit vertical gradient hash
  let vBits = 0n;
  for (let y = 0; y < 8; y++) {
    const rowOffset = y * 8;
    const nextRowOffset = (y + 1) * 8;
    for (let x = 0; x < 8; x++) {
      vBits = (vBits << 1n) | (vertBuf[rowOffset + x] > vertBuf[nextRowOffset + x] ? 1n : 0n);
    }
  }

  const dhash = hBits.toString(16).padStart(16, '0') + vBits.toString(16).padStart(16, '0');
  const colorSig = colorBuf.toString('base64');
  const sha256 = crypto.createHash('sha256').update(imageBuffer).digest('hex');

  return {
    dhash,
    colorSig,
    sha256,
    width,
    height,
    aspectRatio,
    thumbBuffer,
  };
}

/**
 * Unpacks a 32-char hex string (128-bit hash) into 4 uint32 words in a target Uint32Array at offset.
 */
export function writeHex128ToU32Array(hex, target, offset) {
  target[offset] = parseInt(hex.slice(0, 8), 16) >>> 0;
  target[offset + 1] = parseInt(hex.slice(8, 16), 16) >>> 0;
  target[offset + 2] = parseInt(hex.slice(16, 24), 16) >>> 0;
  target[offset + 3] = parseInt(hex.slice(24, 32), 16) >>> 0;
}

/**
 * Fast Hamming distance between two 128-bit hashes stored in a flat Uint32Array.
 */
export function hammingDistanceU32x4(arr, offsetA, offsetB) {
  return (
    popcount32((arr[offsetA] ^ arr[offsetB]) >>> 0) +
    popcount32((arr[offsetA + 1] ^ arr[offsetB + 1]) >>> 0) +
    popcount32((arr[offsetA + 2] ^ arr[offsetB + 2]) >>> 0) +
    popcount32((arr[offsetA + 3] ^ arr[offsetB + 3]) >>> 0)
  );
}

/**
 * Convenience Hamming distance between two 32-char hex 128-bit hashes.
 */
export function hammingDistance128(hexA, hexB) {
  const buf = new Uint32Array(8);
  writeHex128ToU32Array(hexA, buf, 0);
  writeHex128ToU32Array(hexB, buf, 4);
  return hammingDistanceU32x4(buf, 0, 4);
}

export function decodeColorSig(base64Str) {
  return Buffer.from(base64Str, 'base64');
}

/**
 * Mean Absolute Difference across RGB channels of two 4x4x3 color signatures (0..255).
 */
export function colorDistanceRGB(bufA, bufB) {
  const len = Math.min(bufA.length, bufB.length);
  if (len === 0) return 255;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += Math.abs(bufA[i] - bufB[i]);
  }
  return sum / len;
}
