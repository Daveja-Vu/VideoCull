const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const DEFAULT_MODEL_ID = 'siglip2-base-384-q8';
const HYBRID_MODEL_ID = 'hybrid-siglip2-dinov2';
const DEFAULT_HYBRID_COMPONENTS = ['siglip2-base-384-q8', 'dinov2-base-q8'];
const HYBRID_WEIGHTS = [0.55, 0.45];
const MAX_REDIRECTS = 8;

const SHOOT_MODELS = {
  'dinov2-small-q8': {
    id: 'dinov2-small-q8',
    label: 'DINOv2 Small (Fast)',
    shortLabel: 'DINOv2 Small',
    description: 'Fast visual & lighting similarity (224px, 384-dim)',
    filename: 'dinov2-small-q8.onnx',
    url: 'https://huggingface.co/Xenova/dinov2-small/resolve/main/onnx/model_quantized.onnx',
    expectedSizeMb: 22,
    inputSize: 224,
    mean: [0.485, 0.456, 0.406],
    std: [0.229, 0.224, 0.225],
    pooling: 'cls+mean',
  },
  'dinov2-base-q8': {
    id: 'dinov2-base-q8',
    label: 'DINOv2 Base (Accurate)',
    shortLabel: 'DINOv2 Base',
    description: '4× larger vision model for sharper lighting & backdrop separation (224px, 768-dim)',
    filename: 'dinov2-base-q8.onnx',
    url: 'https://huggingface.co/Xenova/dinov2-base/resolve/main/onnx/model_quantized.onnx',
    expectedSizeMb: 87,
    inputSize: 224,
    mean: [0.485, 0.456, 0.406],
    std: [0.229, 0.224, 0.225],
    pooling: 'cls+mean',
  },
  'dinov2-large-q8': {
    id: 'dinov2-large-q8',
    label: 'DINOv2 Large (High Visual Detail)',
    shortLabel: 'DINOv2 Large',
    description: '304M-parameter visual & lighting encoder for subtle texture and backdrop separation (224px, 1024-dim)',
    filename: 'dinov2-large-q8.onnx',
    url: 'https://huggingface.co/Xenova/dinov2-large/resolve/main/onnx/model_quantized.onnx',
    expectedSizeMb: 297,
    inputSize: 224,
    mean: [0.485, 0.456, 0.406],
    std: [0.229, 0.224, 0.225],
    pooling: 'cls+mean',
  },
  'siglip-base-384-q8': {
    id: 'siglip-base-384-q8',
    label: 'SigLIP Base 384',
    shortLabel: 'SigLIP 384',
    description: 'High-resolution semantic scene & outfit matching (384px, 768-dim)',
    filename: 'siglip-base-384-q8.onnx',
    url: 'https://huggingface.co/Xenova/siglip-base-patch16-384/resolve/main/onnx/vision_model_quantized.onnx',
    expectedSizeMb: 95,
    inputSize: 384,
    mean: [0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5],
    pooling: 'pooler',
  },
  'siglip2-base-384-q8': {
    id: 'siglip2-base-384-q8',
    label: 'SigLIP 2 Base 384 (Recommended)',
    shortLabel: 'SigLIP 2 Base',
    description: 'Combines semantic scene matching with DINO-style local features (384px, 768-dim)',
    filename: 'siglip2-base-384-q8.onnx',
    url: 'https://huggingface.co/onnx-community/siglip2-base-patch16-384-ONNX/resolve/main/onnx/vision_model_quantized.onnx',
    expectedSizeMb: 91,
    inputSize: 384,
    mean: [0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5],
    pooling: 'pooler',
  },
  'siglip2-so400m-384-q8': {
    id: 'siglip2-so400m-384-q8',
    label: 'SigLIP 2 SO400M 384 (Max Accuracy)',
    shortLabel: 'SigLIP 2 SO400M',
    description: 'Flagship 400M-parameter vision encoder for highest accuracy (384px, 1152-dim, slower)',
    filename: 'siglip2-so400m-384-q8.onnx',
    url: 'https://huggingface.co/onnx-community/siglip2-so400m-patch14-384-ONNX/resolve/main/onnx/vision_model_quantized.onnx',
    expectedSizeMb: 414,
    inputSize: 384,
    mean: [0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5],
    pooling: 'pooler',
  },
};

const MODEL_PRIORITY = [
  'siglip2-so400m-384-q8',
  'siglip2-base-384-q8',
  'dinov2-large-q8',
  'siglip-base-384-q8',
  'dinov2-base-q8',
  'dinov2-small-q8',
];

function isHybridModelId(modelId) {
  return modelId === HYBRID_MODEL_ID;
}

function resolveHybridComponents(hybridModels) {
  if (Array.isArray(hybridModels) && hybridModels.length >= 2) {
    const a = SHOOT_MODELS[hybridModels[0]] ? hybridModels[0] : DEFAULT_HYBRID_COMPONENTS[0];
    const bCandidate = SHOOT_MODELS[hybridModels[1]] ? hybridModels[1] : DEFAULT_HYBRID_COMPONENTS[1];
    if (bCandidate !== a) return [a, bCandidate];
    const fallback = Object.keys(SHOOT_MODELS).find((id) => id !== a) || DEFAULT_HYBRID_COMPONENTS[1];
    return [a, fallback];
  }
  return [...DEFAULT_HYBRID_COMPONENTS];
}

function getModelSpec(modelId) {
  return SHOOT_MODELS[modelId] || SHOOT_MODELS[DEFAULT_MODEL_ID];
}

function getModelsDir(userDataDir) {
  return path.join(userDataDir, 'models');
}

function getModelPath(userDataDir, modelId = DEFAULT_MODEL_ID) {
  const spec = getModelSpec(modelId);
  return path.join(getModelsDir(userDataDir), spec.filename);
}

async function getModelStatus(userDataDir, modelId = DEFAULT_MODEL_ID, { hybridModels } = {}) {
  if (isHybridModelId(modelId)) {
    const components = resolveHybridComponents(hybridModels);
    const parts = await Promise.all(components.map((id) => getModelStatus(userDataDir, id)));
    const available = parts.every((p) => p.available);
    const totalBytes = parts.reduce((sum, p) => sum + p.sizeBytes, 0);
    const missingMb = parts.reduce((sum, p) => sum + (p.available ? 0 : p.expectedSizeMb), 0);
    const labelA = parts[0]?.shortLabel || components[0];
    const labelB = parts[1]?.shortLabel || components[1];
    return {
      available,
      modelId: HYBRID_MODEL_ID,
      label: `Hybrid: ${labelA} + ${labelB}`,
      shortLabel: `Hybrid (${labelA} + ${labelB})`,
      description: `Blends ${labelA} (55%) with ${labelB} (45%) into a combined embedding`,
      sizeBytes: totalBytes,
      expectedSizeMb: missingMb || parts.reduce((sum, p) => sum + p.expectedSizeMb, 0),
      isHybrid: true,
      componentModelIds: components,
    };
  }

  const spec = getModelSpec(modelId);
  const modelPath = getModelPath(userDataDir, spec.id);
  try {
    const stat = await fs.stat(modelPath);
    if (stat.isFile() && stat.size > 1024 * 1024) {
      return {
        available: true,
        modelId: spec.id,
        label: spec.label,
        shortLabel: spec.shortLabel,
        description: spec.description,
        sizeBytes: stat.size,
        expectedSizeMb: spec.expectedSizeMb,
        path: modelPath,
      };
    }
  } catch {
    // Model not downloaded yet
  }
  return {
    available: false,
    modelId: spec.id,
    label: spec.label,
    shortLabel: spec.shortLabel,
    description: spec.description,
    sizeBytes: 0,
    expectedSizeMb: spec.expectedSizeMb,
    path: modelPath,
  };
}

async function getAllModelStatuses(userDataDir, { hybridModels } = {}) {
  const singleStatuses = await Promise.all(Object.keys(SHOOT_MODELS).map((id) => getModelStatus(userDataDir, id)));
  const hybridStatus = await getModelStatus(userDataDir, HYBRID_MODEL_ID, { hybridModels });
  return [...singleStatuses, hybridStatus];
}

async function resolveBestAvailableModel(userDataDir, preferredModelId = null, { hybridModels } = {}) {
  if (preferredModelId && (isHybridModelId(preferredModelId) || SHOOT_MODELS[preferredModelId])) {
    const status = await getModelStatus(userDataDir, preferredModelId, { hybridModels });
    if (status.available) return status;
  }
  for (const id of MODEL_PRIORITY) {
    const status = await getModelStatus(userDataDir, id);
    if (status.available) return status;
  }
  return getModelStatus(userDataDir, preferredModelId || DEFAULT_MODEL_ID, { hybridModels });
}

function fetchWithRedirects(urlString, signal, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Download cancelled'));
      return;
    }
    const parsed = new URL(urlString);
    const client = parsed.protocol === 'http:' ? http : https;
    const req = client.get(
      {
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: parsed.pathname + parsed.search,
        headers: {
          'User-Agent': 'VideoCull/2.6.0',
          Accept: 'application/octet-stream',
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error('Too many redirects while downloading vision model'));
            return;
          }
          const nextUrl = new URL(res.headers.location, urlString).toString();
          fetchWithRedirects(nextUrl, signal, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`Vision model download failed with HTTP ${status}`));
          return;
        }
        resolve(res);
      },
    );

    const onAbort = () => {
      req.destroy(new Error('Download cancelled'));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => signal.removeEventListener('abort', onAbort));
    }
    req.on('error', reject);
  });
}

async function downloadSingleModel(userDataDir, { modelId = DEFAULT_MODEL_ID, onProgress, signal, url } = {}) {
  const spec = getModelSpec(modelId);
  const modelsDir = getModelsDir(userDataDir);
  await fs.mkdir(modelsDir, { recursive: true });
  const finalPath = getModelPath(userDataDir, spec.id);
  const partPath = `${finalPath}.part`;

  try {
    const res = await fetchWithRedirects(url || spec.url, signal);
    const totalBytes = Number(res.headers['content-length']) || spec.expectedSizeMb * 1024 * 1024;
    let downloadedBytes = 0;
    let lastReportAt = 0;

    const writeStream = fsSync.createWriteStream(partPath);

    await new Promise((resolve, reject) => {
      const cleanupAndReject = (err) => {
        res.destroy();
        writeStream.destroy();
        reject(err);
      };

      const onAbort = () => cleanupAndReject(new Error('Download cancelled'));
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      res.on('data', (chunk) => {
        downloadedBytes += chunk.length;
        const now = Date.now();
        if (onProgress && (now - lastReportAt >= 120 || downloadedBytes >= totalBytes)) {
          lastReportAt = now;
          onProgress({
            downloadedBytes,
            totalBytes,
            percent: Math.min(100, Math.round((downloadedBytes / Math.max(1, totalBytes)) * 100)),
          });
        }
      });

      res.on('error', cleanupAndReject);
      writeStream.on('error', cleanupAndReject);
      writeStream.on('finish', () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      });

      res.pipe(writeStream);
    });

    const stat = await fs.stat(partPath);
    if (stat.size < 1024 * 1024) {
      throw new Error('Downloaded vision model file is unexpectedly small or incomplete');
    }

    await fs.rename(partPath, finalPath);
    onProgress?.({ downloadedBytes: stat.size, totalBytes: stat.size, percent: 100 });
    return getModelStatus(userDataDir, spec.id);
  } catch (err) {
    await fs.unlink(partPath).catch(() => {});
    throw err;
  }
}

async function downloadModel(userDataDir, { modelId = DEFAULT_MODEL_ID, hybridModels, onProgress, signal, url } = {}) {
  if (!isHybridModelId(modelId)) {
    return downloadSingleModel(userDataDir, { modelId, onProgress, signal, url });
  }

  const components = resolveHybridComponents(hybridModels);
  const statuses = await Promise.all(components.map((id) => getModelStatus(userDataDir, id)));
  const missing = statuses.filter((s) => !s.available);
  for (let i = 0; i < missing.length; i++) {
    const comp = missing[i];
    await downloadSingleModel(userDataDir, {
      modelId: comp.modelId,
      signal,
      onProgress: ({ downloadedBytes, totalBytes, percent }) => {
        const overallPercent = Math.round(((i + percent / 100) / missing.length) * 100);
        onProgress?.({
          downloadedBytes,
          totalBytes,
          percent: overallPercent,
          componentLabel: comp.shortLabel,
        });
      },
    });
  }
  return getModelStatus(userDataDir, HYBRID_MODEL_ID, { hybridModels: components });
}

async function deleteModel(userDataDir, modelId) {
  if (!modelId || isHybridModelId(modelId) || !SHOOT_MODELS[modelId]) {
    return false;
  }
  const modelPath = getModelPath(userDataDir, modelId);
  try {
    await fs.unlink(modelPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

module.exports = {
  MODEL_ID: DEFAULT_MODEL_ID,
  DEFAULT_MODEL_ID,
  HYBRID_MODEL_ID,
  HYBRID_COMPONENTS: DEFAULT_HYBRID_COMPONENTS,
  DEFAULT_HYBRID_COMPONENTS,
  HYBRID_WEIGHTS,
  SHOOT_MODELS,
  isHybridModelId,
  resolveHybridComponents,
  getModelSpec,
  getModelsDir,
  getModelPath,
  getModelStatus,
  getAllModelStatuses,
  resolveBestAvailableModel,
  downloadModel,
  deleteModel,
};
