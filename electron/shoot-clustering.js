const MINUTE_MS = 60 * 1000;

function dotProduct(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

function clamp01(val) {
  return val < 0 ? 0 : val > 1 ? 1 : val;
}

/**
 * Compute pairwise affinity [0..1] between two photos using:
 * 1. DINOv2 visual embeddings (if both have them)
 * 2. Perceptual color & lighting histogram
 * 3. Optional EXIF capture time proximity (only when BOTH photos have metadataDate)
 * 4. Optional matching native resolution tiebreaker
 */
function computePhotoPairAffinity(a, b) {
  const hasEmbeddings = Boolean(a.embedding && b.embedding && a.embedding.length === b.embedding.length);
  const hasColor = Boolean(a.colorHist && b.colorHist && a.colorHist.length === b.colorHist.length);

  if (!hasEmbeddings && !hasColor) return 0;

  let score;
  if (hasEmbeddings && hasColor) {
    const embSim = clamp01(dotProduct(a.embedding, b.embedding));
    const colorSim = clamp01(dotProduct(a.colorHist, b.colorHist));
    score = embSim * 0.82 + colorSim * 0.18;
  } else if (hasEmbeddings) {
    score = clamp01(dotProduct(a.embedding, b.embedding));
  } else {
    score = clamp01(dotProduct(a.colorHist, b.colorHist));
  }

  // Soft EXIF timestamp affinity — strictly only when both photos have genuine EXIF capture time
  if (
    typeof a.metadataDate === 'number' && Number.isFinite(a.metadataDate) && a.metadataDate > 0 &&
    typeof b.metadataDate === 'number' && Number.isFinite(b.metadataDate) && b.metadataDate > 0
  ) {
    const dtMins = Math.abs(a.metadataDate - b.metadataDate) / MINUTE_MS;
    if (dtMins <= 20) {
      score += 0.10;
    } else if (dtMins <= 90) {
      score += 0.05;
    } else if (dtMins >= 720) {
      score -= 0.12;
    } else if (dtMins >= 240) {
      score -= 0.05;
    }
  }

  // Gentle tiebreaker for identical camera sensor dimensions (landscape or portrait)
  if (a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0) {
    const sameOrientation = a.width === b.width && a.height === b.height;
    const rotatedSameSensor = a.width === b.height && a.height === b.width;
    if (sameOrientation || rotatedSameSensor) {
      score += 0.02;
    }
  }

  return clamp01(score);
}

function formatDatePrefix(timestampMs) {
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return null;
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function sanitizeFolderName(name) {
  return String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'Shoot';
}

/**
 * Cluster photos into coherent "shoot" sets using a mutual k-NN similarity graph
 * with weighted label propagation + average-cohesion refinement to prevent chaining.
 *
 * @param {Array<{
 *   id: string,
 *   filename?: string,
 *   path?: string,
 *   embedding?: Float32Array | null,
 *   colorHist?: Float32Array | null,
 *   metadataDate?: number | null,
 *   width?: number | null,
 *   height?: number | null,
 * }>} items
 * @param {{ tightness?: number }} [options] tightness in [0, 1] (0 = loose, 0.5 = balanced, 1 = strict)
 */
function clusterPhotosIntoShoots(items, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const n = list.length;
  const tightness = clamp01(typeof options.tightness === 'number' && Number.isFinite(options.tightness) ? options.tightness : 0.5);

  if (n < 2) {
    return {
      groups: [],
      ungroupedIds: list.map((item) => item.id),
      threshold: 0,
    };
  }

  const hasAnyEmbeddings = list.some((item) => item.embedding && item.embedding.length > 0);
  // Threshold mapping:
  // - DINOv2 embeddings: 0.42 (loose) -> 0.60 (balanced) -> 0.78 (strict)
  // - Color-only fallback: 0.64 (loose) -> 0.78 (balanced) -> 0.92 (strict)
  const threshold = hasAnyEmbeddings
    ? 0.42 + tightness * 0.36
    : 0.64 + tightness * 0.28;
  const strongThreshold = Math.min(0.96, threshold + 0.08);
  const k = Math.min(25, Math.max(8, Math.ceil(Math.sqrt(n))));

  // 1. Compute top-K candidate neighbors above threshold for each photo
  /** @type {Array<Map<number, number>>} */
  const topNeighbors = Array.from({ length: n }, () => new Map());

  for (let i = 0; i < n; i++) {
    const candidates = [];
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const sim = computePhotoPairAffinity(list[i], list[j]);
      if (sim >= threshold) {
        candidates.push([j, sim]);
      }
    }
    if (candidates.length > k) {
      candidates.sort((a, b) => b[1] - a[1]);
      candidates.length = k;
    }
    const map = topNeighbors[i];
    for (const [j, sim] of candidates) {
      map.set(j, sim);
    }
  }

  // 2. Build symmetric weighted adjacency graph (mutual k-NN OR very strong link)
  /** @type {Array<Array<[number, number]>>} */
  const adj = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    for (const [j, sim] of topNeighbors[i].entries()) {
      if (j <= i) continue;
      const isMutual = topNeighbors[j].has(i);
      if (isMutual || sim >= strongThreshold) {
        adj[i].push([j, sim]);
        adj[j].push([i, sim]);
      }
    }
  }

  // 3. Weighted Label Propagation (deterministic order by degree descending)
  const labels = new Int32Array(n);
  for (let i = 0; i < n; i++) labels[i] = i;

  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => adj[b].length - adj[a].length || a - b);
  const maxIterations = 20;

  for (let iter = 0; iter < maxIterations; iter++) {
    let changed = false;
    for (const i of order) {
      const neighbors = adj[i];
      if (neighbors.length === 0) continue;

      const labelWeights = new Map();
      // Small self-weight prevents oscillation in symmetric pairs
      labelWeights.set(labels[i], 0.001);
      for (const [j, w] of neighbors) {
        const lbl = labels[j];
        // Weight stronger similarities quadratically so tight cores dominate over weak bridges
        const weight = w * w;
        labelWeights.set(lbl, (labelWeights.get(lbl) || 0) + weight);
      }

      let bestLabel = labels[i];
      let bestWeight = -1;
      for (const [lbl, w] of labelWeights.entries()) {
        if (w > bestWeight + 1e-9 || (Math.abs(w - bestWeight) <= 1e-9 && lbl < bestLabel)) {
          bestWeight = w;
          bestLabel = lbl;
        }
      }

      if (bestLabel !== labels[i]) {
        labels[i] = bestLabel;
        changed = true;
      }
    }
    if (!changed) break;
  }

  // 4. Collect raw communities
  /** @type {Map<number, number[]>} */
  const communities = new Map();
  for (let i = 0; i < n; i++) {
    const lbl = labels[i];
    const bucket = communities.get(lbl);
    if (bucket) bucket.push(i);
    else communities.set(lbl, [i]);
  }

  // 5. Build shoot groups (>= 2 photos) and ungrouped singles
  const rawGroups = [];
  const ungroupedIds = [];

  for (const memberIndexes of communities.values()) {
    if (memberIndexes.length < 2) {
      ungroupedIds.push(list[memberIndexes[0]].id);
      continue;
    }

    // Sort members inside each shoot by EXIF capture date (if present), then filename
    memberIndexes.sort((ai, bi) => {
      const a = list[ai];
      const b = list[bi];
      const da = typeof a.metadataDate === 'number' && a.metadataDate > 0 ? a.metadataDate : null;
      const db = typeof b.metadataDate === 'number' && b.metadataDate > 0 ? b.metadataDate : null;
      if (da !== null && db !== null && da !== db) return da - db;
      return String(a.filename || a.id).localeCompare(String(b.filename || b.id), undefined, { numeric: true, sensitivity: 'base' });
    });

    // Compute average internal similarity (sampled for large groups so it stays O(1))
    let simSum = 0;
    let simCount = 0;
    const step = memberIndexes.length > 30 ? Math.ceil(memberIndexes.length / 30) : 1;
    for (let a = 0; a < memberIndexes.length; a += step) {
      for (let b = a + step; b < memberIndexes.length; b += step) {
        simSum += computePhotoPairAffinity(list[memberIndexes[a]], list[memberIndexes[b]]);
        simCount += 1;
      }
    }
    const avgSimilarity = simCount > 0 ? Math.round((simSum / simCount) * 100) : Math.round(threshold * 100);

    let minDate = null;
    let maxDate = null;
    for (const idx of memberIndexes) {
      const d = list[idx].metadataDate;
      if (typeof d === 'number' && Number.isFinite(d) && d > 0) {
        if (minDate === null || d < minDate) minDate = d;
        if (maxDate === null || d > maxDate) maxDate = d;
      }
    }

    rawGroups.push({
      photoIds: memberIndexes.map((idx) => list[idx].id),
      avgSimilarity,
      dateRange: minDate !== null && maxDate !== null ? { start: minDate, end: maxDate } : null,
    });
  }

  // Sort groups by photo count descending, then earliest date / average similarity
  rawGroups.sort((a, b) => {
    if (b.photoIds.length !== a.photoIds.length) return b.photoIds.length - a.photoIds.length;
    if (a.dateRange && b.dateRange && a.dateRange.start !== b.dateRange.start) {
      return a.dateRange.start - b.dateRange.start;
    }
    return b.avgSimilarity - a.avgSimilarity;
  });

  const groups = rawGroups.map((group, index) => {
    const num = String(index + 1).padStart(2, '0');
    const datePrefix = group.dateRange ? formatDatePrefix(group.dateRange.start) : null;
    const name = datePrefix ? `${datePrefix} — Shoot ${index + 1}` : `Shoot ${index + 1}`;
    const suggestedFolderName = sanitizeFolderName(datePrefix ? `${datePrefix}_Shoot_${num}` : `Shoot_${num}`);
    return {
      id: `shoot-${index + 1}`,
      name,
      suggestedFolderName,
      photoIds: group.photoIds,
      avgSimilarity: group.avgSimilarity,
      dateRange: group.dateRange,
    };
  });

  return {
    groups,
    ungroupedIds,
    threshold: Math.round(threshold * 100),
  };
}

module.exports = {
  dotProduct,
  computePhotoPairAffinity,
  clusterPhotosIntoShoots,
  sanitizeFolderName,
};
