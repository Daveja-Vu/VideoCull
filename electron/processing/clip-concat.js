// @ts-check
// Helpers for multi-clip combining: FFmpeg concat demuxer list generation,
// FFMETADATA1 chapter file generation, and clip range normalization.

/**
 * Normalizes and validates an array of clip ranges.
 * @param {Array<{ startSecs?: number, endSecs?: number, label?: string }> | null | undefined} clips
 * @returns {Array<{ startSecs: number, endSecs: number, label: string }>}
 */
function normalizeClipRanges(clips) {
  if (!Array.isArray(clips)) return [];
  /** @type {Array<{ startSecs: number, endSecs: number, label: string }>} */
  const result = [];
  for (let i = 0; i < clips.length; i += 1) {
    const raw = clips[i];
    if (!raw || typeof raw !== 'object') continue;
    const startSecs = Math.max(0, Number(raw.startSecs) || 0);
    const endSecs = Number(raw.endSecs);
    if (!Number.isFinite(endSecs) || endSecs <= startSecs + 0.05) continue;
    const label = typeof raw.label === 'string' && raw.label.trim()
      ? raw.label.trim()
      : `Clip ${result.length + 1}`;
    result.push({
      startSecs: Math.round(startSecs * 1000) / 1000,
      endSecs: Math.round(endSecs * 1000) / 1000,
      label,
    });
  }
  return result;
}

/**
 * Computes total duration in seconds across an array of clip ranges.
 * @param {Array<{ startSecs: number, endSecs: number }>} clips
 * @returns {number}
 */
function totalClipsDuration(clips) {
  return clips.reduce((sum, c) => sum + Math.max(0, c.endSecs - c.startSecs), 0);
}

/**
 * Escapes a file path for FFmpeg's concat demuxer (`file '...'` syntax).
 * @param {string} filePath
 * @returns {string}
 */
function escapeConcatPath(filePath) {
  return String(filePath).replace(/'/g, "'\\''");
}

/**
 * Builds the contents of an FFmpeg concat demuxer list file.
 * @param {string[]} segmentPaths
 * @returns {string}
 */
function buildConcatListFile(segmentPaths) {
  return segmentPaths.map((p) => `file '${escapeConcatPath(p)}'`).join('\n') + '\n';
}

/**
 * Escapes special characters in FFMETADATA1 tag values (=, ;, #, \, newline).
 * @param {string} text
 * @returns {string}
 */
function escapeFfmetadataValue(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/=/g, '\\=')
    .replace(/;/g, '\\;')
    .replace(/#/g, '\\#')
    .replace(/\r?\n/g, ' ');
}

/**
 * Builds an FFMETADATA1 chapter file placing one chapter at the start of each combined clip.
 * @param {Array<{ startSecs: number, endSecs: number, label?: string }>} clips
 * @returns {string}
 */
function buildFfmetadataChapters(clips) {
  const lines = [';FFMETADATA1'];
  let cursorMs = 0;
  for (let i = 0; i < clips.length; i += 1) {
    const clip = clips[i];
    const durMs = Math.max(1, Math.round((clip.endSecs - clip.startSecs) * 1000));
    const startMs = cursorMs;
    const endMs = cursorMs + durMs;
    const title = escapeFfmetadataValue(clip.label || `Clip ${i + 1}`);
    lines.push(
      '',
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      `START=${startMs}`,
      `END=${endMs}`,
      `title=${title}`,
    );
    cursorMs = endMs;
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Builds the FFmpeg CLI arguments to losslessly concatenate encoded/cut clip segments
 * (with optional FFMETADATA1 chapter injection).
 * @param {{
 *   concatListPath: string,
 *   outputPath: string,
 *   container?: string,
 *   chaptersMetadataPath?: string | null,
 * }} params
 * @returns {string[]}
 */
function buildConcatCommandArgs({ concatListPath, outputPath, container = 'mkv', chaptersMetadataPath = null }) {
  /** @type {string[]} */
  const args = ['-hide_banner', '-y', '-loglevel', 'warning', '-f', 'concat', '-safe', '0', '-i', concatListPath];
  if (chaptersMetadataPath) {
    args.push('-i', chaptersMetadataPath, '-map', '0', '-map_metadata', '1', '-map_chapters', '1');
  } else {
    args.push('-map', '0');
  }
  args.push('-c', 'copy');
  if (container === 'mp4') {
    args.push('-movflags', '+faststart');
  }
  args.push(outputPath);
  return args;
}

module.exports = {
  normalizeClipRanges,
  totalClipsDuration,
  escapeConcatPath,
  buildConcatListFile,
  escapeFfmetadataValue,
  buildFfmetadataChapters,
  buildConcatCommandArgs,
};
