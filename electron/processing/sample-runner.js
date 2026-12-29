// @ts-check
// Runs a fast 10-second sample encode from the middle of a video into a temp directory
// so the user can inspect quality in CompareView before launching a full batch.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { locateBinary } = require('./binary-locator');
const { getTool } = require('./tools');
const { probeOutputVideoMetadata } = require('./post-encode');

/**
 * Picks a representative 10-second sample window from the middle of a video.
 * @param {number | null | undefined} durationSecs
 * @returns {{ sampleStartSec: number, sampleDurationSec: number }}
 */
function chooseSampleWindow(durationSecs) {
  const dur = Number(durationSecs);
  if (!Number.isFinite(dur) || dur <= 0) {
    return { sampleStartSec: 0, sampleDurationSec: 10 };
  }
  if (dur <= 10) {
    return { sampleStartSec: 0, sampleDurationSec: Math.max(1, Math.floor(dur)) };
  }
  if (dur <= 20) {
    return { sampleStartSec: Math.floor((dur - 10) / 2), sampleDurationSec: 10 };
  }
  return { sampleStartSec: Math.floor(dur * 0.4), sampleDurationSec: 10 };
}

/**
 * Encodes a 10-second sample slice using the specified profile and returns probed Video metadata.
 * @param {{
 *   sourcePath: string,
 *   durationSecs?: number | null,
 *   profile: any,
 *   settings: any,
 *   tempDir?: string,
 *   locateBinaryFn?: typeof locateBinary,
 *   spawnProcess?: (cmd: string, args: string[], opts: any) => import('child_process').ChildProcess,
 * }} params
 */
async function runSampleEncode({
  sourcePath,
  durationSecs = null,
  profile,
  settings,
  tempDir = path.join(os.tmpdir(), 'videocull-samples'),
  locateBinaryFn = locateBinary,
  spawnProcess = spawn,
}) {
  const tool = getTool(profile.toolId);
  if (!tool) {
    return { ok: false, error: `Unknown processing tool: ${profile.toolId}` };
  }

  const binaryKey = profile.toolId === 'handbrake-cli' ? 'handbrake-cli' : 'ffmpeg';
  const overridePath = profile.toolId === 'handbrake-cli' ? settings?.handbrakeCliPath : settings?.ffmpegPath;
  const binaryInfo = await locateBinaryFn(binaryKey, {
    overridePath: overridePath || null,
    allowBundledFallback: binaryKey === 'ffmpeg',
    probeVersion: false,
  });

  if (!binaryInfo.found || !binaryInfo.path) {
    return {
      ok: false,
      error: binaryInfo.error || `${tool.label} not found. Configure it in Settings → Processing.`,
    };
  }

  const capabilities = await tool.probeCapabilities(binaryInfo.path);
  const { sampleStartSec, sampleDurationSec } = chooseSampleWindow(durationSecs);

  fs.mkdirSync(tempDir, { recursive: true });
  const ext = (profile.container || 'mkv').replace(/^\./, '').toLowerCase();
  const sampleId = crypto.randomUUID().slice(0, 8);
  const outPath = path.join(tempDir, `sample-${sampleId}.${ext}`);

  const { args } = tool.buildCommand(
    { sourcePath, sampleStartSec, sampleDurationSec },
    profile,
    outPath,
    capabilities
  );

  let stderrTail = '';
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawnProcess(/** @type {string} */ (binaryInfo.path), args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child.stderr) {
      child.stderr.on('data', (/** @type {Buffer} */ chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
      });
    }
    child.once('error', reject);
    child.once('close', (/** @type {number | null} */ code) => resolve(code));
  });

  if (exitCode !== 0 || !fs.existsSync(outPath)) {
    try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch { /* ignore */ }
    return {
      ok: false,
      error: `Sample encode failed (exit code ${exitCode}).${stderrTail ? ` ${stderrTail.trim().split('\n').slice(-2).join(' ')}` : ''}`,
    };
  }

  const ffprobeInfo = await locateBinaryFn('ffprobe', {
    overridePath: settings?.ffprobePath || null,
    allowBundledFallback: true,
    probeVersion: false,
  });
  const sampleVideo = await probeOutputVideoMetadata(
    outPath,
    ffprobeInfo.found ? ffprobeInfo.path : null,
    `sample::${sampleId}`
  );
  sampleVideo.filename = `${path.parse(sourcePath).name} (10s sample).${ext}`;

  return {
    ok: true,
    sampleVideo,
    samplePath: outPath,
    sampleStartSec,
    sampleDurationSec,
  };
}

module.exports = {
  chooseSampleWindow,
  runSampleEncode,
};
