const path = require('path');
const { MODEL_ID, getModelStatus, getModelsDir } = require('./shoot-model');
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
    const modelStatus = userDataDir ? await getModelStatus(userDataDir) : { available: false, path: null };
    const useAiModel = options.useAiModel !== false && modelStatus.available;
    const activeModelId = useAiModel ? MODEL_ID : COLOR_ONLY_MODEL_ID;
    const modelPath = useAiModel ? modelStatus.path : null;

    if (list.length < 2) {
      lastSessionItems = [];
      lastUsedAiModel = useAiModel;
      activeCancel = null;
      return {
        status: 'ok',
        groups: [],
        ungroupedIds: list.map((p) => p.id),
        usedAiModel: useAiModel,
        modelAvailable: modelStatus.available,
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

    onProgress?.({
      phase: 'embedding',
      current: 0,
      total: list.length,
      message: useAiModel ? 'Analyzing photos with DINOv2 vision model...' : 'Analyzing photo colors & metadata...',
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
        const extracted = await extractPhotoFeatures(photo, { modelPath, nativeImage, ffmpegPath });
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
          message: useAiModel ? 'Analyzing photos with DINOv2 vision model...' : 'Analyzing photo colors & metadata...',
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

    const clustered = clusterPhotosIntoShoots(prepared, { tightness });
    activeCancel = null;

    return {
      status: 'ok',
      groups: clustered.groups,
      ungroupedIds: clustered.ungroupedIds,
      usedAiModel: anyAiEmbedding,
      modelAvailable: modelStatus.available,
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
        threshold: 0,
      };
    }
    const clustered = clusterPhotosIntoShoots(lastSessionItems, { tightness });
    return {
      status: 'ok',
      groups: clustered.groups,
      ungroupedIds: clustered.ungroupedIds,
      usedAiModel: lastUsedAiModel,
      threshold: clustered.threshold,
    };
  }

  function clearSession() {
    lastSessionItems = [];
    lastUsedAiModel = false;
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
