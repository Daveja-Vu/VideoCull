const path = require('path');
const {
  HYBRID_MODEL_ID,
  HYBRID_WEIGHTS,
  isHybridModelId,
  resolveHybridComponents,
  getAllModelStatuses,
  getModelStatus,
  getModelsDir,
  resolveBestAvailableModel,
} = require('./shoot-model');
const { extractPhotoFeaturesBatch, l2Normalize } = require('./shoot-embeddings');
const { clusterPhotosIntoShoots } = require('./shoot-clustering');
const { createShootEmbeddingStore } = require('./shoot-embedding-store');

const COLOR_ONLY_MODEL_ID = 'color-exif-v1';
const INFERENCE_BATCH_SIZE = 4;

class ShootGroupingCancelledError extends Error {
  constructor() {
    super('Shoot grouping cancelled');
    this.name = 'ShootGroupingCancelledError';
  }
}

/**
 * Fuse two L2-normalized embeddings into a single weighted concatenated unit vector
 * whose dot product equals wA * dot(a, a') + wB * dot(b, b').
 */
function fuseEmbeddings(vecA, vecB, weightA = HYBRID_WEIGHTS[0], weightB = HYBRID_WEIGHTS[1]) {
  if (!vecA && !vecB) return null;
  if (vecA && !vecB) return vecA;
  if (!vecA && vecB) return vecB;
  const scaleA = Math.sqrt(weightA);
  const scaleB = Math.sqrt(weightB);
  const fused = new Float32Array(vecA.length + vecB.length);
  for (let i = 0; i < vecA.length; i++) fused[i] = vecA[i] * scaleA;
  for (let i = 0; i < vecB.length; i++) fused[vecA.length + i] = vecB[i] * scaleB;
  return l2Normalize(fused);
}

function createShootGroupingController({ userDataDir, getNativeImage, getFfmpegPath }) {
  let embeddingStore = null;
  let lastSessionItems = [];
  let lastUsedAiModel = false;
  let lastActiveModelId = COLOR_ONLY_MODEL_ID;
  let activeCancel = null;

  function getStore() {
    if (!embeddingStore && userDataDir) {
      embeddingStore = createShootEmbeddingStore(path.join(getModelsDir(userDataDir), 'photo-embeddings.db'));
    }
    return embeddingStore;
  }

  function cancelActive() {
    if (activeCancel) {
      activeCancel();
      activeCancel = null;
      return true;
    }
    return false;
  }

  async function ensureModelFeaturesForList(list, modelId, modelPath, label, {
    store,
    useGpu = false,
    cacheModelKey = modelId,
    nativeImage,
    ffmpegPath,
    isCancelled,
    onProgress,
    progressOffset = 0,
    progressTotal = list.length,
  }) {
    const cachedMap = store ? store.loadMany(cacheModelKey, list) : new Map();
    const embeddingsById = new Map();
    const colorById = new Map();
    const newlyComputed = [];
    let cachedCount = 0;
    let computedCount = 0;
    const message = modelPath
      ? `Analyzing photos with ${label}${useGpu ? ' (GPU)' : ''}...`
      : 'Analyzing photo colors & metadata...';

    onProgress?.({
      phase: 'embedding',
      current: progressOffset,
      total: progressTotal,
      message,
    });

    const uncached = [];
    let processedCount = 0;

    for (const photo of list) {
      const cached = cachedMap.get(photo.id);
      if (cached && (!modelPath || cached.embedding)) {
        if (cached.embedding) embeddingsById.set(photo.id, cached.embedding);
        if (cached.colorHist) colorById.set(photo.id, cached.colorHist);
        cachedCount += 1;
        processedCount += 1;
      } else {
        uncached.push(photo);
      }
    }

    if (cachedCount > 0) {
      onProgress?.({
        phase: 'embedding',
        current: progressOffset + processedCount,
        total: progressTotal,
        message,
      });
    }

    for (let i = 0; i < uncached.length; i += INFERENCE_BATCH_SIZE) {
      if (isCancelled()) throw new ShootGroupingCancelledError();
      const batch = uncached.slice(i, i + INFERENCE_BATCH_SIZE);
      const extractedBatch = await extractPhotoFeaturesBatch(batch, {
        modelPath,
        modelId,
        useGpu,
        nativeImage,
        ffmpegPath,
      });

      for (let b = 0; b < batch.length; b++) {
        const photo = batch[b];
        const { embedding, colorHist } = extractedBatch[b] || { embedding: null, colorHist: null };
        if (embedding) embeddingsById.set(photo.id, embedding);
        if (colorHist) {
          colorById.set(photo.id, colorHist);
          computedCount += 1;
          newlyComputed.push({
            id: photo.id,
            path: photo.path,
            sizeBytes: photo.sizeBytes,
            date: photo.date,
            embedding,
            colorHist,
          });
        }
        processedCount += 1;
      }

      onProgress?.({
        phase: 'embedding',
        current: progressOffset + processedCount,
        total: progressTotal,
        message,
      });
    }

    if (store && newlyComputed.length > 0) {
      store.saveMany(cacheModelKey, newlyComputed);
    }

    return { embeddingsById, colorById, cachedCount, computedCount };
  }

  async function groupPhotoShoots(photos, options = {}, { onProgress } = {}) {
    cancelActive();
    let cancelled = false;
    activeCancel = () => { cancelled = true; };

    const list = Array.isArray(photos) ? photos : [];
    const tightness = typeof options.tightness === 'number' ? options.tightness : 0.5;
    const useExifDates = options.useExifDates !== false;
    const useGpuAcceleration = Boolean(options.useGpuAcceleration);
    const hybridComponents = resolveHybridComponents(options.hybridModels);
    const allModels = userDataDir
      ? await getAllModelStatuses(userDataDir, { hybridModels: hybridComponents, useGpuAcceleration })
      : [];
    const chosenModel = userDataDir
      ? await resolveBestAvailableModel(userDataDir, options.modelId || null, { hybridModels: hybridComponents, useGpuAcceleration })
      : { available: false, modelId: COLOR_ONLY_MODEL_ID, shortLabel: 'Color & EXIF', path: null, precision: 'q8' };

    const useAiModel = options.useAiModel !== false && chosenModel.available;
    const activeModelId = useAiModel ? chosenModel.modelId : COLOR_ONLY_MODEL_ID;
    const runningOnGpu = Boolean(useAiModel && useGpuAcceleration && chosenModel.precision === 'fp16');

    if (list.length < 2) {
      lastSessionItems = [];
      lastUsedAiModel = useAiModel;
      lastActiveModelId = activeModelId;
      activeCancel = null;
      return {
        status: 'ok',
        groups: [],
        ungroupedIds: list.map((p) => p.id),
        usedAiModel: useAiModel,
        activeModelId,
        modelAvailable: allModels.some((m) => m.available),
        models: allModels,
        threshold: 0,
        stats: { totalPhotos: list.length, cachedCount: 0, computedCount: 0, durationMs: 0 },
      };
    }

    const startTime = Date.now();
    const store = getStore();
    const nativeImage = getNativeImage?.() ?? null;
    const ffmpegPath = getFfmpegPath?.() ?? null;

    let cachedCount = 0;
    let computedCount = 0;
    let anyAiEmbedding = false;
    const prepared = [];

    if (useAiModel && isHybridModelId(activeModelId)) {
      const compStatuses = await Promise.all(
        hybridComponents.map((id) => getModelStatus(userDataDir, id, { useGpuAcceleration: runningOnGpu })),
      );
      const totalSteps = list.length * compStatuses.length;
      const compResults = [];
      for (let c = 0; c < compStatuses.length; c++) {
        const comp = compStatuses[c];
        const compUseGpu = Boolean(runningOnGpu && comp.precision === 'fp16');
        const res = await ensureModelFeaturesForList(list, comp.modelId, comp.path, comp.shortLabel, {
          store,
          useGpu: compUseGpu,
          cacheModelKey: compUseGpu ? `${comp.modelId}:fp16` : comp.modelId,
          nativeImage,
          ffmpegPath,
          isCancelled: () => cancelled,
          onProgress,
          progressOffset: c * list.length,
          progressTotal: totalSteps,
        });
        cachedCount += res.cachedCount;
        computedCount += res.computedCount;
        compResults.push(res);
      }

      for (const photo of list) {
        const embA = compResults[0].embeddingsById.get(photo.id) ?? null;
        const embB = compResults[1].embeddingsById.get(photo.id) ?? null;
        const fused = fuseEmbeddings(embA, embB);
        if (fused) anyAiEmbedding = true;
        prepared.push({
          id: photo.id,
          filename: photo.filename,
          path: photo.path,
          metadataDate: useExifDates ? (photo.metadataDate ?? null) : null,
          width: photo.width ?? null,
          height: photo.height ?? null,
          embedding: fused,
          colorHist: compResults[0].colorById.get(photo.id) ?? compResults[1].colorById.get(photo.id) ?? null,
        });
      }
    } else {
      const modelPath = useAiModel ? chosenModel.path : null;
      const res = await ensureModelFeaturesForList(list, activeModelId, modelPath, chosenModel.shortLabel, {
        store,
        useGpu: runningOnGpu,
        cacheModelKey: runningOnGpu ? `${activeModelId}:fp16` : activeModelId,
        nativeImage,
        ffmpegPath,
        isCancelled: () => cancelled,
        onProgress,
      });
      cachedCount = res.cachedCount;
      computedCount = res.computedCount;
      for (const photo of list) {
        const emb = res.embeddingsById.get(photo.id) ?? null;
        if (emb) anyAiEmbedding = true;
        prepared.push({
          id: photo.id,
          filename: photo.filename,
          path: photo.path,
          metadataDate: useExifDates ? (photo.metadataDate ?? null) : null,
          width: photo.width ?? null,
          height: photo.height ?? null,
          embedding: emb,
          colorHist: res.colorById.get(photo.id) ?? null,
        });
      }
    }

    if (cancelled) {
      activeCancel = null;
      throw new ShootGroupingCancelledError();
    }

    onProgress?.({
      phase: 'clustering',
      current: list.length,
      total: list.length,
      message: 'Clustering photos into shoot sets...',
    });

    lastSessionItems = prepared;
    lastUsedAiModel = anyAiEmbedding;
    lastActiveModelId = anyAiEmbedding ? activeModelId : COLOR_ONLY_MODEL_ID;

    const clustered = clusterPhotosIntoShoots(prepared, { tightness });
    activeCancel = null;

    return {
      status: 'ok',
      groups: clustered.groups,
      ungroupedIds: clustered.ungroupedIds,
      usedAiModel: anyAiEmbedding,
      activeModelId: lastActiveModelId,
      modelAvailable: allModels.some((m) => m.available),
      models: allModels,
      threshold: clustered.threshold,
      stats: {
        totalPhotos: list.length,
        cachedCount,
        computedCount,
        durationMs: Date.now() - startTime,
      },
    };
  }

  function reclusterPhotoShoots(tightness = 0.5) {
    if (lastSessionItems.length < 2) {
      return {
        status: 'ok',
        groups: [],
        ungroupedIds: lastSessionItems.map((item) => item.id),
        usedAiModel: lastUsedAiModel,
        activeModelId: lastActiveModelId,
        threshold: 0,
      };
    }
    const clustered = clusterPhotosIntoShoots(lastSessionItems, { tightness });
    return {
      status: 'ok',
      groups: clustered.groups,
      ungroupedIds: clustered.ungroupedIds,
      usedAiModel: lastUsedAiModel,
      activeModelId: lastActiveModelId,
      threshold: clustered.threshold,
    };
  }

  function clearSession() {
    lastSessionItems = [];
    lastUsedAiModel = false;
    lastActiveModelId = COLOR_ONLY_MODEL_ID;
  }

  function pruneVideoIds(videoIds) {
    const store = getStore();
    return store ? store.deleteByVideoIds(videoIds) : 0;
  }

  function pruneFilePaths(filePaths) {
    const store = getStore();
    return store ? store.deleteByFilePaths(filePaths) : 0;
  }

  function pruneFolder(dirPath) {
    const store = getStore();
    return store ? store.deleteByFolder(dirPath) : 0;
  }

  function clearEmbeddingCache() {
    lastSessionItems = [];
    const store = getStore();
    return store ? store.clearAll() : 0;
  }

  function getEmbeddingCacheStats() {
    const store = getStore();
    return store ? store.getStats() : { count: 0, sizeBytes: 0 };
  }

  function close() {
    cancelActive();
    if (embeddingStore) {
      embeddingStore.close();
      embeddingStore = null;
    }
  }

  return {
    groupPhotoShoots,
    reclusterPhotoShoots,
    cancelActive,
    clearSession,
    pruneVideoIds,
    pruneFilePaths,
    pruneFolder,
    clearEmbeddingCache,
    getEmbeddingCacheStats,
    close,
  };
}

module.exports = {
  HYBRID_MODEL_ID,
  ShootGroupingCancelledError,
  fuseEmbeddings,
  createShootGroupingController,
};
