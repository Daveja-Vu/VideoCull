// @ts-check
// HandBrakeCLI ProcessingTool adapter.
// Supports:
//   1. Existing HandBrake GUI presets (--preset-import-gui --preset "<Name>")
//   2. Exported HandBrake JSON preset files (--preset-import-file <path> --preset "<Name>")
//   3. Structured VOBSmith-style profiles (HEVC/AVC/AV1, Hardware VideoToolbox/NVENC/QSV/VCE or Software CPU, 8/10-bit, audio, chapters)
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { findHandBrakeGuiPresetsFile } = require('../binary-locator');

const execFileAsync = promisify(execFile);

/** @type {Record<string, string>} */
const SVT_AV1_PRESET_MAP = {
  veryfast: '8',
  faster: '7',
  fast: '6',
  medium: '5',
  slow: '4',
  slower: '3',
};

/**
 * Recursively extracts preset metadata from a HandBrake JSON preset file
 * (both UserPresets.json and exported preset JSON files).
 * @param {unknown} rawJson
 * @param {string} [parentCategory]
 * @param {boolean} [isUserPreset]
 * @returns {Array<{ name: string, category: string, description: string, fileFormat: string | null, videoCodec?: 'hevc' | 'avc' | 'av1' | null, isUserPreset: boolean }>}
 */
function extractPresetsFromHandBrakeJson(rawJson, parentCategory = '', isUserPreset = true) {
  /** @type {Array<{ name: string, category: string, description: string, fileFormat: string | null, videoCodec?: 'hevc' | 'avc' | 'av1' | null, isUserPreset: boolean }>} */
  const results = [];
  if (!rawJson || typeof rawJson !== 'object') return results;

  const list = Array.isArray(rawJson)
    ? rawJson
    : Array.isArray(/** @type {any} */ (rawJson).PresetList)
      ? /** @type {any} */ (rawJson).PresetList
      : [rawJson];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.PresetName === 'string' ? item.PresetName.trim() : '';
    const isFolder = Boolean(item.Folder) || (Array.isArray(item.ChildrenArray) && item.ChildrenArray.length > 0);
    if (isFolder) {
      const nextCategory = name || parentCategory;
      if (Array.isArray(item.ChildrenArray)) {
        results.push(...extractPresetsFromHandBrakeJson(item.ChildrenArray, nextCategory, isUserPreset));
      }
      continue;
    }
    if (!name) continue;
    const rawFormat = typeof item.FileFormat === 'string' ? item.FileFormat.trim().toLowerCase() : null;
    let fileFormat = null;
    if (rawFormat) {
      if (rawFormat.includes('mkv')) fileFormat = 'mkv';
      else if (rawFormat.includes('mp4')) fileFormat = 'mp4';
      else if (rawFormat.includes('webm')) fileFormat = 'webm';
    }
    const rawEnc = typeof item.VideoEncoder === 'string' ? item.VideoEncoder.trim().toLowerCase() : '';
    /** @type {'hevc' | 'avc' | 'av1' | null} */
    let videoCodec = null;
    if (rawEnc.includes('265') || rawEnc.includes('hevc')) videoCodec = 'hevc';
    else if (rawEnc.includes('264') || rawEnc.includes('avc')) videoCodec = 'avc';
    else if (rawEnc.includes('av1')) videoCodec = 'av1';
    results.push({
      name,
      category: parentCategory || 'Custom Presets',
      description: typeof item.PresetDescription === 'string' ? item.PresetDescription.trim() : '',
      fileFormat,
      videoCodec,
      isUserPreset,
    });
  }
  return results;
}

/**
 * Reads and parses a HandBrake preset JSON file from disk.
 * @param {string} jsonFilePath
 * @returns {{ ok: boolean, presets: Array<{ name: string, category: string, description: string, fileFormat: string | null, isUserPreset: boolean }>, error?: string }}
 */
function parseHandBrakePresetFile(jsonFilePath) {
  try {
    const raw = fs.readFileSync(jsonFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    const presets = extractPresetsFromHandBrakeJson(parsed, '', true);
    return { ok: true, presets };
  } catch (error) {
    return {
      ok: false,
      presets: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Parses `HandBrakeCLI --preset-list` output into structured preset entries.
 * @param {string} output
 * @returns {Array<{ name: string, category: string, description: string, fileFormat: string | null, isUserPreset: boolean }>}
 */
function parseHandBrakePresetListOutput(output) {
  /** @type {Array<{ name: string, category: string, description: string, fileFormat: string | null, isUserPreset: boolean }>} */
  const presets = [];
  let currentCategory = '';
  /** @type {{ name: string, category: string, description: string, fileFormat: string | null, isUserPreset: boolean } | null} */
  let currentPreset = null;

  for (const rawLine of String(output || '').split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    // Skip HandBrake log lines like "[12:16:13] ..."
    if (/^\[\d{2}:\d{2}:\d{2}\]/.test(rawLine)) continue;
    if (/^HandBrake has exited/i.test(rawLine.trim())) continue;

    // Category header: no leading whitespace, ends with "/"
    if (!/^\s/.test(rawLine) && rawLine.trim().endsWith('/')) {
      currentCategory = rawLine.trim().slice(0, -1);
      currentPreset = null;
      continue;
    }

    // Preset name: 4 spaces indent (not 8)
    const presetMatch = /^ {4}(\S.*)$/.exec(rawLine);
    if (presetMatch) {
      currentPreset = {
        name: presetMatch[1].trim(),
        category: currentCategory || 'General',
        description: '',
        fileFormat: null,
        isUserPreset: false,
      };
      presets.push(currentPreset);
      continue;
    }

    // Description line: 8+ spaces indent
    const descMatch = /^ {8,}(\S.*)$/.exec(rawLine);
    if (descMatch && currentPreset) {
      currentPreset.description = currentPreset.description
        ? `${currentPreset.description} ${descMatch[1].trim()}`
        : descMatch[1].trim();
      if (!currentPreset.fileFormat) {
        if (/\bMKV\b/i.test(currentPreset.description)) currentPreset.fileFormat = 'mkv';
        else if (/\bMP4\b/i.test(currentPreset.description)) currentPreset.fileFormat = 'mp4';
        else if (/\bWebM\b/i.test(currentPreset.description)) currentPreset.fileFormat = 'webm';
      }
    }
  }

  return presets;
}

/**
 * Parses `HandBrakeCLI --help` for supported video encoder identifiers.
 * @param {string} helpOutput
 * @returns {string[]}
 */
function parseHandBrakeVideoEncoders(helpOutput) {
  const known = [
    'vt_h265_10bit', 'vt_h265', 'vt_h264',
    'nvenc_h265_10bit', 'nvenc_h265', 'nvenc_h264', 'nvenc_av1_10bit', 'nvenc_av1',
    'qsv_h265_10bit', 'qsv_h265', 'qsv_h264', 'qsv_av1_10bit', 'qsv_av1',
    'vce_h265_10bit', 'vce_h265', 'vce_h264', 'vce_av1_10bit', 'vce_av1',
    'x265_10bit', 'x265', 'x264_10bit', 'x264',
    'svt_av1_10bit', 'svt_av1',
  ];
  const found = [];
  for (const enc of known) {
    const regex = new RegExp(`(^|[\\s,])${enc}([\\s,]|$)`, 'm');
    if (regex.test(helpOutput)) found.push(enc);
  }
  return found;
}

/**
 * Resolves the best HandBrakeCLI encoder string for a structured profile + probed capabilities.
 * @param {any} profile
 * @param {string[]} availableEncoders
 * @param {string} [platform]
 * @returns {{ encoder: string, isHardware: boolean, is10Bit: boolean }}
 */
function resolveHandBrakeEncoder(profile, availableEncoders = [], platform = process.platform) {
  const codec = profile.videoCodec || 'hevc';
  const wantHardware = profile.encoderBackend !== 'software';
  const want10Bit = profile.use10Bit !== false;
  const available = new Set(availableEncoders);

  /** @param {string[]} candidates */
  const pick = (candidates) => {
    if (available.size === 0) return candidates[0];
    return candidates.find((c) => available.has(c)) || null;
  };

  if (wantHardware) {
    /** @type {string[]} */
    let hwCandidates = [];
    if (codec === 'hevc') {
      if (platform === 'darwin') {
        hwCandidates = want10Bit ? ['vt_h265_10bit', 'vt_h265'] : ['vt_h265', 'vt_h265_10bit'];
      } else {
        hwCandidates = want10Bit
          ? ['nvenc_h265_10bit', 'nvenc_h265', 'qsv_h265_10bit', 'qsv_h265', 'vce_h265_10bit', 'vce_h265']
          : ['nvenc_h265', 'qsv_h265', 'vce_h265'];
      }
    } else if (codec === 'avc') {
      hwCandidates = platform === 'darwin'
        ? ['vt_h264']
        : ['nvenc_h264', 'qsv_h264', 'vce_h264'];
    } else if (codec === 'av1') {
      hwCandidates = platform === 'darwin'
        ? [] // Apple VideoToolbox does not support HW AV1 encoding
        : (want10Bit
          ? ['nvenc_av1_10bit', 'nvenc_av1', 'qsv_av1_10bit', 'qsv_av1', 'vce_av1_10bit', 'vce_av1']
          : ['nvenc_av1', 'qsv_av1', 'vce_av1']);
    }

    const hwMatch = hwCandidates.length > 0 ? pick(hwCandidates) : null;
    if (hwMatch) {
      return {
        encoder: hwMatch,
        isHardware: true,
        is10Bit: hwMatch.includes('10bit'),
      };
    }
  }

  // Software fallback
  /** @type {string[]} */
  let swCandidates = ['x265_10bit', 'x265'];
  if (codec === 'avc') swCandidates = want10Bit ? ['x264_10bit', 'x264'] : ['x264'];
  else if (codec === 'av1') swCandidates = want10Bit ? ['svt_av1_10bit', 'svt_av1'] : ['svt_av1'];
  else swCandidates = want10Bit ? ['x265_10bit', 'x265'] : ['x265'];

  const swMatch = pick(swCandidates) || swCandidates[0];
  return {
    encoder: swMatch,
    isHardware: false,
    is10Bit: swMatch.includes('10bit'),
  };
}

/**
 * Splits a shell-like extra args string into tokens, respecting single/double quotes.
 * @param {string} extraArgs
 * @returns {string[]}
 */
function splitExtraArgs(extraArgs) {
  if (!extraArgs || typeof extraArgs !== 'string') return [];
  const matches = extraArgs.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  return matches.map((token) => token.replace(/^(['"])(.*)\1$/, '$2')).filter(Boolean);
}

/**
 * Parses HandBrakeCLI progress stdout lines.
 * Example: "Encoding: task 1 of 1, 42.35 % (125.40 fps, avg 118.20 fps, ETA 00h01m23s)"
 * @param {string} line
 * @returns {{ progress?: number, fps?: number, avgFps?: number, etaSeconds?: number, statusDetail?: string } | null}
 */
function parseHandBrakeProgressLine(line) {
  if (!line || typeof line !== 'string') return null;
  const pctMatch = /Encoding:\s*task\s+\d+\s+of\s+\d+,\s*([\d.]+)\s*%/i.exec(line);
  if (!pctMatch) return null;

  const pct = Number(pctMatch[1]);
  if (!Number.isFinite(pct)) return null;

  const fpsMatch = /\(([\d.]+)\s*fps,\s*avg\s+([\d.]+)\s*fps/i.exec(line);
  const etaMatch = /ETA\s+(\d+)h(\d+)m(\d+)s/i.exec(line);

  let etaSeconds;
  if (etaMatch) {
    etaSeconds = Number(etaMatch[1]) * 3600 + Number(etaMatch[2]) * 60 + Number(etaMatch[3]);
  }

  return {
    progress: Math.max(0, Math.min(1, pct / 100)),
    fps: fpsMatch ? Number(fpsMatch[1]) : undefined,
    avgFps: fpsMatch ? Number(fpsMatch[2]) : undefined,
    etaSeconds,
    statusDetail: `Encoding ${pct.toFixed(1)}%`,
  };
}

const handbrakeCliTool = {
  id: 'handbrake-cli',
  label: 'HandBrakeCLI',
  supportedMediaTypes: ['video'],

  /**
   * Probes HandBrakeCLI version, available video encoders, built-in presets, and GUI user presets.
   * @param {string} binaryPath
   */
  async probeCapabilities(binaryPath) {
    const [helpRes, presetListRes] = await Promise.allSettled([
      execFileAsync(binaryPath, ['--help'], { windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 }),
      execFileAsync(binaryPath, ['--preset-import-gui', '--preset-list'], {
        windowsHide: true,
        timeout: 12_000,
        maxBuffer: 4 * 1024 * 1024,
      }),
    ]);

    const helpText = helpRes.status === 'fulfilled'
      ? `${helpRes.value.stdout || ''}\n${helpRes.value.stderr || ''}`
      : '';
    const encoders = parseHandBrakeVideoEncoders(helpText);

    const presetListText = presetListRes.status === 'fulfilled'
      ? `${presetListRes.value.stdout || ''}\n${presetListRes.value.stderr || ''}`
      : '';
    const cliPresets = parseHandBrakePresetListOutput(presetListText);

    // Directly parse UserPresets.json so GUI user presets are surfaced cleanly & tagged isUserPreset: true
    const guiPresetsFile = findHandBrakeGuiPresetsFile();
    /** @type {Array<{ name: string, category: string, description: string, fileFormat: string | null, isUserPreset: boolean }>} */
    let userPresets = [];
    if (guiPresetsFile) {
      const parsed = parseHandBrakePresetFile(guiPresetsFile);
      if (parsed.ok) userPresets = parsed.presets;
    }

    const userNames = new Set(userPresets.map((p) => p.name));
    const mergedPresets = [
      ...userPresets,
      ...cliPresets.filter((p) => !userNames.has(p.name)),
    ];

    return {
      toolId: 'handbrake-cli',
      encoders,
      guiPresetsFile,
      userPresets,
      presets: mergedPresets,
    };
  },

  /**
   * Builds the HandBrakeCLI argument list for a job + profile.
   * @param {{
   *   sourcePath: string,
   *   clipStartSecs?: number | null,
   *   clipEndSecs?: number | null,
   *   sampleStartSec?: number | null,
   *   sampleDurationSec?: number | null,
   * }} job
   * @param {any} profile
   * @param {string} tempOutputPath
   * @param {{ encoders?: string[], guiPresetsFile?: string | null, platform?: string }} [capabilities]
   * @returns {{ args: string[], codecLabel: string }}
   */
  buildCommand(job, profile, tempOutputPath, capabilities = {}) {
    const platform = capabilities.platform || process.platform;
    const mode = profile.handbrakeMode || 'structured';
    /** @type {string[]} */
    const args = [];
    let codecLabel = profile.videoCodec || 'hb';

    if (mode === 'gui_preset' || mode === 'json_preset') {
      if (mode === 'json_preset' && profile.handbrakePresetFile) {
        args.push('--preset-import-file', profile.handbrakePresetFile);
      } else {
        args.push('--preset-import-gui');
        // If we know the exact UserPresets.json path, also pass --preset-import-file when GUI lookup might differ
        if (profile.handbrakePresetFile) {
          args.push('--preset-import-file', profile.handbrakePresetFile);
        }
      }
      if (profile.handbrakePresetName) {
        args.push('--preset', profile.handbrakePresetName);
      }
      args.push('-i', job.sourcePath, '-o', tempOutputPath);
      if (profile.container === 'mkv') args.push('-f', 'av_mkv');
      else if (profile.container === 'mp4') args.push('-f', 'av_mp4');
      codecLabel = profile.videoCodec || 'hevc';
    } else {
      // Structured VOBSmith-style profile
      const resolved = resolveHandBrakeEncoder(profile, capabilities.encoders || [], platform);
      const container = profile.container === 'mp4' ? 'mp4' : 'mkv';
      args.push('-i', job.sourcePath, '-o', tempOutputPath);
      args.push('-f', container === 'mp4' ? 'av_mp4' : 'av_mkv');
      if (container === 'mp4') {
        args.push('--optimize');
      }

      args.push('-e', resolved.encoder);
      const quality = resolved.isHardware
        ? (Number.isFinite(Number(profile.hardwareQuality)) ? Number(profile.hardwareQuality) : 62)
        : (Number.isFinite(Number(profile.softwareQualityRF)) ? Number(profile.softwareQualityRF) : 20);
      args.push('-q', String(quality));

      if (!resolved.isHardware && profile.softwarePreset) {
        const presetVal = (profile.videoCodec === 'av1')
          ? (SVT_AV1_PRESET_MAP[profile.softwarePreset] || '5')
          : profile.softwarePreset;
        args.push('--encoder-preset', presetVal);
      }

      // Audio
      if (profile.includeAllAudioTracks) {
        args.push('--all-audio');
      }
      if (profile.audioCodec === 'copy' || profile.audioCodec === 'passthrough') {
        args.push('-E', 'copy');
      } else {
        const aacEncoder = platform === 'darwin' ? 'ca_aac' : 'av_aac';
        args.push('-E', aacEncoder);
        const bitrate = Number.isFinite(Number(profile.audioBitrateKbps)) ? Number(profile.audioBitrateKbps) : 192;
        args.push('-B', String(bitrate));
      }

      // Chapters & Subtitles
      if (profile.preserveChapters !== false) {
        args.push('-m');
      }
      if (profile.passthroughSubtitles) {
        args.push('--all-subtitles');
      }

      // Crop (default none for general videos unless auto-crop enabled)
      if (profile.cropMode !== 'auto') {
        args.push('--crop', '0:0:0:0');
      }

      codecLabel = profile.videoCodec || 'hevc';
    }

    // Optional single-clip trim range OR 10-second sample slice
    if (
      Number.isFinite(Number(job.clipEndSecs))
      && Number(job.clipEndSecs) > (Number(job.clipStartSecs) || 0)
    ) {
      const startSec = Math.max(0, Number(job.clipStartSecs) || 0);
      const durSec = Math.max(0.1, Number(job.clipEndSecs) - startSec);
      const fmt = (/** @type {number} */ v) => String(Math.round(v * 1000) / 1000);
      args.push('--start-at', `seconds:${fmt(startSec)}`, '--stop-at', `seconds:${fmt(durSec)}`);
    } else if (Number.isFinite(Number(job.sampleDurationSec)) && Number(job.sampleDurationSec) > 0) {
      const startSec = Math.max(0, Math.floor(Number(job.sampleStartSec) || 0));
      const durSec = Math.max(1, Math.floor(Number(job.sampleDurationSec)));
      args.push('--start-at', `seconds:${startSec}`, '--stop-at', `seconds:${durSec}`);
    }

    if (profile.extraArgs) {
      args.push(...splitExtraArgs(profile.extraArgs));
    }

    return { args, codecLabel };
  },

  /** @param {string} line */
  parseProgress(line) {
    return parseHandBrakeProgressLine(line);
  },
};

module.exports = {
  handbrakeCliTool,
  extractPresetsFromHandBrakeJson,
  parseHandBrakePresetFile,
  parseHandBrakePresetListOutput,
  parseHandBrakeVideoEncoders,
  resolveHandBrakeEncoder,
  parseHandBrakeProgressLine,
  splitExtraArgs,
};
