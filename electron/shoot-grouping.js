const path = require('path');
const { getAllModelStatuses, getModelsDir, resolveBestAvailableModel } = require('./shoot-model');
const { extractPhotoFeatures } = require('./shoot-embeddings');
const { clusterPhotosIntoShoots } = require('./shoot-clustering');
const { createShootEmbeddingStore } = require('./shoot-embedding-store');

const COLOR_ONLY_MODEL_ID = 'color-exif-v1';

class ShootGroupingCancelledError extends Error {
  constructor() {
    super('Shoot grouping cancelled');
    this.name = 'ShootGroupingCancelledError';
  }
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

  async function groupPhotoShoots(photos, options = {}, { onProgress } = {}) {
    cancelActive();
    let cancelled = false;
    activeCancel = () => { cancelled = true; };

    const list = Array.isArray(photos) ? photos : [];
    const tightness = typeof options.tightness === 'number' ? options.tightness : 0.5;
    const allModels = userDataDir ? await getAllModelStatuses(userDataDir) : [];
    const chosenModel = userDataDir
      ? await resolveBestAvailableModel(userDataDir, options.modelId || null)
      : { available: false, modelId: COLOR_ONLY_MODEL_ID, shortLabel: 'Color & EXIF', path: null };

    const useAiModel = options.useAiModel !== false && chosenModel.available;
    const activeModelId = useAiModel ? chosenModel.modelId : COLOR_ONLY_MODEL_ID;
    const modelPath = useAiModel ? chosenModel.path : null;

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
    const cachedMap = store ? store.loadMany(activeModelId, list) : new Map();

    const nativeImage = getNativeImage?.() ?? null;
    const ffmpegPath = getFfmpegPath?.() ?? null;

    const prepared = [];
    const newlyComputed = [];
    let cachedCount = 0;
    let computedCount = 0;
    let anyAiEmbedding = false;
    const phaseMsg = useAiModel
      ? `Analyzing photos with ${chosenModel.shortLabel}...`
      : 'Analyzing photo colors & metadata...';

    onProgress?.({
      phase: 'embedding',
      current: 0,
      total: list.length,
      message: phaseMsg,
    });

    for (let i = 0; i < list.length; i++) {
      if (cancelled) {
        activeCancel = null;
        throw new ShootGroupingCancelledError();
      }
      const photo = list[i];
      const cached = cachedMap.get(photo.id);
      let embedding = null;
      let colorHist = null;

      if (cached && (!useAiModel || cached.embedding)) {
        embedding = cached.embedding;
        colorHist = cached.colorHist;
        cachedCount += 1;
      } else {
        const extracted = await extractPhotoFeatures(photo, {
          modelPath,
          modelId: activeModelId,
          nativeImage,
          ffmpegPath,
        });
        embedding = extracted.embedding;
        colorHist = extracted.colorHist;
        if (colorHist) {
          computedCount += 1;
          newlyComputed.push({
            id: photo.id,
            sizeBytes: photo.sizeBytes,
            date: photo.date,
            embedding,
            colorHist,
          });
        }
      }

      if (embedding) anyAiEmbedding = true;

      prepared.push({
        id: photo.id,
        filename: photo.filename,
        path: photo.path,
        metadataDate: photo.metadataDate ?? null,
        width: photo.width ?? null,
        height: photo.height ?? null,
        embedding,
        colorHist,
      });

      if ((i + 1) % 5 === 0 || i + 1 === list.length) {
        onProgress?.({
          phase: 'embedding',
          current: i + 1,
          total: list.length,
          message: phaseMsg,
        });
      }
    }

    if (store && newlyComputed.length > 0) {
      store.saveMany(activeModelId, newlyComputed);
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
    close,
  };
}

module.exports = {
  ShootGroupingCancelledError,
  createShootGroupingController,
};
