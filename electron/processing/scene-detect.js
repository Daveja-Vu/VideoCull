// @ts-check
// FFmpeg black-frame (+ optional audio silence) scene detection engine.
// Converts detected black gaps into clean non-black clip ranges with live progress & cancellation.
const { spawn } = require('child_process');

/**
 * @typedef {{ start: number, end: number, duration?: number }} TimeInterval
 * @typedef {{ startSecs: number, endSecs: number, label: string }} DetectedClip
 */

/**
 * Computes a safe temporal sampling FPS for blackdetect so we never miss a black dip
 * of `minBlackDurationSecs` while avoiding redundant filter work on 30/60fps streams.
 * @param {number} minBlackDurationSecs
 * @returns {number}
 */
function sampleFpsForMinBlack(minBlackDurationSecs) {
  if (minBlackDurationSecs <= 0.25) return 8;
  if (minBlackDurationSecs <= 0.5) return 5;
  return 4;
}

/**
 * Builds the FFmpeg CLI arguments for blackdetect or scdet (+ optional single-pass silencedetect).
 * Uses setpts=PTS-STARTPTS (and asetpts=PTS-STARTPTS) so timestamps are always 0.0-based
 * and match the player timeline even when the container has a non-zero start PTS.
 * Uses a unified cross-platform CPU pipeline (-threads 0 -skip_frame noref + adaptive fps + fast_bilinear scale).
 * @param {string} inputPath
 * @param {{
 *   detectionMode?: 'black' | 'cuts',
 *   minBlackDurationSecs?: number,
 *   cutThreshold?: number,
 *   highConfidenceSilence?: boolean,
 *   picThreshold?: number,
 *   pixThreshold?: number,
 *   silenceNoiseDb?: number,
 *   silenceMinDurationSecs?: number,
 * }} [options]
 * @returns {string[]}
 */
function buildSceneDetectArgs(inputPath, options = {}) {
  const detectionMode = options.detectionMode === 'cuts' ? 'cuts' : 'black';
  const minBlack = Math.max(0.1, Math.min(10, Number(options.minBlackDurationSecs ?? 0.5) || 0.5));
  const cutThreshold = Math.max(1, Math.min(90, Number(options.cutThreshold ?? 14) || 14));
  const picTh = Math.max(0.5, Math.min(1, Number(options.picThreshold ?? 0.95) || 0.95));
  const pixTh = Math.max(0.01, Math.min(0.5, Number(options.pixThreshold ?? 0.10) || 0.10));
  const highConfidence = Boolean(options.highConfidenceSilence);
  const noiseDb = Number.isFinite(Number(options.silenceNoiseDb)) ? Number(options.silenceNoiseDb) : -35;
  const silenceDur = Math.max(0.1, Math.min(5, Number(options.silenceMinDurationSecs ?? 0.4) || 0.4));
  const sampleFps = detectionMode === 'cuts' ? 4 : sampleFpsForMinBlack(minBlack);

  const vfParts = [
    'setpts=PTS-STARTPTS',
    `fps=${sampleFps}`,
    'scale=160:-2:flags=fast_bilinear',
    detectionMode === 'cuts'
      ? `scdet=t=${cutThreshold}`
      : `blackdetect=d=${minBlack}:pic_th=${picTh}:pix_th=${pixTh}`,
  ];

  const args = [
    '-hide_banner',
    '-threads', '0',
    '-skip_frame', 'noref',
    '-i', inputPath,
    '-sn',
    '-dn',
    '-vf', vfParts.join(','),
  ];

  if (highConfidence) {
    args.push('-af', `asetpts=PTS-STARTPTS,silencedetect=noise=${noiseDb}dB:d=${silenceDur}`);
  } else {
    args.push('-an');
  }

  args.push('-f', 'null', '-');
  return args;
}

/**
 * Parses `lavfi.scd.time: <secs>` entries from FFmpeg `scdet` stderr output.
 * @param {string} text
 * @returns {number[]}
 */
function parseScdetOutput(text) {
  /** @type {number[]} */
  const times = [];
  const re = /lavfi\.scd\.time:\s*([0-9]+(?:\.[0-9]+)?)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const t = Number(match[1]);
    if (Number.isFinite(t) && t > 0) times.push(t);
  }
  return times;
}

/**
 * Keeps only hard-cut timestamps that fall within ±toleranceSecs of an audio silence interval.
 * @param {number[]} cutTimes
 * @param {TimeInterval[]} silenceIntervals
 * @param {number} [toleranceSecs]
 * @returns {number[]}
 */
function filterCutPointsBySilence(cutTimes, silenceIntervals, toleranceSecs = 0.5) {
  if (!cutTimes.length || !silenceIntervals.length) return [];
  const tol = Math.max(0, Number(toleranceSecs) || 0);
  return cutTimes.filter((t) => silenceIntervals.some(
    (s) => t >= (s.start - tol) && t <= (s.end + tol)
  ));
}

/**
 * Converts hard-cut timestamps into contiguous clips covering the full video without dropping footage,
 * enforcing `minClipLengthSecs` as the minimum spacing between kept cut points.
 * @param {number[]} cutTimes
 * @param {number} totalDurationSecs
 * @param {number} [minClipLengthSecs]
 * @returns {DetectedClip[]}
 */
function cutPointsToClips(cutTimes, totalDurationSecs, minClipLengthSecs = 30) {
  const dur = Number(totalDurationSecs);
  if (!Number.isFinite(dur) || dur <= 0) return [];
  const minLen = Math.max(1, Number(minClipLengthSecs) || 1);
  const sorted = [...cutTimes]
    .filter((t) => Number.isFinite(t) && t > 0 && t < dur)
    .sort((a, b) => a - b);

  /** @type {number[]} */
  const keptCuts = [];
  let lastBoundary = 0;
  for (const t of sorted) {
    if ((t - lastBoundary) >= minLen && (dur - t) >= minLen) {
      keptCuts.push(t);
      lastBoundary = t;
    }
  }
  if (!keptCuts.length) return [];

  const boundaries = [0, ...keptCuts, dur];
  /** @type {DetectedClip[]} */
  const clips = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    clips.push({
      startSecs: Math.round(boundaries[i] * 100) / 100,
      endSecs: Math.round(boundaries[i + 1] * 100) / 100,
      label: `Clip ${String(i + 1).padStart(2, '0')}`,
    });
  }
  return clips;
}

/**
 * Parses `black_start:... black_end:... black_duration:...` entries from FFmpeg stderr.
 * @param {string} text
 * @returns {TimeInterval[]}
 */
function parseBlackDetectOutput(text) {
  /** @type {TimeInterval[]} */
  const gaps = [];
  const re = /black_start:\s*([0-9]+(?:\.[0-9]+)?)\s+black_end:\s*([0-9]+(?:\.[0-9]+)?)\s+black_duration:\s*([0-9]+(?:\.[0-9]+)?)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    const duration = Number(match[3]);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      gaps.push({ start, end, duration: Number.isFinite(duration) ? duration : end - start });
    }
  }
  return gaps;
}

/**
 * Parses `silence_start:` / `silence_end:` entries from FFmpeg stderr.
 * @param {string} text
 * @param {number} [totalDurationSecs]
 * @returns {TimeInterval[]}
 */
function parseSilenceDetectOutput(text, totalDurationSecs = 0) {
  /** @type {TimeInterval[]} */
  const intervals = [];
  const re = /silence_(start|end):\s*(-?[0-9]+(?:\.[0-9]+)?)/g;
  /** @type {number | null} */
  let openStart = null;
  let match;
  while ((match = re.exec(text)) !== null) {
    const kind = match[1];
    const value = Math.max(0, Number(match[2]));
    if (!Number.isFinite(value)) continue;
    if (kind === 'start') {
      openStart = value;
    } else if (kind === 'end') {
      const start = openStart !== null ? openStart : 0;
      if (value >= start) {
        intervals.push({ start, end: value, duration: value - start });
      }
      openStart = null;
    }
  }
  if (openStart !== null && totalDurationSecs > openStart) {
    intervals.push({ start: openStart, end: totalDurationSecs, duration: totalDurationSecs - openStart });
  }
  return intervals;
}

/**
 * Parses the latest `time=HH:MM:SS.xx` progress timestamp from an FFmpeg stderr chunk.
 * @param {string} chunk
 * @returns {number | null}
 */
function parseFfmpegStderrTime(chunk) {
  const re = /time=(\d{2,}):(\d{2}):(\d{2}(?:\.\d+)?)/g;
  let lastSecs = null;
  let match;
  while ((match = re.exec(chunk)) !== null) {
    const h = Number(match[1]);
    const m = Number(match[2]);
    const s = Number(match[3]);
    if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)) {
      lastSecs = h * 3600 + m * 60 + s;
    }
  }
  return lastSecs;
}

/**
 * Keeps only black gaps that overlap a detected audio silence interval (within ±toleranceSecs).
 * @param {TimeInterval[]} blackGaps
 * @param {TimeInterval[]} silenceIntervals
 * @param {number} [toleranceSecs]
 * @returns {TimeInterval[]}
 */
function filterBlackGapsBySilence(blackGaps, silenceIntervals, toleranceSecs = 0.5) {
  if (!blackGaps.length || !silenceIntervals.length) return [];
  const tol = Math.max(0, Number(toleranceSecs) || 0);
  return blackGaps.filter((b) => silenceIntervals.some(
    (s) => b.end >= (s.start - tol) && b.start <= (s.end + tol)
  ));
}

/**
 * Merges adjacent or overlapping gaps within `mergeWithinSecs` of each other.
 * @param {TimeInterval[]} gaps
 * @param {number} [mergeWithinSecs]
 * @returns {TimeInterval[]}
 */
function mergeAdjacentGaps(gaps, mergeWithinSecs = 0.5) {
  if (!gaps.length) return [];
  const sorted = [...gaps]
    .filter((g) => Number.isFinite(g.start) && Number.isFinite(g.end) && g.end >= g.start)
    .sort((a, b) => a.start - b.start);
  if (!sorted.length) return [];

  const tol = Math.max(0, Number(mergeWithinSecs) || 0);
  /** @type {TimeInterval[]} */
  const merged = [{ start: sorted[0].start, end: sorted[0].end }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const prev = merged[merged.length - 1];
    if (cur.start - prev.end <= tol) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

/**
 * Converts black gaps into non-black clip ranges (`prev_black_end -> next_black_start`),
 * cleanly stripping leading, trailing, and inter-scene black padding, and filtering out
 * short slivers below `minClipLengthSecs`.
 * @param {TimeInterval[]} gaps
 * @param {number} totalDurationSecs
 * @param {number} [minClipLengthSecs]
 * @returns {DetectedClip[]}
 */
function gapsToClips(gaps, totalDurationSecs, minClipLengthSecs = 30) {
  const dur = Number(totalDurationSecs);
  if (!Number.isFinite(dur) || dur <= 0) return [];
  const minLen = Math.max(1, Number(minClipLengthSecs) || 1);
  const merged = mergeAdjacentGaps(gaps, 0.5);

  /** @type {Array<{ startSecs: number, endSecs: number }>} */
  const rawClips = [];
  let cursor = 0;
  for (const gap of merged) {
    const gStart = Math.max(0, Math.min(dur, gap.start));
    const gEnd = Math.max(gStart, Math.min(dur, gap.end));
    if (gStart > cursor) {
      rawClips.push({ startSecs: cursor, endSecs: gStart });
    }
    cursor = Math.max(cursor, gEnd);
  }
  if (dur > cursor) {
    rawClips.push({ startSecs: cursor, endSecs: dur });
  }

  const kept = rawClips.filter((c) => (c.endSecs - c.startSecs) >= minLen);
  const padWidth = kept.length >= 10 ? 2 : 2;
  return kept.map((c, idx) => ({
    startSecs: Math.round(c.startSecs * 100) / 100,
    endSecs: Math.round(c.endSecs * 100) / 100,
    label: `Clip ${String(idx + 1).padStart(padWidth, '0')}`,
  }));
}

/** @type {Map<string, import('child_process').ChildProcess>} */
const activeSceneDetectProcs = new Map();

/**
 * Cancels an in-flight scene detection job by ID.
 * @param {string} jobId
 * @returns {boolean}
 */
function cancelSceneDetection(jobId) {
  const child = activeSceneDetectProcs.get(jobId);
  if (!child) return false;
  activeSceneDetectProcs.delete(jobId);
  try {
    child.kill('SIGTERM');
    setTimeout(() => {
      try {
        if (!child.killed) child.kill('SIGKILL');
      } catch { /* ignore */ }
    }, 1500).unref();
  } catch { /* ignore */ }
  return true;
}

/**
 * Runs FFmpeg black-frame (+ optional silence) detection on a video file.
 * @param {{
 *   jobId: string,
 *   ffmpegPath: string,
 *   inputPath: string,
 *   durationSecs: number,
 *   minBlackDurationSecs?: number,
 *   highConfidenceSilence?: boolean,
 *   speedMode?: 'balanced' | 'fast' | 'accurate',
 *   minClipLengthSecs?: number,
 *   onProgress?: (progress: { jobId: string, percent: number, currentTimeSecs: number, durationSecs: number }) => void,
 * }} options
 * @returns {Promise<{
 *   ok: boolean,
 *   cancelled?: boolean,
 *   error?: string,
 *   clips: DetectedClip[],
 *   blackGapsCount: number,
 *   filteredGapsCount: number,
 *   silenceIntervalsCount: number,
 * }>}
 */
/**
 * @typedef {{
 *   jobId: string,
 *   ffmpegPath: string,
 *   inputPath: string,
 *   durationSecs: number,
 *   detectionMode?: 'black' | 'cuts',
 *   minBlackDurationSecs?: number,
 *   cutThreshold?: number,
 *   highConfidenceSilence?: boolean,
 *   minClipLengthSecs?: number,
 *   onProgress?: (progress: { jobId: string, percent: number, currentTimeSecs: number, durationSecs: number }) => void,
 * }} SceneDetectRunOptions
 */

/**
 * Runs FFmpeg black-frame or hard-cut (+ optional silence) detection on a video file.
 * @param {SceneDetectRunOptions} options
 * @returns {Promise<{
 *   ok: boolean,
 *   cancelled?: boolean,
 *   error?: string,
 *   clips: DetectedClip[],
 *   blackGapsCount: number,
 *   filteredGapsCount: number,
 *   silenceIntervalsCount: number,
 * }>}
 */
function runSceneDetection(options) {
  const {
    jobId,
    ffmpegPath,
    inputPath,
    durationSecs,
    detectionMode = 'black',
    minBlackDurationSecs = 0.5,
    cutThreshold = 14,
    highConfidenceSilence = false,
    minClipLengthSecs = 30,
    onProgress,
  } = options;

  return new Promise((resolve) => {
    const args = buildSceneDetectArgs(inputPath, {
      detectionMode,
      minBlackDurationSecs,
      cutThreshold,
      highConfidenceSilence,
    });

    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    activeSceneDetectProcs.set(jobId, child);

    let stderrBuf = '';
    let lastEmitMs = 0;

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrBuf += text;
      if (onProgress && durationSecs > 0) {
        const now = Date.now();
        if (now - lastEmitMs >= 150) {
          const secs = parseFfmpegStderrTime(text);
          if (secs !== null) {
            lastEmitMs = now;
            const percent = Math.max(0, Math.min(99, Math.round((secs / durationSecs) * 100)));
            onProgress({ jobId, percent, currentTimeSecs: secs, durationSecs });
          }
        }
      }
    });

    child.on('error', (err) => {
      activeSceneDetectProcs.delete(jobId);
      resolve({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        clips: [],
        blackGapsCount: 0,
        filteredGapsCount: 0,
        silenceIntervalsCount: 0,
      });
    });

    child.on('close', (code, signal) => {
      const wasCancelled = !activeSceneDetectProcs.has(jobId);
      activeSceneDetectProcs.delete(jobId);

      if (wasCancelled || signal === 'SIGTERM' || signal === 'SIGKILL') {
        resolve({
          ok: false,
          cancelled: true,
          clips: [],
          blackGapsCount: 0,
          filteredGapsCount: 0,
          silenceIntervalsCount: 0,
        });
        return;
      }

      if (code !== 0) {
        const tail = stderrBuf.trim().split(/\r?\n/).slice(-4).join(' | ');
        resolve({
          ok: false,
          error: tail || `FFmpeg exited with code ${code}`,
          clips: [],
          blackGapsCount: 0,
          filteredGapsCount: 0,
          silenceIntervalsCount: 0,
        });
        return;
      }

      const silenceIntervals = highConfidenceSilence
        ? parseSilenceDetectOutput(stderrBuf, durationSecs)
        : [];

      let rawBreaksCount = 0;
      let filteredBreaksCount = 0;
      /** @type {DetectedClip[]} */
      let clips = [];

      if (detectionMode === 'cuts') {
        const rawCuts = parseScdetOutput(stderrBuf);
        const effectiveCuts = highConfidenceSilence
          ? filterCutPointsBySilence(rawCuts, silenceIntervals, 0.5)
          : rawCuts;
        rawBreaksCount = rawCuts.length;
        filteredBreaksCount = effectiveCuts.length;
        clips = cutPointsToClips(effectiveCuts, durationSecs, minClipLengthSecs);
      } else {
        const blackGaps = parseBlackDetectOutput(stderrBuf);
        const effectiveGaps = highConfidenceSilence
          ? filterBlackGapsBySilence(blackGaps, silenceIntervals, 0.5)
          : blackGaps;
        rawBreaksCount = blackGaps.length;
        filteredBreaksCount = effectiveGaps.length;
        clips = gapsToClips(effectiveGaps, durationSecs, minClipLengthSecs);
      }

      if (onProgress && durationSecs > 0) {
        onProgress({ jobId, percent: 100, currentTimeSecs: durationSecs, durationSecs });
      }

      resolve({
        ok: true,
        clips,
        blackGapsCount: rawBreaksCount,
        filteredGapsCount: filteredBreaksCount,
        silenceIntervalsCount: silenceIntervals.length,
      });
    });
  });
}

module.exports = {
  buildSceneDetectArgs,
  parseBlackDetectOutput,
  parseScdetOutput,
  parseSilenceDetectOutput,
  parseFfmpegStderrTime,
  filterBlackGapsBySilence,
  filterCutPointsBySilence,
  mergeAdjacentGaps,
  gapsToClips,
  cutPointsToClips,
  runSceneDetection,
  cancelSceneDetection,
};
