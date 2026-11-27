const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const DEFAULT_MODEL_ID = 'dinov2-small-q8';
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
    description: '4× larger vision model for sharper shoot separation (224px, 768-dim)',
    filename: 'dinov2-base-q8.onnx',
    url: 'https://huggingface.co/Xenova/dinov2-base/resolve/main/onnx/model_quantized.onnx',
    expectedSizeMb: 87,
    inputSize: 224,
    mean: [0.485, 0.456, 0.406],
    std: [0.229, 0.224, 0.225],
    pooling: 'cls+mean',
  },
  'siglip-base-384-q8': {
    id: 'siglip-base-384-q8',
    label: 'SigLIP Base 384 (High Detail)',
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
};

const MODEL_PRIORITY = ['siglip-base-384-q8', 'dinov2-base-q8', 'dinov2-small-q8'];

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

async function getModelStatus(userDataDir, modelId = DEFAULT_MODEL_ID) {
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

async function getAllModelStatuses(userDataDir) {
  const ids = Object.keys(SHOOT_MODELS);
  return Promise.all(ids.map((id) => getModelStatus(userDataDir, id)));
}

async function resolveBestAvailableModel(userDataDir, preferredModelId = null) {
  if (preferredModelId && SHOOT_MODELS[preferredModelId]) {
    const status = await getModelStatus(userDataDir, preferredModelId);
    if (status.available) return status;
  }
  for (const id of MODEL_PRIORITY) {
    const status = await getModelStatus(userDataDir, id);
    if (status.available) return status;
  }
  return getModelStatus(userDataDir, preferredModelId || DEFAULT_MODEL_ID);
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

async function downloadModel(userDataDir, { modelId = DEFAULT_MODEL_ID, onProgress, signal, url } = {}) {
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

module.exports = {
  MODEL_ID: DEFAULT_MODEL_ID,
  DEFAULT_MODEL_ID,
  SHOOT_MODELS,
  getModelSpec,
  getModelsDir,
  getModelPath,
  getModelStatus,
  getAllModelStatuses,
  resolveBestAvailableModel,
  downloadModel,
};
