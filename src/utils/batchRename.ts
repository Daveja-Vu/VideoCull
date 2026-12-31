import type { Video } from '../types';
import { isPhotoPath } from '../utils';

export type BatchRenameMode = 'pattern' | 'replace' | 'affix';
export type BatchRenameSortOrder = 'view' | 'name-asc' | 'date-asc' | 'date-desc';
export type BatchRenameCase = 'keep' | 'lower' | 'upper' | 'title';
export type BatchRenameSpaceMode = 'keep' | '_' | '-';

export interface BatchRenameOptions {
  mode: BatchRenameMode;
  // Pattern mode
  template: string;
  startNumber: number;
  step: number;
  padDigits: number;
  sortOrder: BatchRenameSortOrder;
  // Find & Replace mode
  findText: string;
  replaceText: string;
  caseSensitive: boolean;
  useRegex: boolean;
  // Prefix / Suffix / Case mode
  prefix: string;
  suffix: string;
  caseTransform: BatchRenameCase;
  spaceMode: BatchRenameSpaceMode;
  // Shared
  autoDeduplicate: boolean;
  shootName?: string;
}

export interface BatchRenamePreviewRow {
  videoId: string;
  oldPath: string;
  oldFilename: string;
  newFilename: string;
  newStem: string;
  ext: string;
  unchanged: boolean;
  conflict: string | null;
}

export interface BatchRenamePreviewResult {
  rows: BatchRenamePreviewRow[];
  changedCount: number;
  conflictCount: number;
  regexError: string | null;
}

const INVALID_CHARS_RE = /[<>:"/\\|?*\x00-\x1F]/g;

export function splitFilenameParts(filename: string): { stem: string; ext: string } {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return { stem: filename, ext: '' };
  return { stem: filename.slice(0, dot), ext: filename.slice(dot) };
}

function getParentDir(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx >= 0 ? filePath.slice(0, idx) : '';
}

function getParentFolderName(filePath: string): string {
  const dir = getParentDir(filePath);
  const parts = dir.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

function formatDateTokens(ms: number | undefined): { date: string; datetime: string } {
  const d = new Date(ms && Number.isFinite(ms) ? ms : Date.now());
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return {
    date: `${y}-${mo}-${da}`,
    datetime: `${y}-${mo}-${da}_${hh}-${mm}-${ss}`,
  };
}

function formatResolutionToken(video: Video): string {
  const w = video.width ?? 0;
  const h = video.height ?? 0;
  if (isPhotoPath(video.path)) {
    if (w > 0 && h > 0) {
      const mp = (w * h) / 1_000_000;
      return mp >= 1 ? `${Math.round(mp)}MP` : `${w}x${h}`;
    }
    return '';
  }
  if (h >= 2160) return '4K';
  if (h >= 1440) return '1440p';
  if (h >= 1080) return '1080p';
  if (h >= 720) return '720p';
  if (h > 0) return `${h}p`;
  return '';
}

function applyCaseTransform(text: string, mode: BatchRenameCase): string {
  if (mode === 'lower') return text.toLowerCase();
  if (mode === 'upper') return text.toUpperCase();
  if (mode === 'title') {
    return text.replace(/\b\w/g, (ch) => ch.toUpperCase());
  }
  return text;
}

function sanitizeStem(raw: string): string {
  return raw.replace(INVALID_CHARS_RE, '_').trim();
}

function videoTimestampMs(video: Video): number {
  return video.metadataDate || video.date || 0;
}

export function sortVideosForBatchRename(videos: Video[], order: BatchRenameSortOrder): Video[] {
  if (order === 'view') return videos.slice();
  const copy = videos.slice();
  if (order === 'name-asc') {
    copy.sort((a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true, sensitivity: 'base' }));
  } else if (order === 'date-asc') {
    copy.sort((a, b) => videoTimestampMs(a) - videoTimestampMs(b));
  } else if (order === 'date-desc') {
    copy.sort((a, b) => videoTimestampMs(b) - videoTimestampMs(a));
  }
  return copy;
}

export function buildBatchRenamePreview(
  selectedVideos: Video[],
  allLoadedVideos: Video[],
  options: BatchRenameOptions,
): BatchRenamePreviewResult {
  const ordered = sortVideosForBatchRename(selectedVideos, options.sortOrder);

  let compiledRegex: RegExp | null = null;
  let regexError: string | null = null;
  if (options.mode === 'replace' && options.findText) {
    if (options.useRegex) {
      try {
        compiledRegex = new RegExp(options.findText, options.caseSensitive ? 'g' : 'gi');
      } catch (err) {
        regexError = err instanceof Error ? err.message : 'Invalid regular expression';
      }
    }
  }

  // Track all existing files in the library that are NOT part of this batch, keyed by normalized dir + lowercase filename
  const selectedIds = new Set(ordered.map((v) => v.id));
  const externalExisting = new Set<string>();
  for (const v of allLoadedVideos) {
    if (selectedIds.has(v.id)) continue;
    const key = `${getParentDir(v.path).toLowerCase()}::${v.filename.toLowerCase()}`;
    externalExisting.add(key);
  }

  const startNum = Number.isFinite(options.startNumber) ? Math.max(0, Math.floor(options.startNumber)) : 1;
  const stepNum = Number.isFinite(options.step) ? Math.max(1, Math.floor(options.step)) : 1;
  const padDigits = Math.max(1, Math.min(6, Math.floor(options.padDigits || 3)));

  // First pass: generate candidate stems
  const candidates = ordered.map((video, idx) => {
    const { stem, ext } = splitFilenameParts(video.filename);
    const seqVal = startNum + idx * stepNum;
    const seqPadded = String(seqVal).padStart(padDigits, '0');
    let nextStem = stem;

    if (options.mode === 'pattern') {
      const tpl = options.template || '{name}';
      const { date, datetime } = formatDateTokens(videoTimestampMs(video));
      const folder = getParentFolderName(video.path);
      const res = formatResolutionToken(video);
      const shoot = (options.shootName || '').trim();
      nextStem = tpl
        .replace(/\{name\}/gi, stem)
        .replace(/\{0+1?\}/g, (match) => String(seqVal).padStart(match.length - 2, '0'))
        .replace(/\{n\}/gi, seqPadded)
        .replace(/\{date\}/gi, date)
        .replace(/\{datetime\}/gi, datetime)
        .replace(/\{folder\}/gi, folder)
        .replace(/\{res\}/gi, res)
        .replace(/\{shoot\}/gi, shoot);
      nextStem = sanitizeStem(nextStem);
    } else if (options.mode === 'replace') {
      if (options.findText && !regexError) {
        if (compiledRegex) {
          nextStem = stem.replace(compiledRegex, options.replaceText);
        } else if (options.caseSensitive) {
          nextStem = stem.split(options.findText).join(options.replaceText);
        } else {
          const escaped = options.findText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          nextStem = stem.replace(new RegExp(escaped, 'gi'), () => options.replaceText);
        }
      }
      nextStem = sanitizeStem(nextStem);
    } else {
      let transformed = applyCaseTransform(stem, options.caseTransform);
      if (options.spaceMode !== 'keep') {
        transformed = transformed.replace(/\s+/g, options.spaceMode);
      }
      nextStem = sanitizeStem(`${options.prefix}${transformed}${options.suffix}`);
    }

    return { video, stem, ext, nextStem };
  });

  // Second pass: optional auto-deduplicate & conflict checking per directory
  const seenTargets = new Set<string>();
  const rows: BatchRenamePreviewRow[] = [];

  for (const item of candidates) {
    const dirKey = getParentDir(item.video.path).toLowerCase();
    let finalStem = item.nextStem;
    let finalFilename = `${finalStem}${item.ext}`;
    let targetKey = `${dirKey}::${finalFilename.toLowerCase()}`;

    if (finalStem && options.autoDeduplicate && (seenTargets.has(targetKey) || externalExisting.has(targetKey))) {
      let suffixNum = 2;
      while (suffixNum < 10000) {
        const candidateStem = `${finalStem}_${suffixNum}`;
        const candidateFilename = `${candidateStem}${item.ext}`;
        const candidateKey = `${dirKey}::${candidateFilename.toLowerCase()}`;
        if (!seenTargets.has(candidateKey) && !externalExisting.has(candidateKey)) {
          finalStem = candidateStem;
          finalFilename = candidateFilename;
          targetKey = candidateKey;
          break;
        }
        suffixNum += 1;
      }
    }

    let conflict: string | null = null;
    if (!finalStem || finalStem === '.' || finalStem === '..') {
      conflict = 'Filename cannot be empty.';
    } else if (seenTargets.has(targetKey)) {
      conflict = 'Duplicate name in batch.';
    } else if (externalExisting.has(targetKey)) {
      conflict = 'Already exists in folder.';
    }

    seenTargets.add(targetKey);
    const unchanged = finalFilename === item.video.filename;
    rows.push({
      videoId: item.video.id,
      oldPath: item.video.path,
      oldFilename: item.video.filename,
      newFilename: finalFilename,
      newStem: finalStem,
      ext: item.ext,
      unchanged,
      conflict,
    });
  }

  return {
    rows,
    changedCount: rows.filter((r) => !r.unchanged && !r.conflict).length,
    conflictCount: rows.filter((r) => Boolean(r.conflict)).length,
    regexError,
  };
}
