const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const MODEL_ID = 'dinov2-small-q8';
const MODEL_FILENAME = 'dinov2-small-q8.onnx';
const MODEL_URL = 'https://huggingface.co/Xenova/dinov2-small/resolve/main/onnx/model_quantized.onnx';
const EXPECTED_MODEL_SIZE_MB = 22;
const MAX_REDIRECTS = 8;

function getModelsDir(userDataDir) {
  return path.join(userDataDir, 'models');
}

function getModelPath(userDataDir) {
  return path.join(getModelsDir(userDataDir), MODEL_FILENAME);
}

async function getModelStatus(userDataDir) {
  const modelPath = getModelPath(userDataDir);
  try {
    const stat = await fs.stat(modelPath);
    if (stat.isFile() && stat.size > 1024 * 1024) {
      return {
        available: true,
        modelId: MODEL_ID,
        sizeBytes: stat.size,
        expectedSizeMb: EXPECTED_MODEL_SIZE_MB,
        path: modelPath,
      };
    }
  } catch {
    // Model not downloaded yet
  }
  return {
    available: false,
    modelId: MODEL_ID,
    sizeBytes: 0,
    expectedSizeMb: EXPECTED_MODEL_SIZE_MB,
    path: modelPath,
  };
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

async function downloadModel(userDataDir, { onProgress, signal, url = MODEL_URL } = {}) {
  const modelsDir = getModelsDir(userDataDir);
  await fs.mkdir(modelsDir, { recursive: true });
  const finalPath = getModelPath(userDataDir);
  const partPath = `${finalPath}.part`;

  try {
    const res = await fetchWithRedirects(url, signal);
    const totalBytes = Number(res.headers['content-length']) || EXPECTED_MODEL_SIZE_MB * 1024 * 1024;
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
    return getModelStatus(userDataDir);
  } catch (err) {
    await fs.unlink(partPath).catch(() => {});
    throw err;
  }
}

module.exports = {
  MODEL_ID,
  MODEL_FILENAME,
  MODEL_URL,
  EXPECTED_MODEL_SIZE_MB,
  getModelsDir,
  getModelPath,
  getModelStatus,
  downloadModel,
};
