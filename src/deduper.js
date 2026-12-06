import { DEFAULTS } from './config.js';
import {
  writeHex128ToU32Array,
  hammingDistanceU32x4,
  decodeColorSig,
  colorDistanceRGB,
} from './hasher.js';

const PT_MONTHS = {
  jan: 0, janeiro: 0,
  fev: 1, fevereiro: 1,
  mar: 2, marco: 2, 'março': 2,
  abr: 3, abril: 3,
  mai: 4, maio: 4,
  jun: 5, junho: 5,
  jul: 6, julho: 6,
  ago: 7, agosto: 7,
  set: 8, setembro: 8,
  out: 9, outubro: 9,
  nov: 10, novembro: 10,
  dez: 11, dezembro: 11,
};

const EN_MONTHS = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

/**
 * Extracts mediaType ('photo' | 'video') and approximate captured timestamp (ms)
 * from Google Photos aria-label strings in Portuguese or English.
 */
export function parseAriaLabel(label = '') {
  const text = String(label || '').trim();
  const lower = text.toLowerCase();

  let mediaType = 'photo';
  if (/^(v[ií]deo|movie|filme)\b/i.test(lower) || /\b\d+:\d{2}\b/.test(lower)) {
    // Check explicit video keyword first; duration like 0:15 in aria-label also signals video
    if (/^(v[ií]deo|movie|filme)\b/i.test(lower) || /^video\s*-/i.test(lower)) {
      mediaType = 'video';
    }
  }

  let capturedAtMs = null;

  // Portuguese format: "12 de ago. de 2024 14:32:10" or "3 de janeiro de 2023, 09:15"
  const ptMatch = text.match(
    /(\d{1,2})\s+de\s+([a-zç]+)\.?\s+de\s+(\d{4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/i
  );
  if (ptMatch) {
    const day = Number(ptMatch[1]);
    const monthKey = ptMatch[2].toLowerCase();
    const year = Number(ptMatch[3]);
    const hour = ptMatch[4] ? Number(ptMatch[4]) : 0;
    const min = ptMatch[5] ? Number(ptMatch[5]) : 0;
    const sec = ptMatch[6] ? Number(ptMatch[6]) : 0;
    if (monthKey in PT_MONTHS) {
      capturedAtMs = Date.UTC(year, PT_MONTHS[monthKey], day, hour, min, sec);
    }
  }

  // English format: "Aug 12, 2024, 2:32:10 PM" or "January 3, 2023, 09:15:00"
  if (capturedAtMs === null) {
    const enMatch = text.match(
      /([a-z]+)\.?\s+(\d{1,2}),\s+(\d{4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?/i
    );
    if (enMatch) {
      const monthKey = enMatch[1].toLowerCase();
      const day = Number(enMatch[2]);
      const year = Number(enMatch[3]);
      let hour = enMatch[4] ? Number(enMatch[4]) : 0;
      const min = enMatch[5] ? Number(enMatch[5]) : 0;
      const sec = enMatch[6] ? Number(enMatch[6]) : 0;
      const ampm = enMatch[7] ? enMatch[7].toUpperCase() : null;
      if (ampm === 'PM' && hour < 12) hour += 12;
      if (ampm === 'AM' && hour === 12) hour = 0;
      if (monthKey in EN_MONTHS) {
        capturedAtMs = Date.UTC(year, EN_MONTHS[monthKey], day, hour, min, sec);
      }
    }
  }

  return {
    mediaType,
    capturedAtMs,
    capturedDateKey: capturedAtMs ? new Date(capturedAtMs).toISOString().slice(0, 10) : null,
  };
}

/**
 * Ranks items inside a duplicate group so the best original candidate is kept.
 * Prefers:
 *  1) Higher known image/tile pixel area (resolution)
 *  2) Oldest captured timestamp (original upload vs later WhatsApp/re-upload)
 *  3) Deterministic fallback by indexOrder / mediaKey
 */
export function sortGroupBestFirst(groupItems) {
  return [...groupItems].sort((a, b) => {
    const areaA = (a.width || 0) * (a.height || 0);
    const areaB = (b.width || 0) * (b.height || 0);
    // Only prefer higher area if significantly larger (>10% difference)
    if (Math.abs(areaA - areaB) > Math.max(areaA, areaB) * 0.1) {
      return areaB - areaA;
    }

    const tsA = a.capturedAtMs ?? Number.MAX_SAFE_INTEGER;
    const tsB = b.capturedAtMs ?? Number.MAX_SAFE_INTEGER;
    if (tsA !== tsB) {
      return tsA - tsB;
    }

    const orderA = a.scanOrder ?? Number.MAX_SAFE_INTEGER;
    const orderB = b.scanOrder ?? Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) {
      return orderA - orderB;
    }

    return String(a.mediaKey).localeCompare(String(b.mediaKey));
  });
}

/**
 * Finds duplicate groups across all indexed items using 128-bit dHash + 4x4 RGB color distance
 * with anti-chaining clustering.
 */
export function findDuplicateGroups(itemsMapOrArray, options = {}) {
  const {
    hammingThreshold = DEFAULTS.hammingThreshold,
    colorThreshold = DEFAULTS.colorThreshold,
    aspectRatioTolerance = DEFAULTS.aspectRatioTolerance,
    separateVideos = DEFAULTS.separateVideos,
    sameDayOnly = false,
    excludeDeletedKeys = new Set(),
  } = options;

  const rawItems = Array.isArray(itemsMapOrArray)
    ? itemsMapOrArray
    : Object.values(itemsMapOrArray || {});

  const items = rawItems.filter(
    (item) =>
      item &&
      item.mediaKey &&
      item.dhash &&
      item.dhash.length === 32 &&
      item.colorSig &&
      !excludeDeletedKeys.has(item.mediaKey)
  );

  const n = items.length;
  if (n < 2) {
    return {
      totalScanned: n,
      groups: [],
      stats: {
        groupCount: 0,
        duplicateItemsCount: 0,
        recommendedTrashCount: 0,
      },
    };
  }

  // Partition into independent buckets to avoid unnecessary comparisons:
  // - by mediaType when separateVideos is true
  // - by capturedDateKey when sameDayOnly is true
  const buckets = new Map();
  for (let i = 0; i < n; i++) {
    const typeKey = separateVideos ? items[i].mediaType || 'photo' : 'all';
    const dayKey = sameDayOnly && items[i].capturedDateKey ? items[i].capturedDateKey : 'any';
    const bKey = `${typeKey}|${dayKey}`;
    let list = buckets.get(bKey);
    if (!list) {
      list = [];
      buckets.set(bKey, list);
    }
    list.push(i);
  }

  // Pack hashes and color signatures for fast inner loop
  const hashArr = new Uint32Array(n * 4);
  const colorArr = new Array(n);
  const aspectArr = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    writeHex128ToU32Array(items[i].dhash, hashArr, i * 4);
    colorArr[i] = decodeColorSig(items[i].colorSig);
    aspectArr[i] = items[i].aspectRatio || 1;
  }

  // Find candidate matching pairs using aspect-ratio sliding window inside each bucket
  const edges = [];
  const maxArMultiplier =
    aspectRatioTolerance < 0.99 ? 1 / (1 - aspectRatioTolerance) : Number.POSITIVE_INFINITY;

  for (const bucketIndices of buckets.values()) {
    const m = bucketIndices.length;
    if (m < 2) continue;

    // Sort bucket by aspect ratio ascending so inner loop can break early
    bucketIndices.sort((a, b) => aspectArr[a] - aspectArr[b]);

    for (let bi = 0; bi < m; bi++) {
      const i = bucketIndices[bi];
      const offI = i * 4;
      const arI = aspectArr[i];
      const arLimit = arI * maxArMultiplier;
      const colI = colorArr[i];

      for (let bj = bi + 1; bj < m; bj++) {
        const j = bucketIndices[bj];
        if (aspectArr[j] > arLimit) break;

        const hDist = hammingDistanceU32x4(hashArr, offI, j * 4);
        if (hDist > hammingThreshold) continue;

        const cDist = colorDistanceRGB(colI, colorArr[j]);
        if (cDist > colorThreshold) continue;

        edges.push({
          i,
          j,
          hDist,
          cDist,
          // Combined normalized score (0 = exact match, lower = more similar)
          score: hDist / 128 + cDist / 255,
        });
      }
    }
  }

  // Sort edges by best similarity first
  edges.sort((a, b) => a.score - b.score);

  // Anti-chaining clustering: each cluster tracks its anchor (first representative)
  // and only merges another cluster if its anchor is also close enough.
  const clusterOf = new Int32Array(n).fill(-1);
  const clusters = []; // { anchor: idx, members: number[], maxHamming: number, maxColor: number }
  const anchorHammingLimit = Math.ceil(hammingThreshold * 1.25);
  const anchorColorLimit = colorThreshold * 1.25;

  for (const edge of edges) {
    const ci = clusterOf[edge.i];
    const cj = clusterOf[edge.j];

    if (ci === -1 && cj === -1) {
      const id = clusters.length;
      clusters.push({
        anchor: edge.i,
        members: [edge.i, edge.j],
        bestHamming: edge.hDist,
        maxHamming: edge.hDist,
        maxColor: edge.cDist,
      });
      clusterOf[edge.i] = id;
      clusterOf[edge.j] = id;
    } else if (ci !== -1 && cj === -1) {
      const c = clusters[ci];
      const hToAnchor = hammingDistanceU32x4(hashArr, c.anchor * 4, edge.j * 4);
      const cToAnchor = colorDistanceRGB(colorArr[c.anchor], colorArr[edge.j]);
      if (hToAnchor <= anchorHammingLimit && cToAnchor <= anchorColorLimit) {
        c.members.push(edge.j);
        c.maxHamming = Math.max(c.maxHamming, hToAnchor);
        c.maxColor = Math.max(c.maxColor, cToAnchor);
        clusterOf[edge.j] = ci;
      }
    } else if (ci === -1 && cj !== -1) {
      const c = clusters[cj];
      const hToAnchor = hammingDistanceU32x4(hashArr, c.anchor * 4, edge.i * 4);
      const cToAnchor = colorDistanceRGB(colorArr[c.anchor], colorArr[edge.i]);
      if (hToAnchor <= anchorHammingLimit && cToAnchor <= anchorColorLimit) {
        c.members.push(edge.i);
        c.maxHamming = Math.max(c.maxHamming, hToAnchor);
        c.maxColor = Math.max(c.maxColor, cToAnchor);
        clusterOf[edge.i] = cj;
      }
    } else if (ci !== cj) {
      // Merge smaller cluster into larger cluster only if anchors are close enough
      const cA = clusters[ci];
      const cB = clusters[cj];
      if (!cA || !cB) continue;
      const hAnchors = hammingDistanceU32x4(hashArr, cA.anchor * 4, cB.anchor * 4);
      const cAnchors = colorDistanceRGB(colorArr[cA.anchor], colorArr[cB.anchor]);
      if (hAnchors <= anchorHammingLimit && cAnchors <= anchorColorLimit) {
        const [targetId, sourceId] = cA.members.length >= cB.members.length ? [ci, cj] : [cj, ci];
        const target = clusters[targetId];
        const source = clusters[sourceId];
        for (const m of source.members) {
          target.members.push(m);
          clusterOf[m] = targetId;
        }
        target.maxHamming = Math.max(target.maxHamming, source.maxHamming, hAnchors);
        target.maxColor = Math.max(target.maxColor, source.maxColor, cAnchors);
        clusters[sourceId] = null;
      }
    }
  }

  // Build final formatted groups
  const groups = [];
  let duplicateItemsCount = 0;
  let recommendedTrashCount = 0;

  for (const cluster of clusters) {
    if (!cluster || cluster.members.length < 2) continue;

    const rawGroupItems = cluster.members.map((idx) => items[idx]);
    const sorted = sortGroupBestFirst(rawGroupItems);

    const bestHashBuf = new Uint32Array(8);
    writeHex128ToU32Array(sorted[0].dhash, bestHashBuf, 0);
    const bestColor = decodeColorSig(sorted[0].colorSig);

    const enrichedItems = sorted.map((item, pos) => {
      let hammingFromBest = 0;
      let colorFromBest = 0;
      if (pos > 0) {
        writeHex128ToU32Array(item.dhash, bestHashBuf, 4);
        hammingFromBest = hammingDistanceU32x4(bestHashBuf, 0, 4);
        colorFromBest = Number(colorDistanceRGB(bestColor, decodeColorSig(item.colorSig)).toFixed(1));
      }
      const similarityPct = Math.max(
        0,
        Math.min(100, Math.round((1 - (hammingFromBest / 128) * 0.7 - (colorFromBest / 255) * 0.3) * 100))
      );

      return {
        mediaKey: item.mediaKey,
        url: item.url,
        ariaLabel: item.ariaLabel,
        mediaType: item.mediaType,
        capturedAtMs: item.capturedAtMs,
        capturedDateKey: item.capturedDateKey,
        width: item.width,
        height: item.height,
        aspectRatio: item.aspectRatio,
        exactMatch: pos > 0 && item.sha256 === sorted[0].sha256,
        hammingFromBest,
        colorFromBest,
        similarityPct,
        recommendedAction: pos === 0 ? 'keep' : 'trash',
      };
    });

    const avgSimilarity =
      enrichedItems.length > 1
        ? Math.round(
            enrichedItems.slice(1).reduce((acc, it) => acc + it.similarityPct, 0) /
              (enrichedItems.length - 1)
          )
        : 100;

    groups.push({
      id: `grp_${groups.length + 1}`,
      size: enrichedItems.length,
      avgSimilarityPct: avgSimilarity,
      items: enrichedItems,
    });

    duplicateItemsCount += enrichedItems.length;
    recommendedTrashCount += enrichedItems.length - 1;
  }

  // Sort groups: highest similarity first, then largest group first
  groups.sort((a, b) => b.avgSimilarityPct - a.avgSimilarityPct || b.size - a.size);

  return {
    totalScanned: n,
    groups,
    stats: {
      groupCount: groups.length,
      duplicateItemsCount,
      recommendedTrashCount,
    },
  };
}
