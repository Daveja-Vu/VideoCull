// @ts-check
// Processing profiles & processing settings store.
// Mirrors VOBSmith's built-in presets while adding HandBrake GUI/JSON preset support
// and cross-machine JSON import/export.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DEFAULT_FILENAME_PATTERN } = require('./output-naming');
const { extractPresetsFromHandBrakeJson } = require('./tools/handbrake-cli');

const PROFILES_SCHEMA_VERSION = 1;

/**
 * Built-in starter profiles aligned with VOBSmith's presets.
 * Users can duplicate/edit them or add their own HandBrake GUI/JSON or FFmpeg profiles.
 */
const BUILT_IN_PROFILES = Object.freeze([
  {
    id: 'builtin-hevc-hw-10bit',
    name: 'Archival HEVC 10-bit (Hardware)',
    isBuiltIn: true,
    toolId: 'handbrake-cli',
    mediaType: 'video',
    processingMode: 'encode',
    handbrakeMode: 'structured',
    handbrakePresetName: '',
    handbrakePresetFile: '',
    videoCodec: 'hevc',
    encoderBackend: 'hardware',
    use10Bit: true,
    hardwareQuality: 62,
    softwareQualityRF: 20,
    softwarePreset: 'medium',
    container: 'mkv',
    audioCodec: 'aac',
    audioBitrateKbps: 256,
    includeAllAudioTracks: false,
    preserveChapters: true,
    passthroughSubtitles: false,
    cropMode: 'none',
    extraArgs: '',
  },
  {
    id: 'builtin-av1-10bit',
    name: 'Compact AV1 10-bit (SVT-AV1 / NVENC)',
    isBuiltIn: true,
    toolId: 'handbrake-cli',
    mediaType: 'video',
    processingMode: 'encode',
    handbrakeMode: 'structured',
    handbrakePresetName: '',
    handbrakePresetFile: '',
    videoCodec: 'av1',
    encoderBackend: 'hardware',
    use10Bit: true,
    hardwareQuality: 62,
    softwareQualityRF: 24,
    softwarePreset: 'fast',
    container: 'mkv',
    audioCodec: 'aac',
    audioBitrateKbps: 192,
    includeAllAudioTracks: false,
    preserveChapters: true,
    passthroughSubtitles: false,
    cropMode: 'none',
    extraArgs: '',
  },
  {
    id: 'builtin-avc-mp4-hw',
    name: 'Compatible H.264 MP4 (Hardware)',
    isBuiltIn: true,
    toolId: 'handbrake-cli',
    mediaType: 'video',
    processingMode: 'encode',
    handbrakeMode: 'structured',
    handbrakePresetName: '',
    handbrakePresetFile: '',
    videoCodec: 'avc',
    encoderBackend: 'hardware',
    use10Bit: false,
    hardwareQuality: 62,
    softwareQualityRF: 20,
    softwarePreset: 'medium',
    container: 'mp4',
    audioCodec: 'aac',
    audioBitrateKbps: 192,
    includeAllAudioTracks: false,
    preserveChapters: true,
    passthroughSubtitles: false,
    cropMode: 'none',
    extraArgs: '',
  },
  {
    id: 'builtin-hevc-passthrough-audio',
    name: 'Full Frame + Original Audio (HEVC 10-bit)',
    isBuiltIn: true,
    toolId: 'handbrake-cli',
    mediaType: 'video',
    processingMode: 'encode',
    handbrakeMode: 'structured',
    handbrakePresetName: '',
    handbrakePresetFile: '',
    videoCodec: 'hevc',
    encoderBackend: 'hardware',
    use10Bit: true,
    hardwareQuality: 65,
    softwareQualityRF: 19,
    softwarePreset: 'medium',
    container: 'mkv',
    audioCodec: 'passthrough',
    audioBitrateKbps: 256,
    includeAllAudioTracks: true,
    preserveChapters: true,
    passthroughSubtitles: true,
    cropMode: 'none',
    extraArgs: '',
  },
  {
    id: 'builtin-ffmpeg-remux-mkv',
    name: 'Lossless Remux / Cut (MKV — No Re-Encode)',
    isBuiltIn: true,
    toolId: 'ffmpeg-video',
    mediaType: 'video',
    processingMode: 'remux',
    handbrakeMode: 'structured',
    handbrakePresetName: '',
    handbrakePresetFile: '',
    videoCodec: 'hevc',
    encoderBackend: 'hardware',
    use10Bit: true,
    hardwareQuality: 62,
    softwareQualityRF: 20,
    softwarePreset: 'medium',
    container: 'mkv',
    audioCodec: 'passthrough',
    audioBitrateKbps: 256,
    includeAllAudioTracks: true,
    preserveChapters: true,
    passthroughSubtitles: true,
    cropMode: 'none',
    extraArgs: '',
  },
]);

function getDefaultProcessingSettings() {
  return {
    handbrakeCliPath: '',
    ffmpegPath: '',
    ffprobePath: '',
    defaultProfileId: 'builtin-hevc-hw-10bit',
    destinationMode: /** @type {'side_by_side' | 'fixed_folder'} */ ('side_by_side'),
    outputDir: '',
    preserveSubfolders: false,
    filenamePattern: DEFAULT_FILENAME_PATTERN,
    overwritePolicy: /** @type {'keep_both' | 'overwrite' | 'ask'} */ ('keep_both'),
    stageInLocalTemp: false,
    localTempDir: '',
    minSavingsPercent: 0,
    autoStartQueue: false,
    clearQueueOnExit: false,
    notifyOnQueueComplete: true,
    playSoundOnComplete: true,
    preserveOriginalTimestamp: true,
    maxConcurrency: 1,
  };
}

/**
 * Normalizes a single profile object with safe defaults.
 * @param {any} raw
 */
function normalizeProfile(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const toolId = typeof base.toolId === 'string' && base.toolId.trim() ? base.toolId.trim() : 'handbrake-cli';
  const handbrakeMode = ['gui_preset', 'json_preset', 'structured'].includes(base.handbrakeMode)
    ? base.handbrakeMode
    : 'structured';
  const videoCodec = ['hevc', 'avc', 'av1'].includes(base.videoCodec) ? base.videoCodec : 'hevc';
  const encoderBackend = base.encoderBackend === 'software' ? 'software' : 'hardware';
  const container = ['mkv', 'mp4', 'mov', 'webm'].includes(base.container) ? base.container : 'mkv';
  const audioCodec = ['aac', 'passthrough', 'copy', 'opus'].includes(base.audioCodec) ? base.audioCodec : 'aac';
  const softwarePreset = ['veryfast', 'faster', 'fast', 'medium', 'slow', 'slower'].includes(base.softwarePreset)
    ? base.softwarePreset
    : 'medium';

  return {
    id: typeof base.id === 'string' && base.id.trim() ? base.id.trim() : `profile-${crypto.randomUUID()}`,
    name: typeof base.name === 'string' && base.name.trim() ? base.name.trim() : 'Untitled Profile',
    isBuiltIn: Boolean(base.isBuiltIn),
    toolId,
    mediaType: base.mediaType === 'photo' ? 'photo' : 'video',
    processingMode: base.processingMode === 'remux' ? 'remux' : 'encode',
    handbrakeMode,
    handbrakePresetName: typeof base.handbrakePresetName === 'string' ? base.handbrakePresetName.trim() : '',
    handbrakePresetFile: typeof base.handbrakePresetFile === 'string' ? base.handbrakePresetFile.trim() : '',
    videoCodec,
    encoderBackend,
    explicitEncoder: typeof base.explicitEncoder === 'string' ? base.explicitEncoder.trim() : '',
    use10Bit: base.use10Bit !== false,
    hardwareQuality: clampInt(base.hardwareQuality, 0, 100, 62),
    softwareQualityRF: clampInt(base.softwareQualityRF, 0, 51, 20),
    softwarePreset,
    container,
    audioCodec,
    audioBitrateKbps: clampInt(base.audioBitrateKbps, 64, 512, 192),
    includeAllAudioTracks: Boolean(base.includeAllAudioTracks),
    preserveChapters: base.preserveChapters !== false,
    passthroughSubtitles: Boolean(base.passthroughSubtitles),
    cropMode: base.cropMode === 'auto' ? 'auto' : 'none',
    extraArgs: typeof base.extraArgs === 'string' ? base.extraArgs.trim() : '',
  };
}

/**
 * Normalizes processing settings.
 * @param {any} raw
 */
function normalizeProcessingSettings(raw) {
  const defaults = getDefaultProcessingSettings();
  const base = raw && typeof raw === 'object' ? raw : {};
  return {
    handbrakeCliPath: typeof base.handbrakeCliPath === 'string' ? base.handbrakeCliPath.trim() : defaults.handbrakeCliPath,
    ffmpegPath: typeof base.ffmpegPath === 'string' ? base.ffmpegPath.trim() : defaults.ffmpegPath,
    ffprobePath: typeof base.ffprobePath === 'string' ? base.ffprobePath.trim() : defaults.ffprobePath,
    defaultProfileId: typeof base.defaultProfileId === 'string' && base.defaultProfileId.trim()
      ? base.defaultProfileId.trim()
      : defaults.defaultProfileId,
    destinationMode: /** @type {'side_by_side' | 'fixed_folder'} */ (base.destinationMode === 'fixed_folder' ? 'fixed_folder' : 'side_by_side'),
    outputDir: typeof base.outputDir === 'string' ? base.outputDir.trim() : defaults.outputDir,
    preserveSubfolders: Boolean(base.preserveSubfolders),
    filenamePattern: typeof base.filenamePattern === 'string' && base.filenamePattern.trim()
      ? base.filenamePattern.trim()
      : defaults.filenamePattern,
    overwritePolicy: /** @type {'keep_both' | 'overwrite' | 'ask'} */ (['keep_both', 'overwrite', 'ask'].includes(base.overwritePolicy)
      ? base.overwritePolicy
      : defaults.overwritePolicy),
    stageInLocalTemp: Boolean(base.stageInLocalTemp),
    localTempDir: typeof base.localTempDir === 'string' ? base.localTempDir.trim() : defaults.localTempDir,
    minSavingsPercent: clampInt(base.minSavingsPercent, 0, 95, defaults.minSavingsPercent),
    autoStartQueue: Boolean(base.autoStartQueue),
    clearQueueOnExit: Boolean(base.clearQueueOnExit),
    notifyOnQueueComplete: base.notifyOnQueueComplete !== false,
    playSoundOnComplete: base.playSoundOnComplete !== false,
    preserveOriginalTimestamp: base.preserveOriginalTimestamp !== false,
    maxConcurrency: clampInt(base.maxConcurrency, 1, 2, defaults.maxConcurrency),
  };
}

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 */
function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Writes JSON atomically via a temp file + rename.
 * @param {string} filePath
 * @param {unknown} data
 */
function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Creates a persistent store for processing profiles and settings.
 * @param {string} storeFilePath
 */
function createProfileStore(storeFilePath) {
  let settings = getDefaultProcessingSettings();
  /** @type {Array<ReturnType<typeof normalizeProfile>>} */
  let customProfiles = [];

  function load() {
    try {
      if (!fs.existsSync(storeFilePath)) return;
      const parsed = JSON.parse(fs.readFileSync(storeFilePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        settings = normalizeProcessingSettings(parsed.settings);
        if (Array.isArray(parsed.customProfiles)) {
          customProfiles = parsed.customProfiles
            .map((/** @type {any} */ p) => normalizeProfile({ ...p, isBuiltIn: false }));
        }
      }
    } catch {
      // Fall back to defaults on corrupt file
    }
  }

  function save() {
    writeJsonAtomic(storeFilePath, {
      version: PROFILES_SCHEMA_VERSION,
      settings,
      customProfiles,
    });
  }

  function listProfiles() {
    return [
      ...BUILT_IN_PROFILES.map((p) => normalizeProfile(p)),
      ...customProfiles.map((p) => ({ ...p })),
    ];
  }

  /** @param {string} id */
  function getProfile(id) {
    return listProfiles().find((p) => p.id === id) || null;
  }

  /** @param {any} profileInput */
  function saveProfile(profileInput) {
    const normalized = normalizeProfile({ ...profileInput, isBuiltIn: false });
    // Never overwrite a built-in id; clone to a new custom id instead.
    if (BUILT_IN_PROFILES.some((b) => b.id === normalized.id)) {
      normalized.id = `profile-${crypto.randomUUID()}`;
    }
    const idx = customProfiles.findIndex((p) => p.id === normalized.id);
    if (idx >= 0) customProfiles[idx] = normalized;
    else customProfiles.push(normalized);
    save();
    return { ...normalized };
  }

  /** @param {string} id */
  function deleteProfile(id) {
    const before = customProfiles.length;
    customProfiles = customProfiles.filter((p) => p.id !== id);
    if (customProfiles.length !== before) {
      if (settings.defaultProfileId === id) {
        settings.defaultProfileId = BUILT_IN_PROFILES[0].id;
      }
      save();
      return true;
    }
    return false;
  }

  function getSettings() {
    return { ...settings };
  }

  /** @param {any} partial */
  function updateSettings(partial) {
    settings = normalizeProcessingSettings({ ...settings, ...(partial || {}) });
    save();
    return { ...settings };
  }

  /** Exports custom profiles as a portable JSON payload. */
  function exportProfilesJson() {
    return JSON.stringify(
      {
        format: 'videocull-processing-profiles',
        version: PROFILES_SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        profiles: customProfiles,
      },
      null,
      2
    );
  }

  /**
   * Imports profiles from a JSON string.
   * Supports BOTH VideoCull's exported profiles JSON (`{ profiles: [...] }`)
   * AND exported HandBrake preset JSON files (`{ PresetList: [...] }` or `UserPresets.json`).
   * For HandBrake JSON files, stores a durable local copy next to the profile store so
   * the imported profiles keep working even if the original downloaded `.json` is moved or deleted.
   *
   * @param {string} jsonText
   * @returns {{ imported: number, profiles: Array<ReturnType<typeof normalizeProfile>> }}
   */
  function importProfilesJson(jsonText) {
    const parsed = JSON.parse(jsonText);

    // Detect HandBrake preset JSON format ({ PresetList: [...] } or single preset with PresetName)
    const isHandBrakeJson = Boolean(
      parsed
      && typeof parsed === 'object'
      && (
        Array.isArray(parsed.PresetList)
        || (typeof parsed.PresetName === 'string' && !Array.isArray(parsed.profiles))
      )
    );

    if (isHandBrakeJson) {
      const hbPresets = extractPresetsFromHandBrakeJson(parsed, '', true);
      if (hbPresets.length === 0) {
        return { imported: 0, profiles: [] };
      }

      const presetDir = path.join(path.dirname(storeFilePath), 'handbrake-presets');
      fs.mkdirSync(presetDir, { recursive: true });
      const hash = crypto.createHash('sha256').update(jsonText).digest('hex').slice(0, 12);
      const savedPresetPath = path.join(presetDir, `hb-presets-${hash}.json`);
      fs.writeFileSync(savedPresetPath, jsonText, 'utf8');

      /** @type {Array<ReturnType<typeof normalizeProfile>>} */
      const imported = [];
      for (const hb of hbPresets) {
        const saved = saveProfile({
          id: `profile-${crypto.randomUUID()}`,
          name: hb.name,
          isBuiltIn: false,
          toolId: 'handbrake-cli',
          mediaType: 'video',
          processingMode: 'encode',
          handbrakeMode: 'json_preset',
          handbrakePresetName: hb.name,
          handbrakePresetFile: savedPresetPath,
          videoCodec: hb.videoCodec || 'hevc',
          container: hb.fileFormat === 'mp4' ? 'mp4' : 'mkv',
        });
        imported.push(saved);
      }
      return { imported: imported.length, profiles: imported };
    }

    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.profiles)
        ? parsed.profiles
        : [];
    /** @type {Array<ReturnType<typeof normalizeProfile>>} */
    const imported = [];
    for (const item of list) {
      const saved = saveProfile({ ...item, id: `profile-${crypto.randomUUID()}`, isBuiltIn: false });
      imported.push(saved);
    }
    return { imported: imported.length, profiles: imported };
  }

  load();

  return {
    listProfiles,
    getProfile,
    saveProfile,
    deleteProfile,
    getSettings,
    updateSettings,
    exportProfilesJson,
    importProfilesJson,
  };
}

module.exports = {
  PROFILES_SCHEMA_VERSION,
  BUILT_IN_PROFILES,
  getDefaultProcessingSettings,
  normalizeProfile,
  normalizeProcessingSettings,
  writeJsonAtomic,
  createProfileStore,
};
