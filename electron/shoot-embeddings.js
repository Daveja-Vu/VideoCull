const fs = require('fs/promises');
const { spawn } = require('child_process');
const log = require('./logger');
const { getModelSpec } = require('./shoot-model');

const INPUT_SIZE = 224;
const COLOR_HIST_DIM = 48; // 32 HSV/Lum histogram bins + 16 4x4 coarse spatial luminance/warmth bins
const IMAGENET_MEAN = [0.485, 0.456, 0.406];
const IMAGENET_STD = [0.229, 0.224, 0.225];

let cachedOrt = null;
let cachedSession = null;
let cachedSessionKey = null;

function getOrt() {
  if (cachedOrt === false) return null;
  if (cachedOrt) return cachedOrt;
  try {
    // Must be set before loading onnxruntime-node so it never connects to mobile.events.data.microsoft.com.
    process.env.ORT_DISABLE_TELEMETRY = '1';
    cachedOrt = require('onnxruntime-node');
    return cachedOrt;
  } catch (err) {
    log.warn('[shoot-embeddings] onnxruntime-node unavailable, falling back to color+EXIF mode:', err?.message || err);
    cachedOrt = false;
    return null;
  }
}

async function getInferenceSession(modelPath, { useGpu = false } = {}) {
  const ort = getOrt();
  if (!ort) return null;
  const sessionKey = `${modelPath}|${useGpu ? 'webgpu' : 'cpu'}`;
  if (cachedSession && cachedSessionKey === sessionKey) return cachedSession;

  if (cachedSession) {
    try {
      await cachedSession.release?.();
    } catch {
      // ignore release error
    }
    cachedSession = null;
    cachedSessionKey = null;
  }

  let session = null;
  if (useGpu) {
    try {
      session = await ort.InferenceSession.create(modelPath, {
        executionProviders: ['webgpu', 'cpu'],
        graphOptimizationLevel: 'all',
      });
    } catch (err) {
      log.warn('[shoot-embeddings] WebGPU session creation failed, falling back to CPU:', err?.message || err);
    }
  }
  if (!session) {
    session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
    });
  }
  cachedSession = session;
  cachedSessionKey = sessionKey;
  return session;
}

function l2Normalize(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-8) {
    for (let i = 0; i < vec.length; i++) {
      vec[i] /= norm;
    }
  }
  return vec;
}

/**
 * Decode an image file into a size x size RGB Uint8Array.
 * Uses Electron nativeImage first (fast, in-process), with optional FFmpeg fallback.
 */
async function decodeImageToRgb(imagePath, size = INPUT_SIZE, { nativeImage, ffmpegPath } = {}) {
  if (nativeImage) {
    try {
      const img = nativeImage.createFromPath(imagePath);
      if (img && !img.isEmpty()) {
        const resized = img.resize({ width: size, height: size, quality: 'good' });
        const bitmap = resized.toBitmap(); // BGRA 4 bytes per pixel
        const expectedLen = size * size * 4;
        if (bitmap && bitmap.length >= expectedLen) {
          const rgb = new Uint8Array(size * size * 3);
          for (let src = 0, dst = 0; src < expectedLen; src += 4, dst += 3) {
            rgb[dst] = bitmap[src + 2];     // R
            rgb[dst + 1] = bitmap[src + 1]; // G
            rgb[dst + 2] = bitmap[src];     // B
          }
          return rgb;
        }
      }
    } catch {
      // Fall through to FFmpeg fallback
    }
  }

  if (ffmpegPath) {
    return decodeWithFfmpegRgb(imagePath, size, ffmpegPath);
  }
  return null;
}

function decodeImageToRgb224(imagePath, options = {}) {
  return decodeImageToRgb(imagePath, INPUT_SIZE, options);
}

function decodeWithFfmpegRgb(imagePath, size, ffmpegPath) {
  return new Promise((resolve) => {
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', imagePath,
      '-frames:v', '1',
      '-vf', `scale=${size}:${size}:flags=bilinear`,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1',
    ];
    const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    let total = 0;
    const expected = size * size * 3;
    child.stdout.on('data', (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0 || total < expected) {
        resolve(null);
        return;
      }
      const buf = Buffer.concat(chunks, total);
      resolve(new Uint8Array(buf.buffer, buf.byteOffset, expected));
    });
  });
}

/**
 * Compute a compact 48-dim L2-normalized perceptual color & lighting descriptor from square RGB buffer.
 * - Bins 0..31: 8 hue x 2 saturation x 2 lightness bins (32 bins)
 * - Bins 32..47: 4x4 spatial luminance & color-temperature layout (16 bins)
 */
function computeColorHistogram(rgb, size = INPUT_SIZE) {
  const hist = new Float32Array(COLOR_HIST_DIM);
  const stride = Math.max(2, Math.floor(size / 112));
  const cellSums = new Float32Array(16);
  const cellCounts = new Float32Array(16);
  let sampled = 0;

  for (let y = 0; y < size; y += stride) {
    const cellY = Math.min(3, Math.floor((y * 4) / size));
    for (let x = 0; x < size; x += stride) {
      const idx = (y * size + x) * 3;
      const r = rgb[idx] / 255;
      const g = rgb[idx + 1] / 255;
      const b = rgb[idx + 2] / 255;

      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const delta = max - min;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = max > 1e-5 ? delta / max : 0;

      let hue = 0;
      if (delta > 1e-5) {
        if (max === r) hue = ((g - b) / delta) % 6;
        else if (max === g) hue = (b - r) / delta + 2;
        else hue = (r - g) / delta + 4;
        if (hue < 0) hue += 6;
        hue /= 6;
      }

      const hBin = Math.min(7, Math.floor(hue * 8));
      const sBin = sat >= 0.28 ? 1 : 0;
      const lBin = lum >= 0.5 ? 1 : 0;
      hist[hBin * 4 + sBin * 2 + lBin] += 1;

      const cellX = Math.min(3, Math.floor((x * 4) / size));
      const cellIdx = cellY * 4 + cellX;
      cellSums[cellIdx] += lum * 0.7 + (r - b + 1) * 0.15;
      cellCounts[cellIdx] += 1;
      sampled += 1;
    }
  }

  if (sampled > 0) {
    for (let i = 0; i < 32; i++) {
      hist[i] /= sampled;
    }
  }
  for (let c = 0; c < 16; c++) {
    hist[32 + c] = cellCounts[c] > 0 ? (cellSums[c] / cellCounts[c]) * 0.12 : 0;
  }

  return l2Normalize(hist);
}

/**
 * Convert size x size RGB Uint8Array into CHW Float32Array normalized with model mean/std.
 */
function rgbToChwFloat32(rgb, size = INPUT_SIZE, mean = IMAGENET_MEAN, std = IMAGENET_STD) {
  const hw = size * size;
  const tensor = new Float32Array(3 * hw);
  for (let i = 0; i < hw; i++) {
    const src = i * 3;
    tensor[i] = (rgb[src] / 255 - mean[0]) / std[0];
    tensor[hw + i] = (rgb[src + 1] / 255 - mean[1]) / std[1];
    tensor[2 * hw + i] = (rgb[src + 2] / 255 - mean[2]) / std[2];
  }
  return tensor;
}

function rgb224ToChwFloat32(rgb224) {
  return rgbToChwFloat32(rgb224, INPUT_SIZE, IMAGENET_MEAN, IMAGENET_STD);
}

/**
 * Extract one L2-normalized embedding vector for batch index `batchIdx` from ONNX output tensor.
 */
function extractEmbeddingFromOutput(outputs, session, pooling, batchIdx, batchSize) {
  if (pooling === 'pooler' && outputs.pooler_output?.data) {
    const data = outputs.pooler_output.data;
    const hiddenSize = Math.floor(data.length / batchSize);
    const offset = batchIdx * hiddenSize;
    const vec = new Float32Array(hiddenSize);
    for (let i = 0; i < hiddenSize; i++) vec[i] = data[offset + i];
    return l2Normalize(vec);
  }

  const outputName = session.outputNames[0];
  const output = outputs[outputName] || Object.values(outputs)[0];
  if (!output || !output.data) return null;

  const dims = output.dims || [];
  const data = output.data;
  let hiddenSize = Math.floor(data.length / batchSize);
  let numTokens = 1;
  if (dims.length === 3) {
    numTokens = dims[1];
    hiddenSize = dims[2];
  } else if (dims.length === 2) {
    hiddenSize = dims[1];
  }

  const baseOffset = batchIdx * numTokens * hiddenSize;
  const vec = new Float32Array(hiddenSize);
  if (numTokens > 1 && pooling === 'cls+mean') {
    const patchCount = numTokens - 1;
    for (let d = 0; d < hiddenSize; d++) {
      let patchSum = 0;
      for (let t = 1; t < numTokens; t++) {
        patchSum += data[baseOffset + t * hiddenSize + d];
      }
      // 60% CLS token + 40% mean patch tokens
      vec[d] = data[baseOffset + d] * 0.6 + (patchSum / patchCount) * 0.4;
    }
  } else if (numTokens > 1) {
    for (let d = 0; d < hiddenSize; d++) {
      let sum = 0;
      for (let t = 0; t < numTokens; t++) {
        sum += data[baseOffset + t * hiddenSize + d];
      }
      vec[d] = sum / numTokens;
    }
  } else {
    for (let d = 0; d < hiddenSize; d++) {
      vec[d] = data[baseOffset + d];
    }
  }

  return l2Normalize(vec);
}

/**
 * Run a vision ONNX model (DINOv2 or SigLIP) on a batch of RGB buffers [B, 3, size, size]
 * and return an array of L2-normalized Float32Arrays.
 */
async function computeVisionEmbeddingsBatch(rgbList, modelPath, modelSpec = null, { useGpu = false } = {}) {
  const ort = getOrt();
  if (!ort || !modelPath || !Array.isArray(rgbList) || rgbList.length === 0) {
    return rgbList.map(() => null);
  }
  const session = await getInferenceSession(modelPath, { useGpu });
  if (!session) return rgbList.map(() => null);

  const spec = modelSpec || getModelSpec();
  const size = spec.inputSize || INPUT_SIZE;
  const mean = spec.mean || IMAGENET_MEAN;
  const std = spec.std || IMAGENET_STD;
  const pooling = spec.pooling || 'cls+mean';
  const batchSize = rgbList.length;
  const perImageLen = 3 * size * size;

  const batchData = new Float32Array(batchSize * perImageLen);
  for (let b = 0; b < batchSize; b++) {
    batchData.set(rgbToChwFloat32(rgbList[b], size, mean, std), b * perImageLen);
  }

  const inputName = session.inputNames[0] || 'pixel_values';
  const inputTensor = new ort.Tensor('float32', batchData, [batchSize, 3, size, size]);
  const outputs = await session.run({ [inputName]: inputTensor });

  const results = new Array(batchSize);
  for (let b = 0; b < batchSize; b++) {
    results[b] = extractEmbeddingFromOutput(outputs, session, pooling, b, batchSize);
  }
  return results;
}

/**
 * Run a vision ONNX model (DINOv2 or SigLIP) on RGB pixels and return an L2-normalized Float32Array.
 */
async function computeVisionEmbedding(rgb, modelPath, modelSpec = null, options = {}) {
  const [embedding] = await computeVisionEmbeddingsBatch([rgb], modelPath, modelSpec, options);
  return embedding ?? null;
}

async function resolvePhotoSourcePath(photo) {
  const thumb = Array.isArray(photo.thumbnails) ? photo.thumbnails[0] : null;
  if (thumb && typeof thumb === 'string') {
    try {
      await fs.access(thumb);
      return thumb;
    } catch {
      // fall back to original photo path
    }
  }
  return photo.path;
}

async function extractPhotoFeatures(photo, { modelPath = null, modelId = null, useGpu = false, nativeImage = null, ffmpegPath = null } = {}) {
  const spec = modelPath ? getModelSpec(modelId) : null;
  const size = spec?.inputSize || INPUT_SIZE;
  const sourcePath = await resolvePhotoSourcePath(photo);
  const rgb = await decodeImageToRgb(sourcePath, size, { nativeImage, ffmpegPath });
  if (!rgb) {
    return { embedding: null, colorHist: null };
  }
  const colorHist = computeColorHistogram(rgb, size);
  let embedding = null;
  if (modelPath) {
    try {
      embedding = await computeVisionEmbedding(rgb, modelPath, spec, { useGpu });
    } catch (err) {
      log.warn(`[shoot-embeddings] Inference failed for ${photo.filename || photo.path}:`, err?.message || err);
    }
  }
  return { embedding, colorHist };
}

async function extractPhotoFeaturesBatch(photos, { modelPath = null, modelId = null, useGpu = false, nativeImage = null, ffmpegPath = null } = {}) {
  const spec = modelPath ? getModelSpec(modelId) : null;
  const size = spec?.inputSize || INPUT_SIZE;

  const decoded = await Promise.all(photos.map(async (photo) => {
    const sourcePath = await resolvePhotoSourcePath(photo);
    const rgb = await decodeImageToRgb(sourcePath, size, { nativeImage, ffmpegPath });
    const colorHist = rgb ? computeColorHistogram(rgb, size) : null;
    return { photo, rgb, colorHist };
  }));

  const validIndices = [];
  const validRgbs = [];
  for (let i = 0; i < decoded.length; i++) {
    if (decoded[i].rgb) {
      validIndices.push(i);
      validRgbs.push(decoded[i].rgb);
    }
  }

  const embeddings = new Array(photos.length).fill(null);
  if (modelPath && validRgbs.length > 0) {
    try {
      const batchEmbeddings = await computeVisionEmbeddingsBatch(validRgbs, modelPath, spec, { useGpu });
      for (let j = 0; j < validIndices.length; j++) {
        embeddings[validIndices[j]] = batchEmbeddings[j] ?? null;
      }
    } catch (err) {
      log.warn('[shoot-embeddings] Batch inference failed, retrying per photo:', err?.message || err);
      for (let j = 0; j < validIndices.length; j++) {
        try {
          embeddings[validIndices[j]] = await computeVisionEmbedding(validRgbs[j], modelPath, spec, { useGpu });
        } catch (singleErr) {
          log.warn(`[shoot-embeddings] Inference failed for ${decoded[validIndices[j]].photo.filename || decoded[validIndices[j]].photo.path}:`, singleErr?.message || singleErr);
        }
      }
    }
  }

  return decoded.map((entry, idx) => ({
    embedding: embeddings[idx],
    colorHist: entry.colorHist,
  }));
}

function float32ToBuffer(vec) {
  if (!vec) return null;
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

function bufferToFloat32(buf) {
  if (!buf || !buf.length || buf.length % 4 !== 0) return null;
  const out = new Float32Array(buf.length / 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = buf.readFloatLE(i * 4);
  }
  return out;
}

module.exports = {
  INPUT_SIZE,
  COLOR_HIST_DIM,
  l2Normalize,
  computeColorHistogram,
  rgbToChwFloat32,
  rgb224ToChwFloat32,
  decodeImageToRgb,
  decodeImageToRgb224,
  computeVisionEmbedding,
  computeVisionEmbeddingsBatch,
  extractPhotoFeatures,
  extractPhotoFeaturesBatch,
  float32ToBuffer,
  bufferToFloat32,
};
