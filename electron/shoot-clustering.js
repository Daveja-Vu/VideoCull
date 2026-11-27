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

function normalizeVec(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) sumSq += vec[i] * vec[i];
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-8) {
    for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  }
  return vec;
}

/**
 * Folder mean-centering (anisotropy removal):
 * Vision transformers like DINOv2 and SigLIP have a shared positive baseline across all photos
 * in a folder. Subtracting a damped folder mean vector sharpens between-shoot separation
 * dramatically without re-running inference.
 */
function buildCenteredEmbeddings(list, damping = 0.85) {
  let dim = 0;
  let count = 0;
  for (const item of list) {
    if (item.embedding && item.embedding.length > 0) {
      if (dim === 0) dim = item.embedding.length;
      if (item.embedding.length === dim) count += 1;
    }
  }
  // Only mean-center when we have enough photos (>= 4) to form a meaningful folder baseline
  if (dim === 0 || count < 4) {
    return { centered: list.map((item) => item.embedding ?? null), wasCentered: false };
  }

  const mean = new Float32Array(dim);
  for (const item of list) {
    const emb = item.embedding;
    if (!emb || emb.length !== dim) continue;
    for (let d = 0; d < dim; d++) mean[d] += emb[d];
  }
  for (let d = 0; d < dim; d++) mean[d] = (mean[d] / count) * damping;

  const centered = list.map((item) => {
    const emb = item.embedding;
    if (!emb || emb.length !== dim) return null;
    const out = new Float32Array(dim);
    for (let d = 0; d < dim; d++) out[d] = emb[d] - mean[d];
    return normalizeVec(out);
  });

  return { centered, wasCentered: true };
}

/**
 * Compute pairwise affinity [0..1] between two photos using:
 * 1. Visual embeddings (mean-centered when available)
 * 2. Perceptual color & lighting histogram
 * 3. Optional EXIF capture time proximity (only when BOTH photos have metadataDate)
 * 4. Optional matching native resolution tiebreaker
 */
function computePhotoPairAffinity(a, b, embA = a.embedding, embB = b.embedding) {
  const hasEmbeddings = Boolean(embA && embB && embA.length === embB.length);
  const hasColor = Boolean(a.colorHist && b.colorHist && a.colorHist.length === b.colorHist.length);

  if (!hasEmbeddings && !hasColor) return 0;

  let score;
  if (hasEmbeddings && hasColor) {
    const embSim = clamp01(dotProduct(embA, embB));
    const colorSim = clamp01(dotProduct(a.colorHist, b.colorHist));
    score = embSim * 0.85 + colorSim * 0.15;
  } else if (hasEmbeddings) {
    score = clamp01(dotProduct(embA, embB));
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

function computeCentroid(memberIndexes, vectors) {
  let dim = 0;
  let count = 0;
  for (const idx of memberIndexes) {
    const v = vectors[idx];
    if (v && v.length > 0) {
      if (dim === 0) dim = v.length;
      if (v.length === dim) count += 1;
    }
  }
  if (dim === 0 || count === 0) return null;
  const sum = new Float32Array(dim);
  for (const idx of memberIndexes) {
    const v = vectors[idx];
    if (!v || v.length !== dim) continue;
    for (let d = 0; d < dim; d++) sum[d] += v[d];
  }
  return normalizeVec(sum);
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
 * Cluster photos into coherent "shoot" sets using:
 * 1. Folder mean-centering of vision embeddings (removes shared baseline bias)
 * 2. Mutual k-NN similarity graph + weighted label propagation
 * 3. Centroid cohesion refinement (ejects or reassigns weakly linked bridge outliers)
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

  const { centered, wasCentered } = buildCenteredEmbeddings(list);
  const hasAnyEmbeddings = centered.some((v) => v && v.length > 0);

  // Calibrated thresholds:
  // - Mean-centered embeddings: 0.28 (loose) -> 0.50 (balanced) -> 0.72 (strict)
  // - Small-N uncentered embeddings: 0.44 -> 0.62 -> 0.80
  // - Color-only fallback: 0.64 -> 0.78 -> 0.92
  const threshold = hasAnyEmbeddings
    ? (wasCentered ? 0.28 + tightness * 0.44 : 0.44 + tightness * 0.36)
    : 0.64 + tightness * 0.28;
  const strongThreshold = Math.min(0.96, threshold + 0.10);
  const k = Math.min(20, Math.max(6, Math.ceil(Math.sqrt(n))));

  // 1. Compute top-K candidate neighbors above threshold for each photo
  /** @type {Array<Map<number, number>>} */
  const topNeighbors = Array.from({ length: n }, () => new Map());

  for (let i = 0; i < n; i++) {
    const candidates = [];
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const sim = computePhotoPairAffinity(list[i], list[j], centered[i], centered[j]);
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
  const maxIterations = 24;

  for (let iter = 0; iter < maxIterations; iter++) {
    let changed = false;
    for (const i of order) {
      const neighbors = adj[i];
      if (neighbors.length === 0) continue;

      const labelWeights = new Map();
      labelWeights.set(labels[i], 0.001);
      for (const [j, w] of neighbors) {
        const lbl = labels[j];
        // Cubic weighting makes tight core cliques strongly resist weak bridge edges
        const weight = w * w * w;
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

  // 5. Centroid cohesion refinement: eject weakly linked outliers from large communities
  // and optionally reassign them to a better-matching shoot centroid.
  const primaryVectors = hasAnyEmbeddings ? centered : list.map((item) => item.colorHist ?? null);
  const cohesionFloor = threshold * 0.78;
  /** @type {Map<number, Float32Array>} */
  const communityCentroids = new Map();
  for (const [lbl, members] of communities.entries()) {
    if (members.length >= 2) {
      const centroid = computeCentroid(members, primaryVectors);
      if (centroid) communityCentroids.set(lbl, centroid);
    }
  }

  const ejected = [];
  for (const [lbl, members] of communities.entries()) {
    if (members.length < 4) continue;
    const centroid = communityCentroids.get(lbl);
    if (!centroid) continue;
    const kept = [];
    for (const idx of members) {
      const vec = primaryVectors[idx];
      const sim = vec ? clamp01(dotProduct(vec, centroid)) : 1;
      if (sim >= cohesionFloor) {
        kept.push(idx);
      } else {
        ejected.push(idx);
      }
    }
    communities.set(lbl, kept);
  }

  // Try reassigning ejected outliers to any shoot centroid they genuinely match (>= threshold)
  const remainingUngrouped = [];
  for (const idx of ejected) {
    const vec = primaryVectors[idx];
    let bestLbl = -1;
    let bestSim = threshold;
    if (vec) {
      for (const [lbl, centroid] of communityCentroids.entries()) {
        if ((communities.get(lbl)?.length ?? 0) < 2) continue;
        const sim = clamp01(dotProduct(vec, centroid));
        if (sim > bestSim) {
          bestSim = sim;
          bestLbl = lbl;
        }
      }
    }
    if (bestLbl >= 0) {
      communities.get(bestLbl).push(idx);
    } else {
      remainingUngrouped.push(idx);
    }
  }

  // 6. Build final shoot groups (>= 2 photos) and ungrouped singles
  const rawGroups = [];
  const ungroupedIds = remainingUngrouped.map((idx) => list[idx].id);

  for (const memberIndexes of communities.values()) {
    if (memberIndexes.length === 0) continue;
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
        const idxA = memberIndexes[a];
        const idxB = memberIndexes[b];
        simSum += computePhotoPairAffinity(list[idxA], list[idxB], centered[idxA], centered[idxB]);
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
  buildCenteredEmbeddings,
  computePhotoPairAffinity,
  clusterPhotosIntoShoots,
  sanitizeFolderName,
};
