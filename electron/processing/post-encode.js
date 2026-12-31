// @ts-check
// Post-encode metadata probing (for CompareView) and post-encode decision actions
// (Keep Encoded · Trash Original with optional stem rename, Keep Original · Trash Encoded, Keep Both).
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

/**
 * Parses an ffprobe rational frame rate string like "30000/1001" or "60/1".
 * @param {string | undefined} raw
 * @returns {number | null}
 */
function parseFrameRate(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 100) / 100;
    }
    return null;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

/**
 * Probes an encoded output video file using ffprobe and returns a Video-compatible metadata payload
 * for side-by-side CompareView.
 * @param {string} filePath
 * @param {string | null} ffprobePath
 * @param {string} syntheticId
 */
async function probeOutputVideoMetadata(filePath, ffprobePath, syntheticId) {
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).replace(/^\./, '').toLowerCase() || null;

  /** @type {any} */
  const base = {
    id: syntheticId,
    filename: path.basename(filePath),
    path: filePath,
    sizeBytes: stat.size,
    date: Math.round(stat.mtimeMs),
    durationSecs: null,
    duplicateHash: null,
    status: 'pending',
    thumbnails: [],
    rating: 0,
    favorite: false,
    compatible: true,
    videoCodec: null,
    audioCodec: null,
    videoBitrate: null,
    audioBitrate: null,
    totalBitrate: null,
    containerFormat: ext,
    width: null,
    height: null,
    fps: null,
  };

  if (!ffprobePath) return base;

  try {
    const { stdout } = await execFileAsync(
      ffprobePath,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 }
    );
    const parsed = JSON.parse(stdout || '{}');
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const format = parsed.format || {};
    const vStream = streams.find((/** @type {any} */ s) => s.codec_type === 'video');
    const aStream = streams.find((/** @type {any} */ s) => s.codec_type === 'audio');

    const duration = Number(format.duration ?? vStream?.duration);
    if (Number.isFinite(duration) && duration > 0) base.durationSecs = duration;

    const totalBr = Number(format.bit_rate);
    if (Number.isFinite(totalBr) && totalBr > 0) base.totalBitrate = Math.round(totalBr);

    if (vStream) {
      if (typeof vStream.codec_name === 'string') base.videoCodec = vStream.codec_name;
      if (Number.isFinite(Number(vStream.width))) base.width = Number(vStream.width);
      if (Number.isFinite(Number(vStream.height))) base.height = Number(vStream.height);
      base.fps = parseFrameRate(vStream.avg_frame_rate) ?? parseFrameRate(vStream.r_frame_rate);
      const vBr = Number(vStream.bit_rate);
      if (Number.isFinite(vBr) && vBr > 0) base.videoBitrate = Math.round(vBr);
    }

    if (aStream) {
      if (typeof aStream.codec_name === 'string') base.audioCodec = aStream.codec_name;
      const aBr = Number(aStream.bit_rate);
      if (Number.isFinite(aBr) && aBr > 0) base.audioBitrate = Math.round(aBr);
    }

    // Check web playback compatibility (Chromium supports h264, vp8, vp9, av1, and hevc on macOS/HW)
    const codecLower = (base.videoCodec || '').toLowerCase();
    base.compatible = ['h264', 'avc1', 'hevc', 'h265', 'vp8', 'vp9', 'av1', ''].includes(codecLower);
  } catch {
    // Non-fatal: still return stat-based metadata so CompareView can open
  }

  return base;
}

/**
 * Detects whether a `shell.trashItem` error means the target volume (e.g. an SMB/NAS mount)
 * has no Trash / Recycle Bin.
 * @param {unknown} err
 * @returns {boolean}
 */
function isTrashUnavailableError(err) {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /failed to perform delete operation|trash|recycle bin|doesn't have one|not supported/i.test(msg);
}

/**
 * Applies a post-encode decision to a completed job:
 * - 'keep_encoded': Trashes original file, optionally renames encoded file to original stem
 *   (keeping the encoded container extension).
 * - 'keep_original': Trashes encoded file.
 * - 'keep_both': Leaves both files untouched.
 *
 * @param {{
 *   job: { id: string, sourcePath: string, outputPath: string },
 *   decision: 'keep_encoded' | 'keep_original' | 'keep_both',
 *   renameToOriginalStem?: boolean,
 *   permanentDeleteIfNoTrash?: boolean,
 *   trashItemFn: (filePath: string) => Promise<void>,
 *   unlinkFn?: (filePath: string) => Promise<void>,
 * }} params
 * @returns {Promise<{
 *   ok: boolean,
 *   decision: 'keep_encoded' | 'keep_original' | 'keep_both',
 *   finalEncodedPath: string,
 *   trashedPath: string | null,
 *   renamed: boolean,
 *   permanentlyDeleted?: boolean,
 *   trashUnavailable?: boolean,
 *   error?: string,
 * }>}
 */
async function applyProcessingDecision({
  job,
  decision,
  renameToOriginalStem = false,
  permanentDeleteIfNoTrash = false,
  trashItemFn,
  unlinkFn = (p) => fs.promises.unlink(p),
}) {
  if (decision === 'keep_both') {
    return {
      ok: true,
      decision,
      finalEncodedPath: job.outputPath,
      trashedPath: null,
      renamed: false,
    };
  }

  /** @param {string} targetPath */
  const removeFile = async (targetPath) => {
    try {
      await trashItemFn(targetPath);
      return { ok: true, permanentlyDeleted: false, trashUnavailable: false };
    } catch (err) {
      if (isTrashUnavailableError(err)) {
        if (permanentDeleteIfNoTrash) {
          await unlinkFn(targetPath);
          return { ok: true, permanentlyDeleted: true, trashUnavailable: false };
        }
        return {
          ok: false,
          permanentlyDeleted: false,
          trashUnavailable: true,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      throw err;
    }
  };

  if (decision === 'keep_original') {
    let permanentlyDeleted = false;
    if (fs.existsSync(job.outputPath)) {
      const rm = await removeFile(job.outputPath);
      if (!rm.ok) {
        return {
          ok: false,
          decision,
          finalEncodedPath: job.outputPath,
          trashedPath: null,
          renamed: false,
          trashUnavailable: rm.trashUnavailable,
          error: rm.error,
        };
      }
      permanentlyDeleted = rm.permanentlyDeleted;
    }
    return {
      ok: true,
      decision,
      finalEncodedPath: job.outputPath,
      trashedPath: job.outputPath,
      renamed: false,
      permanentlyDeleted,
    };
  }

  // decision === 'keep_encoded'
  if (!fs.existsSync(job.outputPath)) {
    return {
      ok: false,
      decision,
      finalEncodedPath: job.outputPath,
      trashedPath: null,
      renamed: false,
      error: `Encoded file not found: ${job.outputPath}`,
    };
  }

  let permanentlyDeleted = false;
  if (fs.existsSync(job.sourcePath)) {
    const rm = await removeFile(job.sourcePath);
    if (!rm.ok) {
      return {
        ok: false,
        decision,
        finalEncodedPath: job.outputPath,
        trashedPath: null,
        renamed: false,
        trashUnavailable: rm.trashUnavailable,
        error: rm.error,
      };
    }
    permanentlyDeleted = rm.permanentlyDeleted;
  }

  let finalEncodedPath = job.outputPath;
  let renamed = false;

  if (renameToOriginalStem) {
    const srcParsed = path.parse(job.sourcePath);
    const outParsed = path.parse(job.outputPath);
    // Only rename within the encoded file's current directory to avoid cross-device EXDEV rename errors
    const desiredPath = path.join(outParsed.dir, `${srcParsed.name}${outParsed.ext}`);
    if (path.resolve(desiredPath) !== path.resolve(job.outputPath) && !fs.existsSync(desiredPath)) {
      fs.renameSync(job.outputPath, desiredPath);
      finalEncodedPath = desiredPath;
      renamed = true;
    }
  }

  return {
    ok: true,
    decision,
    finalEncodedPath,
    trashedPath: job.sourcePath,
    renamed,
    permanentlyDeleted,
  };
}

module.exports = {
  parseFrameRate,
  probeOutputVideoMetadata,
  applyProcessingDecision,
};
