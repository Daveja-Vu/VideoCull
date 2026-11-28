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
    fp16Filename: 'dinov2-small-fp16.onnx',
    fp16Url: 'https://huggingface.co/Xenova/dinov2-small/resolve/main/onnx/model_fp16.onnx',
    fp16SizeMb: 42,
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
    fp16Filename: 'dinov2-base-fp16.onnx',
    fp16Url: 'https://huggingface.co/Xenova/dinov2-base/resolve/main/onnx/model_fp16.onnx',
    fp16SizeMb: 165,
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
    fp16Filename: 'dinov2-large-fp16.onnx',
    fp16Url: 'https://huggingface.co/Xenova/dinov2-large/resolve/main/onnx/model_fp16.onnx',
    fp16SizeMb: 581,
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
    fp16Filename: 'siglip-base-384-fp16.onnx',
    fp16Url: 'https://huggingface.co/Xenova/siglip-base-patch16-384/resolve/main/onnx/vision_model_fp16.onnx',
    fp16SizeMb: 178,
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
    fp16Filename: 'siglip2-base-384-fp16.onnx',
    fp16Url: 'https://huggingface.co/onnx-community/siglip2-base-patch16-384-ONNX/resolve/main/onnx/vision_model_fp16.onnx',
    fp16SizeMb: 178,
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
    fp16Filename: 'siglip2-so400m-384-fp16.onnx',
    fp16Url: 'https://huggingface.co/onnx-community/siglip2-so400m-patch14-384-ONNX/resolve/main/onnx/vision_model_fp16.onnx',
    fp16SizeMb: 817,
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

function getModelPath(userDataDir, modelId = DEFAULT_MODEL_ID, { precision = 'q8' } = {}) {
  const spec = getModelSpec(modelId);
  const filename = precision === 'fp16' && spec.fp16Filename ? spec.fp16Filename : spec.filename;
  return path.join(getModelsDir(userDataDir), filename);
}

async function statModelFile(filePath) {
  try {
    const stat = await fs.stat(filePath);
    if (stat.isFile() && stat.size > 1024 * 1024) {
      return stat.size;
    }
  } catch {
    // not present
  }
  return 0;
}

async function getModelStatus(userDataDir, modelId = DEFAULT_MODEL_ID, { hybridModels, useGpuAcceleration = false } = {}) {
  const precision = useGpuAcceleration ? 'fp16' : 'q8';

  if (isHybridModelId(modelId)) {
    const components = resolveHybridComponents(hybridModels);
    const parts = await Promise.all(components.map((id) => getModelStatus(userDataDir, id, { useGpuAcceleration })));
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
      precision,
      isHybrid: true,
      componentModelIds: components,
    };
  }

  const spec = getModelSpec(modelId);
  const q8Path = getModelPath(userDataDir, spec.id, { precision: 'q8' });
  const fp16Path = getModelPath(userDataDir, spec.id, { precision: 'fp16' });
  const [q8Bytes, fp16Bytes] = await Promise.all([statModelFile(q8Path), statModelFile(fp16Path)]);

  const activeBytes = precision === 'fp16' ? fp16Bytes : q8Bytes;
  const activePath = precision === 'fp16' ? fp16Path : q8Path;
  const expectedSizeMb = precision === 'fp16' ? spec.fp16SizeMb : spec.expectedSizeMb;

  return {
    available: activeBytes > 0,
    modelId: spec.id,
    label: spec.label,
    shortLabel: spec.shortLabel,
    description: spec.description,
    sizeBytes: activeBytes,
    expectedSizeMb,
    precision,
    q8Available: q8Bytes > 0,
    q8SizeBytes: q8Bytes,
    fp16Available: fp16Bytes > 0,
    fp16SizeBytes: fp16Bytes,
    path: activePath,
  };
}

async function getAllModelStatuses(userDataDir, { hybridModels, useGpuAcceleration = false } = {}) {
  const singleStatuses = await Promise.all(
    Object.keys(SHOOT_MODELS).map((id) => getModelStatus(userDataDir, id, { useGpuAcceleration })),
  );
  const hybridStatus = await getModelStatus(userDataDir, HYBRID_MODEL_ID, { hybridModels, useGpuAcceleration });
  return [...singleStatuses, hybridStatus];
}

async function resolveBestAvailableModel(userDataDir, preferredModelId = null, { hybridModels, useGpuAcceleration = false } = {}) {
  if (preferredModelId && (isHybridModelId(preferredModelId) || SHOOT_MODELS[preferredModelId])) {
    const status = await getModelStatus(userDataDir, preferredModelId, { hybridModels, useGpuAcceleration });
    if (status.available) return status;
  }
  for (const id of MODEL_PRIORITY) {
    const status = await getModelStatus(userDataDir, id, { useGpuAcceleration });
    if (status.available) return status;
  }
  // If GPU mode is enabled but no FP16 model is downloaded yet, fall back to any downloaded q8 model
  if (useGpuAcceleration) {
    if (preferredModelId && (isHybridModelId(preferredModelId) || SHOOT_MODELS[preferredModelId])) {
      const q8Pref = await getModelStatus(userDataDir, preferredModelId, { hybridModels, useGpuAcceleration: false });
      if (q8Pref.available) return q8Pref;
    }
    for (const id of MODEL_PRIORITY) {
      const q8Status = await getModelStatus(userDataDir, id, { useGpuAcceleration: false });
      if (q8Status.available) return q8Status;
    }
  }
  return getModelStatus(userDataDir, preferredModelId || DEFAULT_MODEL_ID, { hybridModels, useGpuAcceleration });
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

async function downloadSingleModel(userDataDir, { modelId = DEFAULT_MODEL_ID, useGpuAcceleration = false, onProgress, signal, url } = {}) {
  const spec = getModelSpec(modelId);
  const precision = useGpuAcceleration ? 'fp16' : 'q8';
  const modelsDir = getModelsDir(userDataDir);
  await fs.mkdir(modelsDir, { recursive: true });
  const finalPath = getModelPath(userDataDir, spec.id, { precision });
  const partPath = `${finalPath}.part`;
  const downloadUrl = url || (precision === 'fp16' ? spec.fp16Url : spec.url);
  const expectedMb = precision === 'fp16' ? spec.fp16SizeMb : spec.expectedSizeMb;

  try {
    const res = await fetchWithRedirects(downloadUrl, signal);
    const totalBytes = Number(res.headers['content-length']) || expectedMb * 1024 * 1024;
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
    return getModelStatus(userDataDir, spec.id, { useGpuAcceleration });
  } catch (err) {
    await fs.unlink(partPath).catch(() => {});
    throw err;
  }
}

async function downloadModel(userDataDir, { modelId = DEFAULT_MODEL_ID, hybridModels, useGpuAcceleration = false, onProgress, signal, url } = {}) {
  if (!isHybridModelId(modelId)) {
    return downloadSingleModel(userDataDir, { modelId, useGpuAcceleration, onProgress, signal, url });
  }

  const components = resolveHybridComponents(hybridModels);
  const statuses = await Promise.all(components.map((id) => getModelStatus(userDataDir, id, { useGpuAcceleration })));
  const missing = statuses.filter((s) => !s.available);
  for (let i = 0; i < missing.length; i++) {
    const comp = missing[i];
    await downloadSingleModel(userDataDir, {
      modelId: comp.modelId,
      useGpuAcceleration,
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
  return getModelStatus(userDataDir, HYBRID_MODEL_ID, { hybridModels: components, useGpuAcceleration });
}

async function deleteModel(userDataDir, modelId, { precision = 'all' } = {}) {
  if (!modelId || isHybridModelId(modelId) || !SHOOT_MODELS[modelId]) {
    return false;
  }
  const targets = precision === 'all' ? ['q8', 'fp16'] : [precision];
  let removedAny = false;
  for (const p of targets) {
    const modelPath = getModelPath(userDataDir, modelId, { precision: p });
    try {
      await fs.unlink(modelPath);
      removedAny = true;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  return removedAny;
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
