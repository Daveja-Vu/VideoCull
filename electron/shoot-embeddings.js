const fs = require('fs/promises');
const { spawn } = require('child_process');
const log = require('./logger');

const INPUT_SIZE = 224;
const COLOR_HIST_DIM = 48; // 32 HSV/Lum histogram bins + 16 4x4 coarse spatial luminance/warmth bins
const IMAGENET_MEAN = [0.485, 0.456, 0.406];
const IMAGENET_STD = [0.229, 0.224, 0.225];

let cachedOrt = null;
let cachedSession = null;
let cachedSessionPath = null;

function getOrt() {
  if (cachedOrt === false) return null;
  if (cachedOrt) return cachedOrt;
  try {
    cachedOrt = require('onnxruntime-node');
    return cachedOrt;
  } catch (err) {
    log.warn('[shoot-embeddings] onnxruntime-node unavailable, falling back to color+EXIF mode:', err?.message || err);
    cachedOrt = false;
    return null;
  }
}

async function getInferenceSession(modelPath) {
  const ort = getOrt();
  if (!ort) return null;
  if (cachedSession && cachedSessionPath === modelPath) return cachedSession;

  if (cachedSession) {
    try {
      await cachedSession.release?.();
    } catch {
      // ignore release error
    }
    cachedSession = null;
    cachedSessionPath = null;
  }

  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
  });
  cachedSession = session;
  cachedSessionPath = modelPath;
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
 * Decode an image file into a 224x224 RGB Uint8Array (length 224*224*3).
 * Uses Electron nativeImage first (fast, in-process), with optional FFmpeg fallback.
 */
async function decodeImageToRgb224(imagePath, { nativeImage, ffmpegPath } = {}) {
  if (nativeImage) {
    try {
      const img = nativeImage.createFromPath(imagePath);
      if (img && !img.isEmpty()) {
        const resized = img.resize({ width: INPUT_SIZE, height: INPUT_SIZE, quality: 'good' });
        const bitmap = resized.toBitmap(); // BGRA 4 bytes per pixel
        const expectedLen = INPUT_SIZE * INPUT_SIZE * 4;
        if (bitmap && bitmap.length >= expectedLen) {
          const rgb = new Uint8Array(INPUT_SIZE * INPUT_SIZE * 3);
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
    return decodeWithFfmpegRgb224(imagePath, ffmpegPath);
  }
  return null;
}

function decodeWithFfmpegRgb224(imagePath, ffmpegPath) {
  return new Promise((resolve) => {
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', imagePath,
      '-frames:v', '1',
      '-vf', `scale=${INPUT_SIZE}:${INPUT_SIZE}:flags=bilinear`,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1',
    ];
    const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    let total = 0;
    const expected = INPUT_SIZE * INPUT_SIZE * 3;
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
 * Compute a compact 48-dim L2-normalized perceptual color & lighting descriptor from 224x224 RGB.
 * - Bins 0..31: 8 hue x 2 saturation x 2 lightness bins (32 bins)
 * - Bins 32..47: 4x4 spatial luminance & color-temperature layout (16 bins)
 */
function computeColorHistogram(rgb224) {
  const hist = new Float32Array(COLOR_HIST_DIM);
  const pixelCount = INPUT_SIZE * INPUT_SIZE;
  const stride = 2; // sample every 2nd pixel in x & y (112x112 = 12,544 pixels)
  const cellSums = new Float32Array(16);
  const cellCounts = new Float32Array(16);
  let sampled = 0;

  for (let y = 0; y < INPUT_SIZE; y += stride) {
    const cellY = Math.min(3, (y * 4) >> 8 || Math.floor((y * 4) / INPUT_SIZE));
    for (let x = 0; x < INPUT_SIZE; x += stride) {
      const idx = (y * INPUT_SIZE + x) * 3;
      const r = rgb224[idx] / 255;
      const g = rgb224[idx + 1] / 255;
      const b = rgb224[idx + 2] / 255;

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

      const cellX = Math.min(3, Math.floor((x * 4) / INPUT_SIZE));
      const cellIdx = cellY * 4 + cellX;
      // Encode combined brightness and warm/cool bias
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
 * Convert 224x224 RGB Uint8Array into CHW Float32Array normalized with ImageNet mean/std.
 */
function rgb224ToChwFloat32(rgb224) {
  const hw = INPUT_SIZE * INPUT_SIZE;
  const tensor = new Float32Array(3 * hw);
  for (let i = 0; i < hw; i++) {
    const src = i * 3;
    tensor[i] = (rgb224[src] / 255 - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
    tensor[hw + i] = (rgb224[src + 1] / 255 - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
    tensor[2 * hw + i] = (rgb224[src + 2] / 255 - IMAGENET_MEAN[2]) / IMAGENET_STD[2];
  }
  return tensor;
}

/**
 * Run DINOv2-small ONNX model on 224x224 RGB and return an L2-normalized 384-dim Float32Array.
 */
async function computeVisionEmbedding(rgb224, modelPath) {
  const ort = getOrt();
  if (!ort || !modelPath) return null;
  const session = await getInferenceSession(modelPath);
  if (!session) return null;

  const inputName = session.inputNames[0] || 'pixel_values';
  const inputData = rgb224ToChwFloat32(rgb224);
  const inputTensor = new ort.Tensor('float32', inputData, [1, 3, INPUT_SIZE, INPUT_SIZE]);
  const outputs = await session.run({ [inputName]: inputTensor });

  const outputName = session.outputNames[0];
  const output = outputs[outputName] || Object.values(outputs)[0];
  if (!output || !output.data) return null;

  const dims = output.dims || [];
  const data = output.data;
  // DINOv2 last_hidden_state is [1, num_tokens, hidden_size] (e.g. [1, 257, 384]).
  // Token 0 is the CLS token; combining CLS + mean patch tokens gives strong scene+subject representation.
  let hiddenSize = data.length;
  let numTokens = 1;
  if (dims.length === 3) {
    numTokens = dims[1];
    hiddenSize = dims[2];
  } else if (dims.length === 2) {
    hiddenSize = dims[1];
  }

  const vec = new Float32Array(hiddenSize);
  if (numTokens > 1) {
    const patchCount = numTokens - 1;
    for (let d = 0; d < hiddenSize; d++) {
      let patchSum = 0;
      for (let t = 1; t < numTokens; t++) {
        patchSum += data[t * hiddenSize + d];
      }
      // 60% CLS token + 40% mean patch tokens
      vec[d] = data[d] * 0.6 + (patchSum / patchCount) * 0.4;
    }
  } else {
    for (let d = 0; d < hiddenSize; d++) {
      vec[d] = data[d];
    }
  }

  return l2Normalize(vec);
}

/**
 * Pick the fastest available readable image source for a photo:
 * prefer the already-cached thumbnail (already EXIF-rotated & local), fall back to original file.
 */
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

async function extractPhotoFeatures(photo, { modelPath = null, nativeImage = null, ffmpegPath = null } = {}) {
  const sourcePath = await resolvePhotoSourcePath(photo);
  const rgb224 = await decodeImageToRgb224(sourcePath, { nativeImage, ffmpegPath });
  if (!rgb224) {
    return { embedding: null, colorHist: null };
  }
  const colorHist = computeColorHistogram(rgb224);
  let embedding = null;
  if (modelPath) {
    try {
      embedding = await computeVisionEmbedding(rgb224, modelPath);
    } catch (err) {
      log.warn(`[shoot-embeddings] Inference failed for ${photo.filename || photo.path}:`, err?.message || err);
    }
  }
  return { embedding, colorHist };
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
  rgb224ToChwFloat32,
  decodeImageToRgb224,
  computeVisionEmbedding,
  extractPhotoFeatures,
  float32ToBuffer,
  bufferToFloat32,
};
