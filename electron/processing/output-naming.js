// @ts-check
// Output path resolution, filename token expansion, conflict/overwrite handling,
// atomic temp-file path generation, and configurable size-savings flagging.
const fs = require('fs');
const path = require('path');

const DEFAULT_FILENAME_PATTERN = '{name}_{codec}.{ext}';

/**
 * Strips path separators and OS-reserved filename characters from a token value.
 * @param {string} value
 * @returns {string}
 */
function sanitizeFilenameToken(value) {
  return String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '');
}

/**
 * Expands a filename pattern using {name}, {codec}, {profile}, {clip}, {ext}.
 * Ensures the resulting filename always ends with `.${ext}`.
 * @param {string} pattern
 * @param {{ name: string, codec?: string, profile?: string, clip?: string, ext: string }} tokens
 * @returns {string}
 */
function expandFilenamePattern(pattern, tokens) {
  const rawPattern = (typeof pattern === 'string' && pattern.trim()) ? pattern.trim() : DEFAULT_FILENAME_PATTERN;
  const cleanExt = sanitizeFilenameToken(tokens.ext || 'mp4').replace(/^\.+/, '').toLowerCase() || 'mp4';
  const cleanName = sanitizeFilenameToken(tokens.name || 'video') || 'video';
  const cleanCodec = sanitizeFilenameToken(tokens.codec || 'encoded') || 'encoded';
  const cleanProfile = sanitizeFilenameToken(tokens.profile || 'profile') || 'profile';
  const cleanClip = sanitizeFilenameToken(tokens.clip || '');

  const hasClipToken = /\{clip\}/i.test(rawPattern);
  const nameWithClip = cleanClip && !hasClipToken ? `${cleanName}_${cleanClip}` : cleanName;

  let expanded = rawPattern
    .replace(/\{name\}/gi, nameWithClip)
    .replace(/\{codec\}/gi, cleanCodec)
    .replace(/\{profile\}/gi, cleanProfile)
    .replace(/\{clip\}/gi, cleanClip || 'clip')
    .replace(/\{ext\}/gi, cleanExt);

  // Strip any accidental directory traversal from user pattern.
  expanded = path.basename(expanded);
  if (!expanded || expanded === '.' || expanded === '..') {
    expanded = `${cleanName}_${cleanCodec}.${cleanExt}`;
  }

  const lower = expanded.toLowerCase();
  if (!lower.endsWith(`.${cleanExt}`)) {
    expanded = `${expanded}.${cleanExt}`;
  }
  return expanded;
}

/**
 * Resolves the target output path for a job, honoring destination mode, subfolder preservation,
 * filename pattern, and overwrite policy ('keep_both' | 'overwrite' | 'ask').
 *
 * @param {{
 *   sourcePath: string,
 *   sourceRootDir?: string | null,
 *   destinationMode: 'side_by_side' | 'fixed_folder',
 *   outputDir?: string | null,
 *   preserveSubfolders?: boolean,
 *   filenamePattern?: string,
 *   overwritePolicy?: 'keep_both' | 'overwrite' | 'ask',
 *   codecLabel?: string,
 *   profileName?: string,
 *   clipLabel?: string,
 *   useClipLabelAsFilename?: boolean,
 *   extension: string,
 *   reservedPaths?: Set<string>,
 *   pathExists?: (p: string) => boolean,
 * }} params
 * @returns {{ outputPath: string, hasConflict: boolean, conflictResolvedByRename: boolean }}
 */
function resolveOutputPath(params) {
  const {
    sourcePath,
    sourceRootDir = null,
    destinationMode = 'side_by_side',
    outputDir = null,
    preserveSubfolders = false,
    filenamePattern = DEFAULT_FILENAME_PATTERN,
    overwritePolicy = 'keep_both',
    codecLabel = 'encoded',
    profileName = 'profile',
    clipLabel = '',
    useClipLabelAsFilename = false,
    extension,
    reservedPaths = null,
    pathExists = (p) => fs.existsSync(p),
  } = params;

  const sourceDir = path.dirname(sourcePath);
  const sourceStem = path.parse(sourcePath).name;

  let targetDir = sourceDir;
  if (destinationMode === 'fixed_folder' && outputDir && outputDir.trim()) {
    targetDir = outputDir.trim();
    if (preserveSubfolders && sourceRootDir) {
      const relDir = path.relative(sourceRootDir, sourceDir);
      if (relDir && !relDir.startsWith('..') && !path.isAbsolute(relDir)) {
        targetDir = path.join(targetDir, relDir);
      }
    }
  }

  const cleanCustomClip = useClipLabelAsFilename ? sanitizeFilenameToken(clipLabel) : '';
  const cleanExt = sanitizeFilenameToken(extension || 'mp4').replace(/^\.+/, '').toLowerCase() || 'mp4';
  const fileName = cleanCustomClip
    ? (cleanCustomClip.toLowerCase().endsWith(`.${cleanExt}`) ? cleanCustomClip : `${cleanCustomClip}.${cleanExt}`)
    : expandFilenamePattern(filenamePattern, {
        name: sourceStem,
        codec: codecLabel,
        profile: profileName,
        clip: clipLabel,
        ext: extension,
      });

  const baseCandidate = path.join(targetDir, fileName);
  /** @param {string} candidate */
  const isTaken = (candidate) => {
    // Never overwrite the source file in place during encoding.
    if (path.resolve(candidate) === path.resolve(sourcePath)) return true;
    if (reservedPaths && reservedPaths.has(path.resolve(candidate))) return true;
    return pathExists(candidate);
  };

  if (!isTaken(baseCandidate)) {
    return { outputPath: baseCandidate, hasConflict: false, conflictResolvedByRename: false };
  }

  // Even under 'overwrite', never overwrite the input file itself while reading it.
  if (overwritePolicy === 'overwrite' && path.resolve(baseCandidate) !== path.resolve(sourcePath)) {
    return { outputPath: baseCandidate, hasConflict: true, conflictResolvedByRename: false };
  }

  if (overwritePolicy === 'ask' && path.resolve(baseCandidate) !== path.resolve(sourcePath)) {
    return { outputPath: baseCandidate, hasConflict: true, conflictResolvedByRename: false };
  }

  // Auto-increment: clip_hevc (1).mp4, clip_hevc (2).mp4, ...
  const parsed = path.parse(baseCandidate);
  for (let index = 1; index < 10_000; index += 1) {
    const candidate = path.join(parsed.dir, `${parsed.name} (${index})${parsed.ext}`);
    if (!isTaken(candidate)) {
      return { outputPath: candidate, hasConflict: true, conflictResolvedByRename: true };
    }
  }

  const fallback = path.join(parsed.dir, `${parsed.name} (${Date.now()})${parsed.ext}`);
  return { outputPath: fallback, hasConflict: true, conflictResolvedByRename: true };
}

/**
 * Generates an atomic temp path in the same directory, keeping the final extension
 * so FFmpeg and HandBrakeCLI infer the container format properly.
 * @param {string} finalOutputPath
 * @param {string} [jobId]
 * @returns {string}
 */
function getTempOutputPath(finalOutputPath, jobId = '') {
  const parsed = path.parse(finalOutputPath);
  const suffix = jobId ? `.${String(jobId).slice(0, 8)}` : '';
  return path.join(parsed.dir, `${parsed.name}.videocull-tmp${suffix}${parsed.ext}`);
}

/**
 * Evaluates input vs output file sizes against the configurable minimum savings percentage threshold.
 * - minSavingsPercent = 0 (default): flags only outputs >= original size (savings <= 0% when output >= input).
 * - minSavingsPercent > 0 (e.g. 10): flags any output that saves less than 10% (or is larger).
 *
 * @param {number} inputBytes
 * @param {number} outputBytes
 * @param {number} [minSavingsPercent=0]
 * @returns {{
 *   inputBytes: number,
 *   outputBytes: number,
 *   deltaBytes: number,
 *   savingsPercent: number,
 *   isLarger: boolean,
 *   isBelowThreshold: boolean,
 *   flagged: boolean,
 *   flagReason: 'larger_than_original' | 'below_savings_threshold' | null,
 * }}
 */
function evaluateSizeDelta(inputBytes, outputBytes, minSavingsPercent = 0) {
  const safeInput = Math.max(0, Number(inputBytes) || 0);
  const safeOutput = Math.max(0, Number(outputBytes) || 0);
  const threshold = Math.max(0, Math.min(99, Number(minSavingsPercent) || 0));
  const deltaBytes = safeOutput - safeInput;

  if (safeInput <= 0) {
    return {
      inputBytes: safeInput,
      outputBytes: safeOutput,
      deltaBytes,
      savingsPercent: 0,
      isLarger: false,
      isBelowThreshold: false,
      flagged: false,
      flagReason: null,
    };
  }

  const savingsPercent = ((safeInput - safeOutput) / safeInput) * 100;
  const isLarger = safeOutput >= safeInput;
  const isBelowThreshold = !isLarger && threshold > 0 && savingsPercent < threshold;
  const flagged = isLarger || isBelowThreshold;

  /** @type {'larger_than_original' | 'below_savings_threshold' | null} */
  let flagReason = null;
  if (isLarger) flagReason = 'larger_than_original';
  else if (isBelowThreshold) flagReason = 'below_savings_threshold';

  return {
    inputBytes: safeInput,
    outputBytes: safeOutput,
    deltaBytes,
    savingsPercent: Math.round(savingsPercent * 10) / 10,
    isLarger,
    isBelowThreshold,
    flagged,
    flagReason,
  };
}

module.exports = {
  DEFAULT_FILENAME_PATTERN,
  sanitizeFilenameToken,
  expandFilenamePattern,
  resolveOutputPath,
  getTempOutputPath,
  evaluateSizeDelta,
};
