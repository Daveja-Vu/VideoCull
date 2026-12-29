// @ts-check
// FFmpeg Video ProcessingTool adapter.
// Supports hardware encoding (VideoToolbox, NVENC, QSV, AMF), software encoding (x265, x264, SVT-AV1),
// lossless remuxing (-c copy), cross-machine fallback, and structured -progress pipe:1 parsing.
const { execFile } = require('child_process');
const { promisify } = require('util');
const { splitExtraArgs } = require('./handbrake-cli');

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

const KNOWN_FFMPEG_ENCODERS = [
  'hevc_videotoolbox', 'h264_videotoolbox', 'prores_videotoolbox',
  'hevc_nvenc', 'h264_nvenc', 'av1_nvenc',
  'hevc_qsv', 'h264_qsv', 'av1_qsv',
  'hevc_amf', 'h264_amf', 'av1_amf',
  'libx265', 'libx264', 'libsvtav1', 'libaom-av1',
  'aac_at', 'aac', 'libopus',
];

/**
 * Parses `ffmpeg -hide_banner -encoders` output and returns known available encoder names.
 * @param {string} output
 * @returns {string[]}
 */
function parseFfmpegEncoders(output) {
  /** @type {Set<string>} */
  const present = new Set();
  for (const line of String(output || '').split(/\r?\n/)) {
    // Format: " V..... libx264              libx264 H.264 / AVC ..."
    const match = /^\s*[VAS][.A-Z]{5}\s+(\S+)\s+/i.exec(line);
    if (match) present.add(match[1]);
  }
  return KNOWN_FFMPEG_ENCODERS.filter((enc) => present.has(enc));
}

/**
 * Resolves the FFmpeg video encoder for a profile based on codec, hardware/software preference,
 * platform, and probed capabilities.
 * @param {any} profile
 * @param {string[]} availableEncoders
 * @param {string} [platform]
 * @returns {{ encoder: string, isHardware: boolean, family: 'videotoolbox' | 'nvenc' | 'qsv' | 'amf' | 'software' }}
 */
function resolveFfmpegVideoEncoder(profile, availableEncoders = [], platform = process.platform) {
  const codec = profile.videoCodec || 'hevc';
  const wantHardware = profile.encoderBackend !== 'software';
  const available = new Set(availableEncoders);

  /** @param {string} enc */
  const familyOf = (enc) => {
    if (enc.endsWith('_videotoolbox')) return 'videotoolbox';
    if (enc.endsWith('_nvenc')) return 'nvenc';
    if (enc.endsWith('_qsv')) return 'qsv';
    if (enc.endsWith('_amf')) return 'amf';
    return 'software';
  };

  /** @param {string[]} list */
  const pick = (list) => {
    if (available.size === 0) return list[0];
    return list.find((c) => available.has(c)) || null;
  };

  if (profile.explicitEncoder && (available.size === 0 || available.has(profile.explicitEncoder))) {
    const fam = familyOf(profile.explicitEncoder);
    return { encoder: profile.explicitEncoder, isHardware: fam !== 'software', family: fam };
  }

  if (wantHardware) {
    /** @type {string[]} */
    let hwList = [];
    if (codec === 'hevc') {
      hwList = platform === 'darwin'
        ? ['hevc_videotoolbox']
        : ['hevc_nvenc', 'hevc_qsv', 'hevc_amf'];
    } else if (codec === 'avc') {
      hwList = platform === 'darwin'
        ? ['h264_videotoolbox']
        : ['h264_nvenc', 'h264_qsv', 'h264_amf'];
    } else if (codec === 'av1') {
      hwList = platform === 'darwin'
        ? []
        : ['av1_nvenc', 'av1_qsv', 'av1_amf'];
    }
    const hwMatch = hwList.length > 0 ? pick(hwList) : null;
    if (hwMatch) {
      return { encoder: hwMatch, isHardware: true, family: familyOf(hwMatch) };
    }
  }

  /** @type {string[]} */
  let swList = ['libx265', 'libx264'];
  if (codec === 'avc') swList = ['libx264'];
  else if (codec === 'av1') swList = ['libsvtav1', 'libaom-av1'];
  else swList = ['libx265'];

  const swMatch = pick(swList) || swList[0];
  return { encoder: swMatch, isHardware: false, family: 'software' };
}

/**
 * Parses a line from FFmpeg `-progress pipe:1` output.
 * Accumulates fields on a per-job state object and emits an update on `progress=continue|end`.
 * @param {string} line
 * @param {{ durationSecs?: number | null, clipStartSecs?: number | null, clipEndSecs?: number | null, _ffmpegProgress?: Record<string, string> }} job
 * @returns {{ progress?: number, fps?: number, speed?: number, etaSeconds?: number, statusDetail?: string } | null}
 */
function parseFfmpegProgressLine(line, job) {
  if (!line || typeof line !== 'string') return null;
  const eq = line.indexOf('=');
  if (eq <= 0) return null;

  const key = line.slice(0, eq).trim();
  const value = line.slice(eq + 1).trim();
  if (!job._ffmpegProgress) job._ffmpegProgress = {};
  job._ffmpegProgress[key] = value;

  if (key !== 'progress') return null;

  const state = job._ffmpegProgress;
  const hasClip = Number.isFinite(Number(job.clipEndSecs)) && Number(job.clipEndSecs) > (Number(job.clipStartSecs) || 0);
  const durationSecs = hasClip
    ? Math.max(0.1, Number(job.clipEndSecs) - (Number(job.clipStartSecs) || 0))
    : (Number(job.durationSecs) || 0);
  const outTimeUs = Number(state.out_time_us ?? state.out_time_ms);
  const outTimeSec = Number.isFinite(outTimeUs) && outTimeUs >= 0 ? outTimeUs / 1_000_000 : 0;

  let progress = 0;
  if (value === 'end') {
    progress = 1;
  } else if (durationSecs > 0) {
    progress = Math.max(0, Math.min(0.999, outTimeSec / durationSecs));
  }

  const fps = Number(state.fps);
  const speedMatch = /([\d.]+)x/i.exec(state.speed || '');
  const speed = speedMatch ? Number(speedMatch[1]) : undefined;

  let etaSeconds;
  if (durationSecs > 0 && speed && speed > 0) {
    const remainingSec = Math.max(0, durationSecs - outTimeSec);
    etaSeconds = Math.round(remainingSec / speed);
  }

  return {
    progress,
    fps: Number.isFinite(fps) && fps > 0 ? fps : undefined,
    speed: speed && Number.isFinite(speed) ? speed : undefined,
    etaSeconds,
    statusDetail: `Encoding ${(progress * 100).toFixed(1)}%`,
  };
}

const ffmpegVideoTool = {
  id: 'ffmpeg-video',
  label: 'FFmpeg Video',
  supportedMediaTypes: ['video'],

  /**
   * Probes available video & audio encoders from an FFmpeg binary.
   * @param {string} binaryPath
   */
  async probeCapabilities(binaryPath) {
    try {
      const { stdout, stderr } = await execFileAsync(binaryPath, ['-hide_banner', '-encoders'], {
        windowsHide: true,
        timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      const encoders = parseFfmpegEncoders(`${stdout || ''}\n${stderr || ''}`);
      return {
        toolId: 'ffmpeg-video',
        encoders,
      };
    } catch {
      return {
        toolId: 'ffmpeg-video',
        encoders: [],
      };
    }
  },

  /**
   * Builds the FFmpeg CLI arguments for a job + profile.
   * @param {{
   *   sourcePath: string,
   *   clipStartSecs?: number | null,
   *   clipEndSecs?: number | null,
   *   sampleStartSec?: number | null,
   *   sampleDurationSec?: number | null,
   * }} job
   * @param {any} profile
   * @param {string} tempOutputPath
   * @param {{ encoders?: string[], platform?: string }} [capabilities]
   * @returns {{ args: string[], codecLabel: string }}
   */
  buildCommand(job, profile, tempOutputPath, capabilities = {}) {
    const platform = capabilities.platform || process.platform;
    const availableEncoders = capabilities.encoders || [];
    const available = new Set(availableEncoders);
    /** @type {string[]} */
    const args = ['-hide_banner', '-y', '-loglevel', 'warning', '-progress', 'pipe:1', '-nostats'];

    const hasClipRange = Number.isFinite(Number(job.clipEndSecs))
      && Number(job.clipEndSecs) > (Number(job.clipStartSecs) || 0);
    const hasSampleRange = !hasClipRange
      && Number.isFinite(Number(job.sampleDurationSec))
      && Number(job.sampleDurationSec) > 0;
    const fmtSec = (/** @type {number} */ v) => String(Math.round(v * 1000) / 1000);

    // Fast input seek for clip trim or 10-second sample preview
    if (hasClipRange) {
      const startSec = Math.max(0, Number(job.clipStartSecs) || 0);
      if (startSec > 0) args.push('-ss', fmtSec(startSec));
    } else if (hasSampleRange) {
      const startSec = Math.max(0, Math.floor(Number(job.sampleStartSec) || 0));
      args.push('-ss', String(startSec));
    }

    args.push('-i', job.sourcePath);

    if (hasClipRange) {
      const startSec = Math.max(0, Number(job.clipStartSecs) || 0);
      const durSec = Math.max(0.1, Number(job.clipEndSecs) - startSec);
      args.push('-t', fmtSec(durSec));
    } else if (hasSampleRange) {
      const durSec = Math.max(1, Math.floor(Number(job.sampleDurationSec)));
      args.push('-t', String(durSec));
    }

    // Lossless remux mode
    if (profile.processingMode === 'remux') {
      args.push('-map', '0', '-c', 'copy', '-map_metadata', '0');
      if (profile.container === 'mp4') args.push('-movflags', '+faststart');
      if (profile.extraArgs) args.push(...splitExtraArgs(profile.extraArgs));
      args.push(tempOutputPath);
      return { args, codecLabel: 'remux' };
    }

    // Stream mapping
    if (profile.includeAllAudioTracks) {
      args.push('-map', '0:v:0', '-map', '0:a?');
    } else {
      args.push('-map', '0:v:0', '-map', '0:a:0?');
    }
    if (profile.passthroughSubtitles) {
      args.push('-map', '0:s?', '-c:s', 'copy');
    }

    // Video encoder
    const resolved = resolveFfmpegVideoEncoder(profile, availableEncoders, platform);
    args.push('-c:v', resolved.encoder);

    const want10Bit = profile.use10Bit !== false && resolved.encoder !== 'h264_videotoolbox';
    if (want10Bit) {
      if (resolved.family === 'videotoolbox' || resolved.family === 'nvenc' || resolved.family === 'qsv') {
        args.push('-pix_fmt', 'p010le');
      } else {
        args.push('-pix_fmt', 'yuv420p10le');
      }
    }

    // Quality & preset per encoder family
    if (resolved.family === 'videotoolbox') {
      const q = Number.isFinite(Number(profile.hardwareQuality)) ? Number(profile.hardwareQuality) : 62;
      args.push('-q:v', String(q));
      if (resolved.encoder === 'hevc_videotoolbox') {
        args.push('-tag:v', 'hvc1');
      }
    } else if (resolved.family === 'nvenc') {
      const cq = Number.isFinite(Number(profile.softwareQualityRF)) ? Number(profile.softwareQualityRF) : 24;
      args.push('-rc', 'vbr', '-cq', String(cq), '-b:v', '0', '-preset', 'p5');
    } else if (resolved.family === 'qsv' || resolved.family === 'amf') {
      const q = Number.isFinite(Number(profile.softwareQualityRF)) ? Number(profile.softwareQualityRF) : 24;
      args.push('-global_quality', String(q));
    } else {
      // Software: libx265, libx264, libsvtav1, libaom-av1
      const crf = Number.isFinite(Number(profile.softwareQualityRF)) ? Number(profile.softwareQualityRF) : 20;
      args.push('-crf', String(crf));
      if (resolved.encoder === 'libsvtav1') {
        const svtPreset = SVT_AV1_PRESET_MAP[profile.softwarePreset] || '5';
        args.push('-preset', svtPreset);
      } else if (resolved.encoder === 'libx265' || resolved.encoder === 'libx264') {
        args.push('-preset', profile.softwarePreset || 'medium');
        if (resolved.encoder === 'libx265' && profile.container === 'mp4') {
          args.push('-tag:v', 'hvc1');
        }
      }
    }

    // Audio
    if (profile.audioCodec === 'copy' || profile.audioCodec === 'passthrough') {
      args.push('-c:a', 'copy');
    } else if (profile.audioCodec === 'opus') {
      args.push('-c:a', 'libopus', '-b:a', `${Number(profile.audioBitrateKbps) || 128}k`);
    } else {
      const aacEnc = (platform === 'darwin' && (available.size === 0 || available.has('aac_at')))
        ? 'aac_at'
        : 'aac';
      args.push('-c:a', aacEnc, '-b:a', `${Number(profile.audioBitrateKbps) || 192}k`);
    }

    // Metadata & container flags
    args.push('-map_metadata', '0');
    if (profile.preserveChapters !== false) {
      args.push('-map_chapters', '0');
    } else {
      args.push('-map_chapters', '-1');
    }
    if (profile.container === 'mp4') {
      args.push('-movflags', '+faststart');
    }

    if (profile.extraArgs) {
      args.push(...splitExtraArgs(profile.extraArgs));
    }

    args.push(tempOutputPath);
    return { args, codecLabel: profile.videoCodec || 'hevc' };
  },

  /**
   * @param {string} line
   * @param {any} job
   */
  parseProgress(line, job) {
    return parseFfmpegProgressLine(line, job);
  },
};

module.exports = {
  ffmpegVideoTool,
  parseFfmpegEncoders,
  resolveFfmpegVideoEncoder,
  parseFfmpegProgressLine,
};
