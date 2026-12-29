// @ts-check
// Locates external processing binaries (HandBrakeCLI, ffmpeg, ffprobe) with a VOBSmith-style
// resolution chain: user override -> Homebrew / standard OS paths -> system PATH -> bundled fallback.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const mediaTools = require('../media-tools');

const execFileAsync = promisify(execFile);

/**
 * @typedef {'handbrake-cli' | 'ffmpeg' | 'ffprobe'} BinaryToolKey
 * @typedef {'override' | 'homebrew' | 'system' | 'path' | 'bundled' | 'missing'} BinarySource
 * @typedef {{
 *   tool: BinaryToolKey,
 *   found: boolean,
 *   path: string | null,
 *   source: BinarySource,
 *   version: string | null,
 *   error?: string | null,
 * }} BinaryInfo
 */

/**
 * @param {string} filePath
 * @param {string} [platform]
 * @returns {boolean}
 */
function isExecutableFile(filePath, platform = process.platform) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} name
 * @param {string} [platform]
 * @returns {string}
 */
function executableName(name, platform = process.platform) {
  return platform === 'win32' && !name.toLowerCase().endsWith('.exe') ? `${name}.exe` : name;
}

/**
 * Returns candidate standard install paths (excluding PATH) for a binary.
 * @param {BinaryToolKey} tool
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Array<{ path: string, source: 'homebrew' | 'system' }>}
 */
function getStandardCandidatePaths(tool, options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;

  if (platform === 'darwin') {
    if (tool === 'handbrake-cli') {
      return [
        { path: '/opt/homebrew/bin/HandBrakeCLI', source: 'homebrew' },
        { path: '/usr/local/bin/HandBrakeCLI', source: 'homebrew' },
        { path: '/Applications/HandBrakeCLI', source: 'system' },
        { path: '/Applications/HandBrake.app/Contents/MacOS/HandBrakeCLI', source: 'system' },
      ];
    }
    const bin = tool === 'ffmpeg' ? 'ffmpeg' : 'ffprobe';
    return [
      { path: `/opt/homebrew/bin/${bin}`, source: 'homebrew' },
      { path: `/usr/local/bin/${bin}`, source: 'homebrew' },
      { path: `/opt/local/bin/${bin}`, source: 'system' },
    ];
  }

  if (platform === 'win32') {
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA || '';
    if (tool === 'handbrake-cli') {
      const list = [
        { path: path.win32.join(programFiles, 'HandBrake', 'HandBrakeCLI.exe'), source: /** @type {'system'} */ ('system') },
        { path: path.win32.join(programFilesX86, 'HandBrake', 'HandBrakeCLI.exe'), source: /** @type {'system'} */ ('system') },
      ];
      if (localAppData) {
        list.push({
          path: path.win32.join(localAppData, 'Programs', 'HandBrake', 'HandBrakeCLI.exe'),
          source: 'system',
        });
      }
      return list;
    }
    const bin = executableName(tool, 'win32');
    return [
      { path: path.win32.join('C:\\ffmpeg\\bin', bin), source: 'system' },
      { path: path.win32.join(programFiles, 'ffmpeg', 'bin', bin), source: 'system' },
    ];
  }

  // Linux / BSD
  const bin = tool === 'handbrake-cli' ? 'HandBrakeCLI' : tool;
  return [
    { path: `/usr/local/bin/${bin}`, source: 'system' },
    { path: `/usr/bin/${bin}`, source: 'system' },
    { path: `/snap/bin/${bin}`, source: 'system' },
  ];
}

/**
 * Searches process.env.PATH for an executable without spawning a shell.
 * @param {BinaryToolKey} tool
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv, isExecutable?: (p: string) => boolean }} [options]
 * @returns {string | null}
 */
function findInPath(tool, options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const check = options.isExecutable || ((p) => isExecutableFile(p, platform));
  const rawPath = env.PATH || env.Path || '';
  if (!rawPath) return null;

  const baseName = tool === 'handbrake-cli' ? 'HandBrakeCLI' : tool;
  const fileName = executableName(baseName, platform);
  const sep = platform === 'win32' ? ';' : ':';
  const join = platform === 'win32' ? path.win32.join : path.posix.join;

  for (const dir of rawPath.split(sep)) {
    const trimmed = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmed) continue;
    const candidate = join(trimmed, fileName);
    if (check(candidate)) return candidate;
  }
  return null;
}

/**
 * Probes a binary's version string.
 * @param {BinaryToolKey} tool
 * @param {string} binaryPath
 * @returns {Promise<string | null>}
 */
async function probeBinaryVersion(tool, binaryPath) {
  try {
    const args = tool === 'handbrake-cli' ? ['--version'] : ['-hide_banner', '-version'];
    const { stdout, stderr } = await execFileAsync(binaryPath, args, {
      windowsHide: true,
      timeout: 8_000,
      maxBuffer: 512 * 1024,
    });
    const combined = `${stdout || ''}\n${stderr || ''}`;
    if (tool === 'handbrake-cli') {
      const match = combined.match(/HandBrake\s+([^\r\n]+)/i);
      return match ? `HandBrake ${match[1].trim()}` : null;
    }
    const line = combined
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^(ffmpeg|ffprobe)\s+version\s+/i.test(l));
    if (!line) return null;
    const verMatch = line.match(/version\s+(\S+)/i);
    return verMatch ? verMatch[1] : line;
  } catch {
    return null;
  }
}

/**
 * Locates a single binary according to priority:
 * 1. User override path
 * 2. Homebrew / standard OS install paths
 * 3. System PATH
 * 4. Bundled FFmpeg / FFprobe fallback (when allowBundledFallback !== false)
 *
 * @param {BinaryToolKey} tool
 * @param {{
 *   overridePath?: string | null,
 *   allowBundledFallback?: boolean,
 *   probeVersion?: boolean,
 *   platform?: string,
 *   env?: NodeJS.ProcessEnv,
 *   isExecutable?: (p: string) => boolean,
 *   bundledPaths?: { ffmpeg?: string, ffprobe?: string },
 * }} [options]
 * @returns {Promise<BinaryInfo>}
 */
async function locateBinary(tool, options = {}) {
  const platform = options.platform || process.platform;
  const check = options.isExecutable || ((p) => isExecutableFile(p, platform));
  const shouldProbeVersion = options.probeVersion !== false;
  const allowBundledFallback = options.allowBundledFallback !== false;

  /** @type {string | null} */
  let resolvedPath = null;
  /** @type {BinarySource} */
  let source = 'missing';
  /** @type {string | null} */
  let error = null;

  const trimmedOverride = typeof options.overridePath === 'string' ? options.overridePath.trim() : '';
  if (trimmedOverride) {
    if (check(trimmedOverride)) {
      resolvedPath = trimmedOverride;
      source = 'override';
    } else {
      error = `Configured path not found or not executable: ${trimmedOverride}`;
    }
  }

  if (!resolvedPath) {
    for (const candidate of getStandardCandidatePaths(tool, { platform, env: options.env })) {
      if (check(candidate.path)) {
        resolvedPath = candidate.path;
        source = candidate.source;
        break;
      }
    }
  }

  if (!resolvedPath) {
    const fromPath = findInPath(tool, { platform, env: options.env, isExecutable: check });
    if (fromPath) {
      resolvedPath = fromPath;
      source = 'path';
    }
  }

  if (!resolvedPath && allowBundledFallback && (tool === 'ffmpeg' || tool === 'ffprobe')) {
    const bundled = options.bundledPaths
      ? options.bundledPaths[tool]
      : (tool === 'ffmpeg' ? mediaTools.ffmpegPath : mediaTools.ffprobePath);
    if (bundled && check(bundled)) {
      resolvedPath = bundled;
      source = 'bundled';
    }
  }

  if (!resolvedPath) {
    return {
      tool,
      found: false,
      path: null,
      source: 'missing',
      version: null,
      error,
    };
  }

  const version = shouldProbeVersion ? await probeBinaryVersion(tool, resolvedPath) : null;
  return {
    tool,
    found: true,
    path: resolvedPath,
    source,
    version,
    error,
  };
}

/**
 * Locates HandBrakeCLI, ffmpeg, and ffprobe in parallel.
 * @param {{
 *   handbrakeCliPath?: string | null,
 *   ffmpegPath?: string | null,
 *   ffprobePath?: string | null,
 *   preferExternalFfmpeg?: boolean,
 * }} [overrides]
 */
async function locateAllBinaries(overrides = {}) {
  const [handbrakeCli, ffmpeg, ffprobe] = await Promise.all([
    locateBinary('handbrake-cli', { overridePath: overrides.handbrakeCliPath }),
    locateBinary('ffmpeg', { overridePath: overrides.ffmpegPath, allowBundledFallback: true }),
    locateBinary('ffprobe', { overridePath: overrides.ffprobePath, allowBundledFallback: true }),
  ]);
  return { handbrakeCli, ffmpeg, ffprobe };
}

/**
 * Finds the HandBrake desktop app's UserPresets.json / presets.json file if present on disk.
 * @param {{ platform?: string, homeDir?: string, appDataDir?: string, exists?: (p: string) => boolean }} [options]
 * @returns {string | null}
 */
function findHandBrakeGuiPresetsFile(options = {}) {
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();
  const appDataDir = options.appDataDir || process.env.APPDATA || '';
  const exists = options.exists || ((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });

  /** @type {string[]} */
  const candidates = [];
  if (platform === 'darwin') {
    candidates.push(
      path.join(homeDir, 'Library', 'Application Support', 'HandBrake', 'UserPresets.json'),
      path.join(
        homeDir,
        'Library',
        'Containers',
        'fr.handbrake.HandBrake',
        'Data',
        'Library',
        'Application Support',
        'HandBrake',
        'UserPresets.json'
      )
    );
  } else if (platform === 'win32') {
    if (appDataDir) {
      candidates.push(path.win32.join(appDataDir, 'HandBrake', 'presets.json'));
    }
    candidates.push(path.win32.join(homeDir, 'AppData', 'Roaming', 'HandBrake', 'presets.json'));
  } else {
    candidates.push(
      path.join(homeDir, '.config', 'ghb', 'presets.json'),
      path.join(homeDir, '.var', 'app', 'fr.handbrake.ghb', 'config', 'ghb', 'presets.json')
    );
  }

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

module.exports = {
  isExecutableFile,
  executableName,
  getStandardCandidatePaths,
  findInPath,
  probeBinaryVersion,
  locateBinary,
  locateAllBinaries,
  findHandBrakeGuiPresetsFile,
};
