const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, Menu, nativeImage, nativeTheme, clipboard, powerSaveBlocker, screen, Notification } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const { randomUUID } = require('crypto');
const os = require('os');
const { performance: nodePerformance } = require('perf_hooks');
const { scanDirectory, isPhotoFile, makeVideoId } = require('./scanner');
const { pathKey } = require('./path-key');
const { createLibraryRegistry } = require('./library-registry');
const { createPlaybackActivity } = require('./playback-activity');
const { createFileOpsDelete } = require('./file-ops-delete');
const { startFileDrag } = require('./file-drag');
const {
  processVideos, processMetadata, prioritizeActiveWork, cancelProcessing, cancelThumbnails, cancelMetadata, getConcurrentLimit,
  skipThumbnailFiles, skipMetadataFiles, isThumbnailFileActive, isMetadataFileActive,
  expectedThumbnailCount, resolveSingleThumbnailCutoff, thumbnailSetIncomplete, METADATA_SCHEMA_VERSION,
} = require('./processor');
const cache = require('./cache');
const { migrateCacheMoves, pathExists } = require('./cache-migration');
const { createCacheService } = require('./cache-service');
const { createGracefulShutdown } = require('./graceful-shutdown');
const { createProcessingRuns } = require('./processing-runs');
const { createKeyedOperationQueue } = require('./keyed-operation-queue');
const { removeVideoThumbDirs, removeUnreferencedGenDirs } = require('./thumb-dirs');
const {
  clearDuplicateSessionCache,
  createDuplicateRun,
  findDuplicates,
  forgetDuplicateVideos,
  rememberDuplicateSignatures,
  DuplicateCancelledError,
} = require('./duplicates');
const { getDuplicateResultsSettingsKey, normalizeDuplicateSettings } = require('./duplicate-utils');
const { findPartialClips, skipPairKeysFor } = require('./partial-clips');
const { createDuplicateResultsStore } = require('./duplicate-results-store');
const { createPictureCheckStore } = require('./picture-check-store');
const { processingPause } = require('./processing-pause');
const { createRendererSaveFlush } = require('./renderer-save-flush');
const { createPowerManager } = require('./power-manager');
const { runPowerCommand } = require('./system-power');
const { buildMenuTemplate, listCommands, normalizeRendererMenuState, EMPTY_RENDERER_MENU_STATE } = require('./app-menu');
const { runMenuCommand, openMenuAt, applyTaskbarProgress } = require('./menu-commands');
const perfMetrics = require('./perf-metrics');
const log = require('./logger');
const { getCacheLocationInfo } = require('./cache-location-info');
const { openLegalFile, sourceCodeUrlForVersion } = require('./legal-files');
const { checkMediaTools, ffmpegPath } = require('./media-tools');
const { locateAllBinaries, locateBinary } = require('./processing/binary-locator');
const { createProfileStore } = require('./processing/profiles');
const { createProcessingQueueManager } = require('./processing/queue-manager');
const { probeOutputVideoMetadata, applyProcessingDecision } = require('./processing/post-encode');
const { runSampleEncode } = require('./processing/sample-runner');
const { handbrakeCliTool, parseHandBrakePresetFile } = require('./processing/tools/handbrake-cli');
const { ffmpegVideoTool } = require('./processing/tools/ffmpeg-video');
const {
  getAllModelStatuses: getAllShootModelStatuses,
  getModelSpec: getShootModelSpec,
  isHybridModelId: isHybridShootModelId,
  downloadModel: downloadShootModel,
  deleteModel: deleteShootModel,
} = require('./shoot-model');
const { createShootGroupingController, ShootGroupingCancelledError } = require('./shoot-grouping');
const product = require('../product.json');
const { getDistributionChannel, shouldEnableUpdates } = require('./distribution');
const {
  createLegacyPromptKey,
  detectLegacyInstall,
  getVersionRelation,
  launchLegacyUninstaller,
} = require('./legacy-install');
const {
  THEME_ARGUMENT_PREFIX,
  getThemeBackgroundColor,
  getTitleBarOverlay,
  normalizeColorTheme,
  supportsMica,
} = require('./theme-utils');
const {
  configureUpdatePolicy,
  shouldInstallUpdateOnQuit,
} = require('./update-policy');
const {
  buildComparableVideosRejectionError,
  cacheRelevantSettingsChanged,
  canServeThumbPath,
  canServeVideoPath,
  canRevealInExplorerPath,
  createFileIdentity,
  detectCompatibility,
  escapeHtml,
  filterLoadedDeletionPaths,
  filterValidCacheSaveVideos,
  formatBytes,
  formatDuration,
  getDriveKeyForPath,
  getFilePathFromProtocolRequest,
  getRangeDetails,
  isFolderInsideSync,
  isAllowedExternalUrl,
  isKnownLoadedFilePath,
  isSameFolderSync,
  isServableVideoPath,
  isSqliteCorruptionError,
  listMissingDescendantCacheFolders,
  checkFileIdentityAtPath,
  matchesFileIdentityAtPath,
  mergeScannedVideoWithCache,
  normalizeReportRoots,
  normalizeReviewStateChanges,
  removeEmptyDeletedVideoFolders,
  resolveRealPath,
  resolveRealPathViaLinks,
  selectComparableVideos,
  selectFollowedLinksForFolder,
  isPathWithinDir: isPathWithinDirHelper,
  shouldRememberMediaProbeFailure,
  summarizeMediaProbeError,
  thumbAbsolute,
  thumbRelative,
  updateFollowedLinksForScan,
  videoForDb,
} = require('./main-helpers');
const { isTrustedAppUrl, isTrustedIpcSender, guardIpcMain, lockWebContents } = require('./ipc-guard');

const cacheService = createCacheService();
const isE2E = process.env.VC_E2E_USE_DIST === '1';
const isDev = !app.isPackaged && !isE2E;
const profileBootstrap = globalThis.__VIDEOCULL_PROFILE_BOOTSTRAP__ ?? null;
const distributionChannel = getDistributionChannel(profileBootstrap);
const isWindowsStore = distributionChannel === 'microsoft-store';
const updatesEnabled = shouldEnableUpdates({
  isDev,
  isE2E,
  distributionChannel,
  // shortcut: macOS updates need a signed app; enable them once releases are signed and notarized.
  disableUpdates: process.env.VC_DISABLE_UPDATES === '1' || process.platform === 'darwin',
});
let pendingProfileWarning = profileBootstrap?.warning ?? null;
let storeWindowReady = false;
let autoUpdaterInstance = null;
let mainWindow;
let currentScanDir = null;
let defaultCentralCacheRoot = null; // set after app ready
let activeCacheRoots = new Set();
const activeBatchIntervals = new Set();
let updateReadyToInstall = false;
let downloadedUpdateVersion = null;
let updateInstallOnQuitScheduled = false;
let updateInstallInProgress = false;
let pendingUpdateInstallOptions = null;
// The one owner of running pipelines, the scan generation and the shutdown drain. A user's pause is
// lifted when the whole session is thrown away, never by a targeted cancel.
const processingRuns = createProcessingRuns({ liftPause: () => processingPause.resume() });
let lastEventLoopUtilization = typeof nodePerformance.eventLoopUtilization === 'function'
  ? nodePerformance.eventLoopUtilization()
  : null;
const RESPONSIVE_SCAN_YIELD_MS = 16;
const CACHE_IO_CONCURRENCY = 6;
const METADATA_FLUSH_CONCURRENCY = 6;
const ALLOWED_EXTERNAL_URLS = new Set([
  'https://github.com/StippieDot/VideoCull',
  'https://github.com/StippieDot/VideoCull/releases',
  'https://github.com/sponsors/StippieDot',
  'https://paypal.me/stippiedot',
  'https://videocull.app/support/',
  sourceCodeUrlForVersion(product.repository.url, app.getVersion()),
]);
const ALLOWED_EXTERNAL_HTTPS_HOSTS = new Set(['docs.videocull.app']);

// What the session has loaded (folders, scanned videos, link targets). All IPC handlers that accept
// file paths validate against it.
const libraryRegistry = createLibraryRegistry();
const playbackActivity = createPlaybackActivity();
// Valid video ID format: 16 hex characters (MD5-derived from path+size in scanner.js)
const VALID_VIDEO_ID = /^[0-9a-f]{16}$/;

// Mirrors detectVideoCompatibility in src/utils.ts — kept in sync manually.
// Used in scan-directory to re-evaluate compatibility from cached codec/format data,
// so that stale `compatible = false` values from old buggy logic are fixed on rescan.

class ScanSupersededError extends Error {
  constructor() {
    super('Scan superseded');
    this.name = 'ScanSupersededError';
  }
}

// Links the scans followed are trusted unless a caller (empty-folder cleanup) must stay inside the loaded folders.
function isPathWithinDir(candidate, baseDir, trustFollowedLinks = true) {
  return isPathWithinDirHelper(candidate, baseDir, trustFollowedLinks ? libraryRegistry.followedLinks() : null);
}

function canSendToRenderer() {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const webContents = mainWindow.webContents;
    if (!webContents || webContents.isDestroyed() || webContents.isCrashed?.()) return false;
    if (webContents.isLoadingMainFrame?.()) return false;
    const mainFrame = webContents.mainFrame;
    if (!mainFrame || mainFrame.isDestroyed?.()) return false;
    return true;
  } catch {
    return false;
  }
}

function sendToRenderer(channel, payload) {
  if (!canSendToRenderer()) {
    return false;
  }

  try {
    mainWindow.webContents.send(channel, payload);
    return true;
  } catch (err) {
    return false;
  }
}

function getAutoUpdater() {
  if (!autoUpdaterInstance) {
    autoUpdaterInstance = require('electron-updater').autoUpdater;
  }
  return autoUpdaterInstance;
}

async function collectIdleDiagnostics() {
  const memory = process.memoryUsage();
  let rendererMemory = null;
  let rendererProcessId = null;
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      rendererProcessId = mainWindow.webContents.getOSProcessId?.() ?? null;
    } catch {
      rendererProcessId = null;
    }
    try {
      rendererMemory = await mainWindow.webContents.getProcessMemoryInfo();
    } catch {
      rendererMemory = null;
    }
  }

  let eventLoopUtilization = null;
  if (typeof nodePerformance.eventLoopUtilization === 'function') {
    const currentEventLoopUtilization = nodePerformance.eventLoopUtilization();
    const delta = lastEventLoopUtilization
      ? nodePerformance.eventLoopUtilization(lastEventLoopUtilization, currentEventLoopUtilization)
      : currentEventLoopUtilization;
    lastEventLoopUtilization = currentEventLoopUtilization;
    eventLoopUtilization = Number(delta.utilization ?? 0);
  }

  const appMetrics = app.getAppMetrics().map((metric) => ({
    cpuPercent: metric.cpu.percentCPUUsage,
    creationTime: metric.creationTime,
    memory: {
      privateKb: metric.memory.private,
      residentSetKb: metric.memory.residentSet,
      sharedKb: metric.memory.shared,
    },
    pid: metric.pid,
    serviceName: metric.serviceName,
    type: metric.type,
  }));

  return {
    timestamp: Date.now(),
    pid: process.pid,
    memory: {
      rss: memory.rss,
      heapTotal: memory.heapTotal,
      heapUsed: memory.heapUsed,
      external: memory.external,
      arrayBuffers: memory.arrayBuffers,
    },
    eventLoopUtilization,
    loadedRootCount: libraryRegistry.rootCount(),
    knownVideoCount: libraryRegistry.knownPathCount(),
    activeCacheRootCount: activeCacheRoots.size,
    activeBatchIntervalCount: activeBatchIntervals.size,
    activeDuplicateRun: processingRuns.isRunning('duplicate'),
    windowVisible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
    windowMinimized: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMinimized()),
    rendererProcessId,
    rendererMemory: rendererMemory
      ? {
        privateKb: rendererMemory.private,
        residentSetKb: rendererMemory.residentSet,
        sharedKb: rendererMemory.shared,
      }
      : null,
    appMetrics,
  };
}

function measurePayloadBytes(payload) {
  try {
    return Buffer.byteLength(JSON.stringify(payload), 'utf8');
  } catch {
    return 0;
  }
}

function folderDisplayName(folderPath) {
  return path.basename(path.resolve(folderPath)) || folderPath;
}

// ── Window ──────────────────────────────────────────────────────────────
// The title bar can show the Windows 11 Mica material; the rest of the window stays opaque.
const micaSupported = process.platform === 'win32' && supportsMica(os.release());
// macOS draws its own window buttons on the left and has no title bar overlay.
const isMac = process.platform === 'darwin';
let useMica = false;
let currentTheme = 'dark';

/** Switches Mica behind the title bar on or off (Settings > Interface), without a restart. */
function applyWindowMaterial(enabled) {
  useMica = micaSupported && enabled;
  if (!micaSupported || !mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setBackgroundMaterial(useMica ? 'mica' : 'none');
  mainWindow.setBackgroundColor(useMica ? '#00000000' : getThemeBackgroundColor(currentTheme));
  mainWindow.setTitleBarOverlay(getTitleBarOverlay(currentTheme, useMica));
}

function applyNativeTheme(value) {
  const theme = normalizeColorTheme(value);
  currentTheme = theme;
  nativeTheme.themeSource = theme;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!useMica) mainWindow.setBackgroundColor(getThemeBackgroundColor(theme));
    if (!isMac) mainWindow.setTitleBarOverlay(getTitleBarOverlay(theme, useMica));
  }
  return theme;
}

const rendererTrust = {
  isDev,
  devPort: process.env.VITE_DEV_SERVER_PORT || 5173,
  rendererIndexPath: path.join(__dirname, '..', 'artifacts', 'renderer', 'index.html'),
};
// Every channel registered below this point only answers the app's own main frame.
guardIpcMain(
  ipcMain,
  (event) => isTrustedIpcSender(event, mainWindow, rendererTrust),
  (channel, event) => log.warn('[security] Rejected IPC from untrusted sender', { channel, url: String(event?.senderFrame?.url ?? '').slice(0, 200) }),
);

const DEFAULT_WINDOW_WIDTH = 1400;
const DEFAULT_WINDOW_HEIGHT = 900;
const MIN_WINDOW_WIDTH = 1080;
const MIN_WINDOW_HEIGHT = 600;

function resolveInitialWindowBounds(savedState) {
  const fallback = { width: DEFAULT_WINDOW_WIDTH, height: DEFAULT_WINDOW_HEIGHT, isMaximized: true };
  if (!savedState || typeof savedState !== 'object') return fallback;

  let width = Math.max(MIN_WINDOW_WIDTH, Math.round(Number(savedState.width) || DEFAULT_WINDOW_WIDTH));
  let height = Math.max(MIN_WINDOW_HEIGHT, Math.round(Number(savedState.height) || DEFAULT_WINDOW_HEIGHT));
  const isMaximized = savedState.isMaximized === true;

  try {
    const displays = screen.getAllDisplays();
    if (Number.isFinite(savedState.x) && Number.isFinite(savedState.y) && displays.length > 0) {
      const x = Math.round(Number(savedState.x));
      const y = Math.round(Number(savedState.y));
      const visibleOnAnyDisplay = displays.some(({ workArea }) => {
        const overlapX = Math.min(x + width, workArea.x + workArea.width) - Math.max(x, workArea.x);
        const overlapY = Math.min(y + height, workArea.y + workArea.height) - Math.max(y, workArea.y);
        return overlapX >= 100 && overlapY >= 100;
      });
      if (visibleOnAnyDisplay) {
        return { width, height, x, y, isMaximized };
      }
    }
    const primaryWorkArea = screen.getPrimaryDisplay()?.workAreaSize;
    if (primaryWorkArea) {
      width = Math.max(MIN_WINDOW_WIDTH, Math.min(width, primaryWorkArea.width));
      height = Math.max(MIN_WINDOW_HEIGHT, Math.min(height, primaryWorkArea.height));
    }
  } catch {
    // Fallback to saved dimensions without position if screen APIs fail
  }

  return { width, height, isMaximized };
}

function createWindow(initialTheme = 'dark', micaTitleBar = true, savedWindowState = null) {
  rendererReadyForOpenFolder = false;
  useMica = micaSupported && micaTitleBar;
  const theme = applyNativeTheme(initialTheme);
  const resolvedBounds = resolveInitialWindowBounds(savedWindowState);
  // macOS takes the icon from the app bundle. Linux uses this one under X11; Wayland shells take it
  // from the desktop entry that matches the window, which only an installed AppImage has.
  const appIconPath = isMac ? undefined : app.isPackaged
    ? path.join(process.resourcesPath, process.platform === 'win32' ? 'videocull.ico' : 'videocull.png')
    : path.join(__dirname, '..', process.platform === 'win32' ? 'build/videocull.ico' : 'src/assets/videocull-icon.png');
  mainWindow = new BrowserWindow({
    width: resolvedBounds.width,
    height: resolvedBounds.height,
    ...(resolvedBounds.x !== undefined && resolvedBounds.y !== undefined
      ? { x: resolvedBounds.x, y: resolvedBounds.y }
      : {}),
    // Narrower squeezes the two-column Settings boxes; still fits 1366 x 768 at 125% scaling.
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    icon: appIconPath,
    // Mica only shows through a transparent window background; the page paints everything else.
    backgroundColor: useMica ? '#00000000' : getThemeBackgroundColor(theme),
    ...(useMica ? { backgroundMaterial: 'mica' } : {}),
    // The renderer draws the title bar with the menu (TitleBar.tsx); the system still draws the
    // window buttons. The application menu stays set for its keyboard shortcuts.
    titleBarStyle: 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 12, y: 10 } } // centred in the 32px title bar
      : { titleBarOverlay: getTitleBarOverlay(theme, useMica) }),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
      additionalArguments: [
        `${THEME_ARGUMENT_PREFIX}${theme}`,
        ...(micaSupported ? ['--video-cull-mica-supported'] : []),
        ...(useMica ? ['--video-cull-mica'] : []),
      ],
    },
  });

  lockWebContents(
    mainWindow.webContents,
    (url) => isTrustedAppUrl(url, rendererTrust),
    (url) => log.warn('[security] Blocked navigation or new window', { url: String(url).slice(0, 200) }),
  );

  mainWindow.once('ready-to-show', () => {
    storeWindowReady = isWindowsStore;
    if (resolvedBounds.isMaximized) {
      mainWindow.maximize();
    }
    mainWindow.show();
    if (isWindowsStore) sendToRenderer('store-transition-ready', true);
    if (pendingProfileWarning) {
      sendToRenderer('app-notification', pendingProfileWarning);
      pendingProfileWarning = null;
    }
  });

  let windowStateTimer = null;
  const captureWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const isMaximized = mainWindow.isMaximized();
    const bounds = (isMaximized || mainWindow.isMinimized()) && typeof mainWindow.getNormalBounds === 'function'
      ? mainWindow.getNormalBounds()
      : mainWindow.getBounds();
    if (!bounds || bounds.width < MIN_WINDOW_WIDTH || bounds.height < MIN_WINDOW_HEIGHT) return null;
    return {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized,
    };
  };
  const persistWindowStateNow = () => {
    if (windowStateTimer) {
      clearTimeout(windowStateTimer);
      windowStateTimer = null;
    }
    const snapshot = captureWindowState();
    if (snapshot) {
      void writeJsonFile(WINDOW_STATE_FILE, snapshot).catch((err) => {
        log.warn('[window-state] Failed to save window state:', err);
      });
    }
  };
  const scheduleWindowStatePersist = () => {
    if (windowStateTimer) clearTimeout(windowStateTimer);
    windowStateTimer = setTimeout(persistWindowStateNow, 250);
  };
  mainWindow.on('resize', scheduleWindowStatePersist);
  mainWindow.on('move', scheduleWindowStatePersist);
  mainWindow.on('maximize', scheduleWindowStatePersist);
  mainWindow.on('unmaximize', scheduleWindowStatePersist);
  mainWindow.webContents.on('render-process-gone', async (_event, details) => {
    log.error('[renderer-crash] Render process gone', {
      ...details,
      crashDumpsPath: globalThis.__VIDEOCULL_CRASH_DUMPS_PATH__ ?? app.getPath('crashDumps'),
    });
    try {
      log.error('[renderer-crash] idle diagnostics', await collectIdleDiagnostics());
    } catch (err) {
      log.error('[renderer-crash] failed to collect idle diagnostics', err);
    }
  });
  mainWindow.webContents.on('unresponsive', async () => {
    log.warn('[renderer-crash] Renderer became unresponsive');
    try {
      log.warn('[renderer-crash] idle diagnostics', await collectIdleDiagnostics());
    } catch (err) {
      log.error('[renderer-crash] failed to collect idle diagnostics', err);
    }
  });
  // Closing the last window quits the app, but only after the window is gone, and by then the
  // renderer can no longer flush its pending saves. Quit first and let the window close at the end.
  mainWindow.on('close', (event) => {
    persistWindowStateNow();
    if (gracefulShutdown.phase() === 'complete') return;
    event.preventDefault();
    app.quit();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  if (isDev) {
    mainWindow.loadURL(`http://localhost:${rendererTrust.devPort}`);
  } else {
    mainWindow.loadFile(rendererTrust.rendererIndexPath);
  }
}

// ── Custom Protocol for serving thumbnail images and videos ───────────────
const customProtocolSchemes = [
  { scheme: 'thumb', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
  { scheme: 'video', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
];
protocol.registerSchemesAsPrivileged(customProtocolSchemes);

// ── External Folder Open (Finder "Open With", Dock drop, CLI args) ───────
let pendingOpenFolder = null;
let rendererReadyForOpenFolder = false;

function resolveExternalOpenFolder(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  if (!app.isPackaged && (trimmed === '.' || trimmed === './')) return null;
  try {
    const resolved = path.resolve(trimmed);
    const stats = require('fs').statSync(resolved);
    if (stats.isDirectory()) return resolved;
    if (stats.isFile()) return path.dirname(resolved);
  } catch {
    // Ignore invalid/non-existent paths from OS argv
  }
  return null;
}

function extractOpenFolderFromArgv(argv) {
  if (!Array.isArray(argv)) return null;
  const startIndex = app.isPackaged ? 1 : 2;
  for (let i = startIndex; i < argv.length; i += 1) {
    const resolved = resolveExternalOpenFolder(argv[i]);
    if (resolved) return resolved;
  }
  return null;
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function queueOrSendOpenFolder(rawPath) {
  const folderPath = resolveExternalOpenFolder(rawPath);
  if (!folderPath) return;
  if (mainWindow && !mainWindow.isDestroyed() && rendererReadyForOpenFolder) {
    focusMainWindow();
    mainWindow.webContents.send('open-folder', folderPath);
    return;
  }
  pendingOpenFolder = folderPath;
}

const initialArgFolder = extractOpenFolderFromArgv(process.argv);
if (initialArgFolder) {
  pendingOpenFolder = initialArgFolder;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    const folderPath = extractOpenFolderFromArgv(commandLine);
    if (folderPath) {
      queueOrSendOpenFolder(folderPath);
    } else {
      focusMainWindow();
    }
  });
}

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  queueOrSendOpenFolder(filePath);
});

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  // A packaged app shows its bundle icon in the Dock; in development that would be Electron's.
  if (isMac && !app.isPackaged) app.dock?.setIcon(path.join(__dirname, '..', 'src', 'assets', 'videocull-icon.png'));
  log.info(`[crash-reporter] Local crash dumps: ${globalThis.__VIDEOCULL_CRASH_DUMPS_PATH__ ?? app.getPath('crashDumps')}`);
  if (profileBootstrap) {
    log.info('[profile-bootstrap]', {
      status: profileBootstrap.status,
      selectedPath: profileBootstrap.selectedPath,
      userData: app.getPath('userData'),
      sessionData: app.getPath('sessionData'),
      distributionChannel,
      packageFamilyName: profileBootstrap.storage?.packageFamilyName ?? null,
      packageRoot: profileBootstrap.storage?.packageRoot ?? null,
      localState: profileBootstrap.storage?.localState ?? null,
      localCache: profileBootstrap.storage?.localCache ?? null,
    });
  }
  defaultCentralCacheRoot = profileBootstrap?.defaultCentralCacheRoot ?? path.join(app.getPath('userData'), 'video-cache');
  void checkMediaTools(log);

  protocol.handle('thumb', async (request) => {
    let filePath = getFilePathFromProtocolRequest(request, 'thumb');

    // On Windows, ensure the path starts with drive letter
    if (process.platform === 'win32' && !filePath.match(/^[a-zA-Z]:/)) {
      filePath = filePath.replace(/^\//, '');
    }

    if (!await canServeThumbPath({
      filePath,
      activeCacheRoots,
      isPathWithinAnyDir,
    })) {
      return new Response('Access Denied', { status: 403 });
    }
    
    try {
      const buffer = await require('fs').promises.readFile(filePath);
      return new Response(buffer, {
        status: 200,
        headers: {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'public, max-age=86400, immutable',
        }
      });
    } catch (e) {
      return new Response('Not Found', { status: 404 });
    }
  });

  protocol.handle('video', async (request) => {
    let filePath;
    try {
      filePath = getFilePathFromProtocolRequest(request, 'video');
    } catch (err) {
      return new Response('Bad Request', { status: 400 });
    }

    // On Windows, ensure the path starts with drive letter
    if (process.platform === 'win32' && !filePath.match(/^[a-zA-Z]:/)) {
      filePath = filePath.replace(/^\//, '');
    }

    const allowedByProcessing = Boolean(
      processingServices?.queueManager.isAllowedProcessingPath(filePath)
      || sampleOutputPaths.has(path.resolve(filePath))
    );
    if (!allowedByProcessing && (!canServeVideoPath({
      filePath,
      knownVideoPaths: { has: libraryRegistry.isKnownPath },
      isServableVideoPath,
    }) || !await stillLeadsToScannedFile(filePath))) {
      return new Response('Access Denied', { status: 403 });
    }

    try {
      const { createReadStream, statSync } = require('fs');
      // For video streaming we need to manually handle range requests to support seeking.
      // We use a large highWaterMark (5MB) to drastically reduce IPC overhead and prevent buffering.
      const { Readable } = require('stream');
      const stats = statSync(filePath);
      if (!stats.isFile()) {
        return new Response('Access Denied', { status: 403 });
      }
      const fileSize = stats.size;
      const range = request.headers.get('range');

      const ext = path.extname(filePath).toLowerCase();
      let contentType = 'video/mp4';
      if (ext === '.webm') contentType = 'video/webm';
      else if (ext === '.ogg' || ext === '.ogv') contentType = 'video/ogg';
      else if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
      else if (ext === '.png') contentType = 'image/png';
      else if (ext === '.webp') contentType = 'image/webp';
      else if (ext === '.gif') contentType = 'image/gif';
      else if (ext === '.avif') contentType = 'image/avif';
      else if (ext === '.bmp') contentType = 'image/bmp';
      else if (ext === '.heic') contentType = 'image/heic';
      else if (ext === '.tiff') contentType = 'image/tiff';

      const highWaterMark = 5 * 1024 * 1024; // 5MB chunks
      const rangeDetails = getRangeDetails(range, fileSize);
      // A background folder check holds its reads on this drive while video data flows (roadmap L.3).
      const driveKey = getDriveKeyForPath(filePath);
      const notePlaybackRead = () => playbackActivity.noteRead(driveKey);

      if (!rangeDetails.valid) {
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: {
            'Content-Range': `bytes */${fileSize}`,
            'Accept-Ranges': 'bytes',
          }
        });
      }

      if (rangeDetails.hasRange) {
        const { start, end, chunkSize } = rangeDetails;
        const fileStream = createReadStream(filePath, { start, end, highWaterMark });
        fileStream.on('data', notePlaybackRead);
        const webStream = Readable.toWeb(fileStream);

        const responseHeaders = {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunkSize.toString(),
          'Content-Type': contentType,
        };
        return new Response(webStream, {
          status: 206,
          headers: responseHeaders
        });
      } else {
        const fileStream = createReadStream(filePath, { highWaterMark });
        fileStream.on('data', notePlaybackRead);
        const webStream = Readable.toWeb(fileStream);
        const responseHeaders = {
          'Content-Length': fileSize.toString(),
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
        };
        return new Response(webStream, {
          status: 200,
          headers: responseHeaders
        });
      }
    } catch (e) {
      log.error('[video://] Protocol error:', e);
      return new Response('Not Found', { status: 404 });
    }
  });

  const initialConfig = await readJsonFile(CONFIG_FILE, {});
  const initialWindowState = initialConfig.rememberWindowSize !== false
    ? await readJsonFile(WINDOW_STATE_FILE, null)
    : null;
  powerManager.setKeepAwake(initialConfig.keepAwakeWhileProcessing !== false);
  createWindow(initialConfig.theme, initialConfig.micaTitleBar !== false, initialWindowState);
  setApplicationMenu();
  checkDistributedIndexAvailability().catch((err) => log.warn('[cache] Failed to check distributed cache locations:', err));
  if (updatesEnabled) setupAutoUpdater();
}).catch((error) => {
  log.error('[startup] VideoCull could not finish starting:', error);
  dialog.showErrorBox('VideoCull could not start', error.message);
  app.exit(1);
});

let rendererMenuState = EMPTY_RENDERER_MENU_STATE;

function openExternalLink(url) {
  shell.openExternal(url).catch((err) => log.warn(`[menu] Could not open ${url}:`, err));
}

function openFolderPath(folderPath) {
  // openPath reports failure by resolving to an error message instead of rejecting.
  shell.openPath(folderPath).then(
    (error) => { if (error) log.warn(`[menu] Could not open ${folderPath}: ${error}`); },
    (err) => log.warn(`[menu] Could not open ${folderPath}:`, err),
  );
}

/** The app menu is rebuilt whenever its state changes; the state changes rarely. */
function setApplicationMenu() {
  const power = powerManager.getState();
  const template = buildMenuTemplate({
    ...rendererMenuState,
    isDev,
    updatesEnabled,
    processing: power.processing,
    paused: processingPause.getState().status !== 'running',
    finishAction: power.finishAction,
    platform: process.platform,
  }, {
    send: (action) => {
      if (!sendToRenderer('menu-action', action)) log.warn(`[menu] Action "${action}" was not delivered to the window.`);
    },
    setFinishAction: (action) => {
      if (action === 'none') powerManager.cancelFinishAction();
      else powerManager.setFinishAction(action);
    },
    setPaused: (paused) => (paused ? processingPause.pause() : processingPause.resume()),
    openReleaseNotes: () => openExternalLink(`${product.repository.url}/releases`),
    reportProblem: () => openExternalLink(`${product.repository.url}/issues`),
    openLogFolder: () => openFolderPath(path.dirname(log.transports.file.getFile().path)),
    openHelpWebsite: () => openExternalLink(`${product.website}/support/`),
    openSponsors: () => openExternalLink(`https://github.com/sponsors/${product.publisher}`),
    openPayPal: () => openExternalLink('https://paypal.me/stippiedot'),
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Opens an app menu or submenu by its command id (app-menu.js) at a window position (the title bar
// buttons). Resolves when the menu closes.
ipcMain.handle('open-app-menu', (_event, id, x, y) => openMenuAt(Menu.getApplicationMenu(), id, mainWindow, x, y));

// The command palette lists and runs the app menu's items, so both always offer the same commands.
ipcMain.handle('get-commands', () => listCommands(Menu.getApplicationMenu()?.items ?? []));

ipcMain.handle('run-command', (_event, id) => {
  try {
    return runMenuCommand(Menu.getApplicationMenu(), id, mainWindow);
  } catch (err) {
    log.error(`[menu] Command "${String(id)}" failed:`, err);
    return false;
  }
});

// Progress on the taskbar button, so processing can be followed while the window is minimised.
ipcMain.on('set-taskbar-progress', (_event, progress) => applyTaskbarProgress(mainWindow, progress));

ipcMain.on('set-menu-state', (_event, state) => {
  try {
    rendererMenuState = normalizeRendererMenuState(state);
    setApplicationMenu();
  } catch (err) {
    log.error('[menu] Could not apply the menu state:', err);
  }
});

// VideoCull has one window, so closing it quits on macOS too: the close handler routes through app.quit().
app.on('window-all-closed', () => app.quit());

const gracefulShutdown = createGracefulShutdown({
  prepare: () => {
    processingRuns.beginShutdown();
    if (processingServices) {
      processingServices.queueManager.shutdown();
    }
    for (const samplePath of sampleOutputPaths) {
      try { if (require('fs').existsSync(samplePath)) require('fs').unlinkSync(samplePath); } catch { /* ignore */ }
    }
    sampleOutputPaths.clear();
    for (const interval of activeBatchIntervals) clearInterval(interval);
    activeBatchIntervals.clear();
  },
  drain: processingRuns.drain,
  closeCache: () => cacheService.shutdown(),
  quit: () => app.quit(),
  installUpdate: ({ isSilent, isForceRunAfter }) => {
    updateInstallInProgress = true;
    try {
      getAutoUpdater().quitAndInstall(isSilent, isForceRunAfter);
    } catch (err) {
      log.error('[auto-updater] Failed to install update during shutdown:', err);
      app.quit();
    }
  },
  onError: (err) => log.error('[shutdown] Graceful shutdown failed:', err),
});

const rendererSaveFlush = createRendererSaveFlush({
  send: () => sendToRenderer('flush-pending-saves'),
  log,
});
ipcMain.on('pending-saves-flushed', (_event, unsaved) => rendererSaveFlush.report(unsaved));
let rendererFlush = 'idle';

app.on('before-quit', (event) => {
  // The renderer still holds review decisions that failed to save and are waiting for a retry. Its
  // saves are refused once shutdown starts, so it gets to flush them first.
  if (rendererFlush !== 'done') {
    event.preventDefault();
    if (rendererFlush === 'idle') {
      rendererFlush = 'flushing';
      void rendererSaveFlush.request().finally(() => {
        rendererFlush = 'done';
        app.quit();
      });
    }
    return;
  }
  const installOptions = shouldInstallUpdateOnQuit({
    scheduled: updateInstallOnQuitScheduled,
    ready: updateReadyToInstall,
    installInProgress: updateInstallInProgress,
    shuttingDownPc: shutdownAfterQuit,
  })
    ? (pendingUpdateInstallOptions ?? { isSilent: true, isForceRunAfter: false })
    : null;
  if (installOptions) {
    updateInstallOnQuitScheduled = false;
  }
  if (!gracefulShutdown.request({ installOptions })) event.preventDefault();
});

// ── Cache constants ──────────────────────────────────────────────────────
// Legacy directory name — only used to locate old thumbnails during migration.
// New thumbnails are written to cacheRootDir/thumbs/<folderKey>/ from P0 onwards,
// where folderKey matches the DB filename (same sanitization).
const THUMB_DIR = '.video-cull-thumbs';
const CONFIG_FILE = 'settings.json';
const WINDOW_STATE_FILE = 'window-state.json';
const CACHE_INDEX_FILE = 'cache-index.json';
const DISTRIBUTED_INDEX_FILE = 'distributed-index.json';
const LEGACY_TRANSITION_FILE = 'legacy-install-transition.json';
const ATOMIC_SAVE_SYNC_LIMIT = 1000;
let activeCacheIndexBatch = null;

async function readJsonFile(fileName, fallback, rootPath = app.getPath('userData')) {
  if (currentScanDiagnostics && (fileName === CACHE_INDEX_FILE || fileName === DISTRIBUTED_INDEX_FILE)) {
    currentScanDiagnostics.cacheIndexIo.reads += 1;
  }
  try {
    const data = await fs.readFile(path.join(rootPath, fileName), 'utf8');
    return JSON.parse(data);
  } catch {
    return fallback;
  }
}

async function writeJsonFile(fileName, data, rootPath = app.getPath('userData')) {
  if (currentScanDiagnostics && (fileName === CACHE_INDEX_FILE || fileName === DISTRIBUTED_INDEX_FILE)) {
    currentScanDiagnostics.cacheIndexIo.writes += 1;
  }
  const content = JSON.stringify(data, null, 2);
  const targetPath = path.join(rootPath, fileName);
  const tempPath = `${targetPath}.${process.pid}-${randomUUID()}.tmp`;
  // Flush a sibling file before replacement so an interrupted write preserves the previous JSON.
  const handle = await fs.open(tempPath, 'wx');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    // Windows refuses to replace a file that another handle has open for a moment (an overlapping
    // save of the same file, antivirus, the search indexer), so retry briefly instead of dropping the save.
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.rename(tempPath, targetPath);
        break;
      } catch (error) {
        if (attempt >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, attempt * 10));
      }
    }
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

async function createCacheIndexBatch() {
  const index = await readJsonFile(CACHE_INDEX_FILE, { knownFolders: [] });
  const distributed = await readJsonFile(DISTRIBUTED_INDEX_FILE, { knownDistributedPaths: [] });
  return {
    index,
    distributed,
    knownFolders: new Set((Array.isArray(index.knownFolders) ? index.knownFolders : []).filter(Boolean)),
    knownDistributedPaths: new Set((Array.isArray(distributed.knownDistributedPaths) ? distributed.knownDistributedPaths : []).filter(Boolean)),
    followedLinks: Array.isArray(index.followedLinks) ? index.followedLinks : [],
    indexDirty: false,
    distributedDirty: false,
  };
}

async function flushCacheIndexBatch(batch) {
  if (!batch) return;
  if (batch.indexDirty) {
    await writeJsonFile(CACHE_INDEX_FILE, {
      ...batch.index,
      knownFolders: Array.from(batch.knownFolders),
      followedLinks: batch.followedLinks,
    });
  }
  if (batch.distributedDirty) {
    await writeJsonFile(DISTRIBUTED_INDEX_FILE, {
      ...batch.distributed,
      knownDistributedPaths: Array.from(batch.knownDistributedPaths),
    });
  }
}

async function getCacheOptions() {
  const config = await readJsonFile(CONFIG_FILE, {});

  return {
    mode: config.cacheLocation || 'centralised',
    defaultCentralRoot: defaultCentralCacheRoot,
    centralCachePath: config.centralCachePath || null,
    perDriveCachePaths: config.perDriveCachePaths || {},
    autoPruneMissingSubfolderCache: config.autoPruneMissingSubfolderCache === true,
    username: os.userInfo().username,
  };
}

async function shouldFollowLinks() {
  const config = await readJsonFile(CONFIG_FILE, {});
  // Experimental and off by default.
  return config.followLinks === true;
}

async function shouldRemoveEmptyFoldersAfterDelete() {
  const config = await readJsonFile(CONFIG_FILE, {});
  return config.removeEmptyFoldersAfterDelete === true;
}

/** Returns the resolved cache paths for a loaded folder. */
function getCachePaths(dirPath, cacheOptions) {
  return cache.resolveCachePaths(dirPath, cacheOptions);
}

function normalizeCacheSettings(settings = {}) {
  return {
    mode: settings.cacheLocation || 'centralised',
    defaultCentralRoot: defaultCentralCacheRoot,
    centralCachePath: settings.centralCachePath || null,
    perDriveCachePaths: settings.perDriveCachePaths || {},
    autoPruneMissingSubfolderCache: settings.autoPruneMissingSubfolderCache === true,
    username: os.userInfo().username,
  };
}

async function registerCacheFolder(folderPath, cachePaths) {
  if (activeCacheIndexBatch) {
    if (!activeCacheIndexBatch.knownFolders.has(folderPath)) {
      activeCacheIndexBatch.knownFolders.add(folderPath);
      activeCacheIndexBatch.indexDirty = true;
    }
    if (cachePaths.mode === 'distributed' && !activeCacheIndexBatch.knownDistributedPaths.has(folderPath)) {
      activeCacheIndexBatch.knownDistributedPaths.add(folderPath);
      activeCacheIndexBatch.distributedDirty = true;
    }
    return;
  }

  const index = await readJsonFile(CACHE_INDEX_FILE, { knownFolders: [] });
  const knownFolders = Array.isArray(index.knownFolders) ? index.knownFolders : [];
  if (!knownFolders.includes(folderPath)) {
    knownFolders.push(folderPath);
    await writeJsonFile(CACHE_INDEX_FILE, { ...index, knownFolders });
  }

  if (cachePaths.mode === 'distributed') {
    const distributed = await readJsonFile(DISTRIBUTED_INDEX_FILE, { knownDistributedPaths: [] });
    const knownDistributedPaths = Array.isArray(distributed.knownDistributedPaths) ? distributed.knownDistributedPaths : [];
    if (!knownDistributedPaths.includes(folderPath)) {
      knownDistributedPaths.push(folderPath);
      await writeJsonFile(DISTRIBUTED_INDEX_FILE, { ...distributed, knownDistributedPaths });
    }
  }
}

async function unregisterCacheFolders(folderPaths) {
  const folderKeys = new Set(
    (Array.isArray(folderPaths) ? folderPaths : [])
      .filter(Boolean)
      .map((folderPath) => pathKey(folderPath))
  );
  if (folderKeys.size === 0) return;

  if (activeCacheIndexBatch) {
    for (const folderPath of Array.from(activeCacheIndexBatch.knownFolders)) {
      if (folderKeys.has(pathKey(folderPath))) {
        activeCacheIndexBatch.knownFolders.delete(folderPath);
        activeCacheIndexBatch.indexDirty = true;
      }
    }
    for (const folderPath of Array.from(activeCacheIndexBatch.knownDistributedPaths)) {
      if (folderKeys.has(pathKey(folderPath))) {
        activeCacheIndexBatch.knownDistributedPaths.delete(folderPath);
        activeCacheIndexBatch.distributedDirty = true;
      }
    }
    return;
  }

  const index = await readJsonFile(CACHE_INDEX_FILE, { knownFolders: [] });
  const knownFolders = (Array.isArray(index.knownFolders) ? index.knownFolders : [])
    .filter((folderPath) => !folderKeys.has(pathKey(folderPath)));
  await writeJsonFile(CACHE_INDEX_FILE, { ...index, knownFolders });

  const distributed = await readJsonFile(DISTRIBUTED_INDEX_FILE, { knownDistributedPaths: [] });
  const knownDistributedPaths = (Array.isArray(distributed.knownDistributedPaths) ? distributed.knownDistributedPaths : [])
    .filter((folderPath) => !folderKeys.has(pathKey(folderPath)));
  await writeJsonFile(DISTRIBUTED_INDEX_FILE, { ...distributed, knownDistributedPaths });
}

async function checkDistributedIndexAvailability() {
  const distributed = await readJsonFile(DISTRIBUTED_INDEX_FILE, { knownDistributedPaths: [] });
  const knownDistributedPaths = Array.isArray(distributed.knownDistributedPaths) ? distributed.knownDistributedPaths : [];
  const unavailable = [];
  for (const folderPath of knownDistributedPaths) {
    try {
      const stats = await fs.stat(folderPath);
      if (!stats.isDirectory()) unavailable.push(folderPath);
    } catch {
      unavailable.push(folderPath);
    }
  }
  if (unavailable.length > 0) {
    log.warn('[cache] Preserving unavailable distributed cache locations:', unavailable);
  }
  return unavailable;
}

async function testWritableDirectory(dirPath) {
  try {
    await fs.mkdir(dirPath, { recursive: true });
    const probe = path.join(dirPath, `.videocull-write-test-${Date.now()}.tmp`);
    await fs.writeFile(probe, 'ok', 'utf8');
    await fs.unlink(probe).catch(() => {});
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function quarantineCorruptCacheDb(folderPath, cacheOptions, reason) {
  const cachePaths = getCachePaths(folderPath, cacheOptions);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  log.warn(`[cache] Corrupt DB detected for ${folderPath}; quarantining cache. Reason: ${reason}`);

  clearDuplicateSessionCache();
  await cacheService.closeFolder(folderPath, cacheOptions, { force: true });

  for (const sourcePath of collectCacheSidecars(cachePaths.dbPath)) {
    try {
      await fs.access(sourcePath);
    } catch {
      continue;
    }

    const targetPath = `${sourcePath}.corrupt-${stamp}`;
    try {
      await fs.rename(sourcePath, targetPath);
      log.warn(`[cache] Moved corrupt cache file: ${sourcePath} -> ${targetPath}`);
    } catch (err) {
      log.warn(`[cache] Failed to quarantine corrupt cache file ${sourcePath}:`, err);
    }
  }
  cacheService.allowFolder(folderPath, cacheOptions);

  sendToRenderer('app-notification', {
    title: `Cache rebuilt: ${folderDisplayName(folderPath)}`,
    detail: 'Damaged DB was quarantined; cached decisions there may be missing.',
    kind: 'warning',
    dedupeKey: `corrupt-cache:${folderPath}`,
    durationMs: 8000,
  });
}

function collectCacheSidecars(dbPath) {
  return [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
}

function getCacheMigrationMoves(folderPath, fromOptions, toOptions) {
  const fromPaths = cache.resolveCachePaths(folderPath, fromOptions);
  const toPaths = cache.resolveCachePaths(folderPath, toOptions);

  if (path.resolve(fromPaths.dbPath) === path.resolve(toPaths.dbPath)) {
    return [];
  }

  const dbMoves = collectCacheSidecars(fromPaths.dbPath).map((sourceDbPath) => {
    const suffix = sourceDbPath.slice(fromPaths.dbPath.length);
    return {
      source: sourceDbPath,
      target: `${toPaths.dbPath}${suffix}`,
      folderPath,
      kind: 'db',
    };
  });
  return [
    ...dbMoves,
    {
      source: fromPaths.thumbRootDir,
      target: toPaths.thumbRootDir,
      folderPath,
      kind: 'thumbs',
    },
  ];
}

async function getKnownCacheIndex(loadedDirs = []) {
  if (activeCacheIndexBatch) {
    return {
      knownFolders: Array.from(new Set([
        ...activeCacheIndexBatch.knownFolders,
        ...activeCacheIndexBatch.knownDistributedPaths,
        ...loadedDirs,
      ].filter(Boolean))),
      followedLinks: activeCacheIndexBatch.followedLinks,
    };
  }

  const index = await readJsonFile(CACHE_INDEX_FILE, { knownFolders: [] });
  const distributed = await readJsonFile(DISTRIBUTED_INDEX_FILE, { knownDistributedPaths: [] });
  const knownFolders = Array.isArray(index.knownFolders) ? index.knownFolders : [];
  const knownDistributedPaths = Array.isArray(distributed.knownDistributedPaths) ? distributed.knownDistributedPaths : [];
  return {
    knownFolders: Array.from(new Set([...knownFolders, ...knownDistributedPaths, ...loadedDirs].filter(Boolean))),
    followedLinks: Array.isArray(index.followedLinks) ? index.followedLinks : [],
  };
}

async function getKnownCacheFolders(loadedDirs = []) {
  return (await getKnownCacheIndex(loadedDirs)).knownFolders;
}

async function getCurrentCacheLocationInfo() {
  const settings = await readJsonFile(CONFIG_FILE, {});
  return getCacheLocationInfo({
    settings,
    defaultCentralRoot: defaultCentralCacheRoot,
    profileRoot: app.getPath('userData'),
    packageRoot: profileBootstrap?.storage?.packageRoot ?? null,
    knownFolders: await getKnownCacheFolders(Array.from(libraryRegistry.loadedRoots())),
    username: os.userInfo().username,
  });
}

async function getLegacyTransitionStatus() {
  if (!isWindowsStore || !storeWindowReady) {
    return { installed: false, eligible: false, promptDismissed: false };
  }
  const [install, transition] = await Promise.all([
    detectLegacyInstall({ enabled: true, platform: process.platform }),
    readJsonFile(
      LEGACY_TRANSITION_FILE,
      { promptDismissed: false },
      profileBootstrap.storage.runtimeState,
    ),
  ]);
  const promptKey = createLegacyPromptKey(app.getVersion(), install);
  return {
    ...install,
    eligible: install.installed,
    versionRelation: getVersionRelation(install.version, app.getVersion()),
    promptDismissed: transition.dismissedPromptKey === promptKey,
  };
}

function createEventLoopYieldController(maxBlockMs = RESPONSIVE_SCAN_YIELD_MS) {
  let lastYieldAt = Date.now();
  return async () => {
    if (Date.now() - lastYieldAt < maxBlockMs) return;
    lastYieldAt = Date.now();
    await new Promise((resolve) => setImmediate(resolve));
  };
}

let currentScanDiagnostics = null;

function createScanDiagnostics() {
  return {
    folderGroupCount: 0,
    cacheDbPaths: new Set(),
    cacheLoadConcurrency: 1,
    cacheIndexIo: { reads: 0, writes: 0 },
    loadFolders: [],
    saveFolders: [],
    cacheLoadMsTotal: 0,
    cacheSaveMsTotal: 0,
  };
}

function recordFolderDiagnostic(list, item) {
  list.push(item);
  list.sort((a, b) => b.durationMs - a.durationMs);
  if (list.length > 10) list.length = 10;
}

function getCacheLoadConcurrency(folderCount) {
  if (folderCount <= 1) return 1;
  const cpuCount = os.cpus()?.length || 2;
  return Math.min(folderCount, Math.max(2, Math.min(6, Math.ceil(cpuCount / 4))));
}

function countVideoThumbnails(videos) {
  return videos.reduce((sum, video) => sum + (Array.isArray(video.thumbnails) ? video.thumbnails.length : 0), 0);
}

function emptyCacheWriteStats() {
  return { thumbnailRowsWritten: 0, thumbnailRowsSkipped: 0 };
}

function summarizeScanDiagnostics(diagnostics) {
  if (!diagnostics) return undefined;
  return {
    folderGroupCount: diagnostics.folderGroupCount,
    cacheDbTouchedCount: diagnostics.cacheDbPaths.size,
    cacheLoadConcurrency: diagnostics.cacheLoadConcurrency,
    cacheIndexIo: diagnostics.cacheIndexIo,
    slowCacheLoadFolderCount: diagnostics.loadFolders.length,
    slowCacheSaveFolderCount: diagnostics.saveFolders.length,
    cacheLoadMsTotal: Math.round(diagnostics.cacheLoadMsTotal),
    cacheSaveMsTotal: Math.round(diagnostics.cacheSaveMsTotal),
  };
}

function logSlowCacheFolderDiagnostics(diagnostics) {
  if (!diagnostics) return;
  diagnostics.saveFolders.forEach((folder, index) => {
    log.info('[scan-directory] slow cache save folder', {
      rank: index + 1,
      ...folder,
    });
  });
}

const powerManager = createPowerManager({
  startBlocker: () => powerSaveBlocker.start('prevent-app-suspension'),
  stopBlocker: (id) => powerSaveBlocker.stop(id),
  isPaused: () => processingPause.getState().status === 'paused',
  performFinishAction: (action) => {
    log.info(`[power] Processing finished; running the chosen action: ${action}`);
    if (action === 'shutdown') {
      // Close VideoCull cleanly first (cache writes drained and closed); will-quit starts the shutdown.
      shutdownAfterQuit = true;
      app.quit();
    } else {
      runPowerCommand(action, (err) => log.error('[power] Could not put the PC to sleep:', err));
    }
  },
  onStateChange: (state) => {
    setApplicationMenu();
    sendToRenderer('power-state', state);
  },
});
let shutdownAfterQuit = false;

app.on('will-quit', () => {
  if (!shutdownAfterQuit) return;
  runPowerCommand('shutdown', (err) => log.error('[power] Could not shut down the PC:', err));
});

ipcMain.handle('get-power-state', () => powerManager.getState());
ipcMain.handle('cancel-finish-action', () => powerManager.cancelFinishAction());

processingPause.subscribe((state) => {
  powerManager.pauseChanged();
  setApplicationMenu();
  sendToRenderer('processing-pause-state', state);
});

// shortcut: a video reached through a file link is cached in the link's folder, not beside the real file;
// move it with the persistent library, when pruning can tell those rows apart (backlog #14).
function getVideoFolderPath(video) {
  return path.dirname(video.path);
}

function groupVideosByFolder(videos) {
  const groups = new Map();
  for (const video of videos) {
    if (!video?.path) continue;
    const folderPath = getVideoFolderPath(video);
    const group = groups.get(folderPath) ?? [];
    group.push(video);
    groups.set(folderPath, group);
  }
  return groups;
}

function publishScanCacheRoots(cacheRoots) {
  for (const cacheRoot of cacheRoots) activeCacheRoots.add(cacheRoot);
}

async function prepareCacheFolder(folderPath, cacheOptions, { publish = true, cacheRoots = null } = {}) {
  cacheService.allowFolder(folderPath, cacheOptions);
  const cachePaths = getCachePaths(folderPath, cacheOptions);
  if (publish) activeCacheRoots.add(cachePaths.cacheRootDir);
  else cacheRoots?.add(cachePaths.cacheRootDir);
  await cache.migrateLegacyCacheKeyIfNeeded(cachePaths);
  await registerCacheFolder(folderPath, cachePaths);
  await fs.mkdir(cachePaths.thumbRootDir, { recursive: true });
  return cachePaths;
}

async function saveVideosByParentFolder(videos, cacheOptions, {
  atomic = false,
  publish = true,
  cacheRoots = null,
  syncVisitedFolders = null,
  updatedAt = null,
  diagnostics = null,
} = {}) {
  const groups = groupVideosByFolder(videos);
  if (diagnostics) diagnostics.folderGroupCount = Math.max(diagnostics.folderGroupCount, groups.size);
  const shouldPruneStaleRows = Number.isFinite(updatedAt) && Array.isArray(syncVisitedFolders);
  const remainingVisitedFolders = shouldPruneStaleRows
    ? new Map(syncVisitedFolders.filter(Boolean).map((folderPath) => [pathKey(folderPath), folderPath]))
    : null;
  let prunedVideoCount = 0;
  let prunedFolderCount = 0;
  const prunedVideos = [];

  for (const [folderPath, folderVideos] of groups) {
    const folderStartedAt = performance.now();
    const cachePaths = await prepareCacheFolder(folderPath, cacheOptions, { publish, cacheRoots });
    diagnostics?.cacheDbPaths.add(cachePaths.dbPath);
    const payload = folderVideos.map((video) => videoForDb(video, cachePaths.cacheRootDir));
    let result;
    const writePayload = () => cacheService.saveVideos(folderPath, cacheOptions, payload, {
      atomic,
      atomicLimit: ATOMIC_SAVE_SYNC_LIMIT,
      updatedAt,
      pruneBefore: shouldPruneStaleRows ? updatedAt : null,
    });

    try {
      result = await writePayload();
    } catch (err) {
      if (!isSqliteCorruptionError(err)) throw err;
      await quarantineCorruptCacheDb(folderPath, cacheOptions, err.code || err.message);
      result = await writePayload();
    }
    const folderWriteStats = result.writeStats ?? emptyCacheWriteStats();
    if (result.staleVideos.length > 0) {
      const staleIds = result.staleVideos.map((video) => video.id);
      prunedVideoCount += result.staleVideos.length;
      prunedFolderCount += 1;
      prunedVideos.push({ folderPath, videos: result.staleVideos });
      log.info('[cache] Auto-pruned stale video cache rows', {
        folderPath,
        count: result.staleVideos.length,
        videos: result.staleVideos.slice(0, 25),
        truncated: result.staleVideos.length > 25,
      });
      await removeVideoThumbDirs(cachePaths.thumbRootDir, staleIds);
    }
    if (diagnostics) {
      recordFolderDiagnostic(diagnostics.saveFolders, {
        folderPath,
        durationMs: Math.round((performance.now() - folderStartedAt) * 100) / 100,
        videoCount: folderVideos.length,
        thumbnailRowCount: countVideoThumbnails(folderVideos),
        thumbnailRowsWritten: folderWriteStats.thumbnailRowsWritten,
        thumbnailRowsSkipped: folderWriteStats.thumbnailRowsSkipped,
      });
    }
    remainingVisitedFolders?.delete(pathKey(folderPath));
  }

  if (remainingVisitedFolders?.size) {
    for (const folderPath of remainingVisitedFolders.values()) {
      const cachePaths = getCachePaths(folderPath, cacheOptions);
      const hasDb = await fs.stat(cachePaths.dbPath).then(() => true).catch(() => false);
      if (!hasDb) continue;

      const staleVideos = await cacheService.pruneStale(folderPath, cacheOptions, updatedAt);
      if (staleVideos.length > 0) {
        const staleIds = staleVideos.map((video) => video.id);

        prunedVideoCount += staleVideos.length;
        prunedFolderCount += 1;
        prunedVideos.push({ folderPath, videos: staleVideos });
        log.info('[cache] Auto-pruned stale video cache rows', {
          folderPath,
          count: staleVideos.length,
          videos: staleVideos.slice(0, 25),
          truncated: staleVideos.length > 25,
        });
        await removeVideoThumbDirs(cachePaths.thumbRootDir, staleIds);
      }
    }
  }

  return { prunedVideoCount, prunedFolderCount, prunedVideos };
}

async function saveReviewStateByParentFolder(updates, cacheOptions) {
  for (const [folderPath, folderUpdates] of groupVideosByFolder(updates)) {
    await prepareCacheFolder(folderPath, cacheOptions);
    const write = () => cacheService.updateReviewState(folderPath, cacheOptions, folderUpdates);
    try {
      await write();
    } catch (err) {
      if (!isSqliteCorruptionError(err)) throw err;
      await quarantineCorruptCacheDb(folderPath, cacheOptions, err.code || err.message);
      await write();
    }
  }
}

async function removeStaleThumbnailDirectories(cachePaths, staleVideos) {
  await removeVideoThumbDirs(cachePaths.thumbRootDir, staleVideos.map((video) => video.id));
}

async function reconcileScannedVideosByFolder(videos, cacheOptions, {
  scanToken,
  scanCacheRoots,
  visitedFolders,
  incompleteFolders = [],
  shouldPrune,
  diagnostics = null,
} = {}) {
  const folderKey = (folderPath) => pathKey(folderPath);
  const incompleteKeys = new Set(incompleteFolders.map(folderKey));
  const groups = groupVideosByFolder(videos);
  const folderEntries = Array.from(groups.entries());
  const concurrency = getCacheLoadConcurrency(folderEntries.length);
  const updatedAt = shouldPrune ? Date.now() : null;
  const remainingVisitedFolders = shouldPrune
    ? new Map(visitedFolders.filter((folderPath) => folderPath && !incompleteKeys.has(folderKey(folderPath)))
      .map((folderPath) => [folderKey(folderPath), folderPath]))
    : new Map();
  if (diagnostics) {
    diagnostics.folderGroupCount = Math.max(diagnostics.folderGroupCount, groups.size);
    diagnostics.cacheLoadConcurrency = concurrency;
  }

  const runFolder = async (folderPath, folderVideos) => {
    assertScanCurrent(scanToken);
    const cachePaths = await prepareCacheFolder(folderPath, cacheOptions, { publish: false, cacheRoots: scanCacheRoots });
    diagnostics?.cacheDbPaths.add(cachePaths.dbPath);

    const operation = async () => {
      assertScanCurrent(scanToken);
      const result = await cacheService.reconcileScannedFolder(folderPath, cacheOptions, folderVideos, {
        cacheRootDir: cachePaths.cacheRootDir,
        updatedAt,
        prune: shouldPrune && !incompleteKeys.has(folderKey(folderPath)),
      });
      assertScanCurrent(scanToken);
      rememberDuplicateSignatures(result.signatureRows);
      if (diagnostics) {
        diagnostics.cacheLoadMsTotal += result.loadDurationMs;
        diagnostics.cacheSaveMsTotal += result.saveDurationMs;
        recordFolderDiagnostic(diagnostics.loadFolders, {
          folderPath,
          durationMs: Math.round(result.loadDurationMs * 100) / 100,
          requestedVideoCount: folderVideos.length,
          loadedVideoCount: result.loadedVideoCount,
          thumbnailRowCount: result.loadedThumbnailCount,
        });
        recordFolderDiagnostic(diagnostics.saveFolders, {
          folderPath,
          durationMs: Math.round(result.saveDurationMs * 100) / 100,
          videoCount: folderVideos.length,
          thumbnailRowCount: countVideoThumbnails(result.mergedVideos),
          thumbnailRowsWritten: result.writeStats?.thumbnailRowsWritten ?? 0,
          thumbnailRowsSkipped: result.writeStats?.thumbnailRowsSkipped ?? 0,
        });
      }
      return { ...result, cachePaths };
    };

    try {
      return await operation();
    } catch (err) {
      if (!isSqliteCorruptionError(err)) throw err;
      await quarantineCorruptCacheDb(folderPath, cacheOptions, err.code || err.message);
      return operation();
    }
  };

  const results = await mapWithConcurrency(folderEntries, concurrency, async ([folderPath, folderVideos]) => {
    const result = await runFolder(folderPath, folderVideos);
    remainingVisitedFolders.delete(folderKey(folderPath));
    await removeStaleThumbnailDirectories(result.cachePaths, result.staleVideos);
    assertScanCurrent(scanToken);
    return { folderPath, ...result };
  });

  const emptyFolderResults = await mapWithConcurrency(
    Array.from(remainingVisitedFolders.values()),
    concurrency,
    async (folderPath) => {
      const cachePaths = getCachePaths(folderPath, cacheOptions);
      const hasDb = await fs.stat(cachePaths.dbPath).then(() => true).catch(() => false);
      if (!hasDb) return null;
      assertScanCurrent(scanToken);
      cacheService.allowFolder(folderPath, cacheOptions);
      const staleVideos = await cacheService.pruneStale(folderPath, cacheOptions, updatedAt);
      await removeStaleThumbnailDirectories(cachePaths, staleVideos);
      assertScanCurrent(scanToken);
      return { folderPath, staleVideos };
    },
  );

  const mergedById = new Map(results.flatMap((result) => result.mergedVideos).map((video) => [video.id, video]));
  const prunedVideos = [
    ...results.filter((result) => result.staleVideos.length > 0),
    ...emptyFolderResults.filter((result) => result?.staleVideos.length > 0),
  ].map((result) => ({ folderPath: result.folderPath, videos: result.staleVideos }));
  forgetDuplicateVideos(prunedVideos.flatMap((entry) => entry.videos.map((video) => video.id)));

  return {
    videos: videos.map((video) => mergedById.get(video.id) ?? mergeScannedVideoWithCache(video, null)),
    prunedVideoCount: prunedVideos.reduce((sum, entry) => sum + entry.videos.length, 0),
    prunedFolderCount: prunedVideos.length,
    prunedVideos,
  };
}

async function pruneMissingDescendantCaches(rootFolder, cacheOptions, includeSubfolders, offlineFolders = []) {
  if (!includeSubfolders || cacheOptions.autoPruneMissingSubfolderCache === false) {
    return [];
  }

  const missingFolders = await listMissingDescendantCacheFolders({
    rootFolder,
    knownCacheFolders: await getKnownCacheFolders(),
    statPath: fs.stat,
    offlineFolders,
  });

  if (missingFolders.length === 0) {
    return [];
  }

  const prunedFolders = [];
  for (const folderPath of missingFolders) {
    const cachePaths = getCachePaths(folderPath, cacheOptions);
    try {
      await cacheService.deleteDb(folderPath, cacheOptions, { quiet: true });
    } catch (err) {
      // Keep the folder registered so a later scan can retry; don't fail this scan.
      log.warn(`[cache] Could not prune cache for missing folder ${folderPath}:`, err);
      continue;
    }
    await fs.rm(cachePaths.thumbRootDir, { recursive: true, force: true }).catch(() => {});
    prunedFolders.push(folderPath);
  }
  if (prunedFolders.length === 0) return [];

  await unregisterCacheFolders(prunedFolders);
  log.info(`[cache] Auto-pruned ${prunedFolders.length} missing descendant cache folder(s) under ${rootFolder}`);
  return prunedFolders;
}

async function splitDescendantRowsFromParentDb(parentFolder, cacheOptions, parentCacheRootDir, scanToken = null, scanCacheRoots = null) {
  const cachedVideos = await cacheService.loadVideos(parentFolder, cacheOptions);
  const byTargetFolder = new Map();
  const yieldToEventLoop = createEventLoopYieldController();

  for (const cached of cachedVideos) {
    if (!cached.path) continue;
    const targetFolder = getVideoFolderPath(cached);
    if (isSameFolderSync(targetFolder, parentFolder)) continue;
    try {
      const stats = await fs.stat(targetFolder);
      if (!stats.isDirectory()) continue;
    } catch {
      continue;
    }

    const absoluteThumbs = cached.thumbnails.map((thumb) => thumbAbsolute(thumb, parentCacheRootDir));
    const video = { ...cached, thumbnails: absoluteThumbs };
    const group = byTargetFolder.get(targetFolder) ?? [];
    group.push(video);
    byTargetFolder.set(targetFolder, group);
    await yieldToEventLoop();
  }

  if (byTargetFolder.size === 0) return;

  let movedCount = 0;
  for (const [targetFolder, videos] of byTargetFolder) {
    if (scanToken !== null) assertScanCurrent(scanToken);
    const targetPaths = await prepareCacheFolder(
      targetFolder,
      cacheOptions,
      scanToken !== null ? { publish: false, cacheRoots: scanCacheRoots } : {}
    );
    if (scanToken !== null) assertScanCurrent(scanToken);
    await cacheService.moveVideos(
      parentFolder,
      targetFolder,
      cacheOptions,
      videos.map((video) => videoForDb(video, targetPaths.cacheRootDir)),
      videos.map((video) => video.id),
    );
    movedCount += videos.length;
    await yieldToEventLoop();
  }

  log.info(`[cache] Split ${movedCount} descendant cached video rows out of ${parentFolder}`);
}

// ── Thumbnail path helpers ───────────────────────────────────────────────
// The DB always stores paths relative to cacheRootDir (e.g. 'thumbs/id/thumb_01.jpg').
// The renderer always receives absolute paths. main.js converts at the boundary.

function formatDate(timestampMs) {
  if (!timestampMs) return '--';
  return new Date(timestampMs).toLocaleDateString('nl-NL', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

async function isPathWithinAnyDir(filePath, dirs, trustFollowedLinks = true) {
  for (const dir of dirs) {
    if (await isPathWithinDir(filePath, dir, trustFollowedLinks)) return true;
  }
  return false;
}

/**
 * A video reached through a link must still lead to the file the scan found: a link pointed elsewhere
 * since then would otherwise play or open a file nobody reviewed. Other videos pass unchanged.
 */
async function stillLeadsToScannedFile(filePath) {
  const scannedRealPath = libraryRegistry.scannedRealPathFor(filePath);
  if (!scannedRealPath) return true;
  const realPath = await resolveRealPath(filePath).catch(() => null);
  return realPath !== null && pathKey(realPath) === pathKey(scannedRealPath);
}

async function isValidLoadedPath(filePath) {
  return await isKnownLoadedFilePath({
    filePath,
    knownVideoPaths: { has: libraryRegistry.isKnownPath },
    loadedDirectories: libraryRegistry.loadedRoots(),
    isPathWithinAnyDir,
  }) && stillLeadsToScannedFile(filePath);
}

function assertScanCurrent(token) {
  if (!processingRuns.isScanCurrent(token)) {
    throw new ScanSupersededError();
  }
}

function isKnownVideoRecord(video) {
  return Boolean(video?.path && libraryRegistry.idFor(video.path) === video.id);
}

async function validateCacheSavePayload(dirPath, videos) {
  return filterValidCacheSaveVideos({
    dirPath,
    loadedDirectories: libraryRegistry.loadedRoots(),
    videos,
    isKnownVideoRecord,
    // By path only: these saves write cache rows keyed by a path the session already knows and never
    // touch the file. Resolving the file's real path failed on slow drives while the folder check was
    // reading them, which dropped decisions as "outside the save root".
    isPathWithinDir: async (videoPath, root) => isFolderInsideSync(videoPath, root),
    onReject: (reason, detail) => {
      if (reason === 'unloaded-directory') {
        log.warn('[save-cache] Rejected save for unloaded directory:', detail);
      } else if (reason === 'invalid-id') {
        log.warn(`[save-cache] Rejected video with invalid id: ${detail}`);
      } else if (reason === 'unknown-record') {
        log.warn(`[save-cache] Rejected mismatched or unknown video record: ${detail}`);
      } else if (reason === 'outside-root') {
        log.warn(`[save-cache] Rejected path outside save root: ${detail}`);
      }
    },
  });
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  }

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

function buildReportHtml(videos, dirPaths) {
  const roots = normalizeReportRoots(dirPaths);
  const sortedVideos = [...videos].sort((a, b) => a.filename.localeCompare(b.filename));

  const getRelativeFolder = (videoPath) => {
    const folder = path.dirname(videoPath);
    const root = roots.find((candidate) => {
      const relative = path.relative(candidate, folder);
      return relative === '' || (!!relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    });
    if (!root) return folder;
    const rel = path.relative(root, folder).replace(/\\/g, '/');
    const rootName = roots.length > 1 ? (path.basename(root) || root) : '';
    if (!rel || rel === '.') return rootName ? `${rootName} / Root` : 'Root';
    return rootName ? `${rootName} / ${rel}` : rel;
  };

  const groupByFolder = (items) => {
    const map = new Map();
    for (const video of items) {
      const folder = getRelativeFolder(video.path);
      const group = map.get(folder);
      if (group) {
        group.push(video);
      } else {
        map.set(folder, [video]);
      }
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([folder, folderVideos]) => ({ folder, videos: folderVideos }));
  };

  const groups = {
    keep: sortedVideos.filter((video) => video.status === 'keep'),
    delete: sortedVideos.filter((video) => video.status === 'delete'),
    skipped: sortedVideos.filter((video) => video.status === 'skipped'),
    pending: sortedVideos.filter((video) => video.status === 'pending'),
  };

  const totalSize = sortedVideos.reduce((sum, video) => sum + (video.sizeBytes || 0), 0);
  const keptSize = groups.keep.reduce((sum, video) => sum + (video.sizeBytes || 0), 0);
  const deletedSize = groups.delete.reduce((sum, video) => sum + (video.sizeBytes || 0), 0);
  const skippedSize = groups.skipped.reduce((sum, video) => sum + (video.sizeBytes || 0), 0);
  const pendingSize = groups.pending.reduce((sum, video) => sum + (video.sizeBytes || 0), 0);

  const rowHtml = (video) => `
    <tr>
      <td class="filename" title="${escapeHtml(video.path)}">${escapeHtml(video.filename)}</td>
      <td>${escapeHtml(formatBytes(video.sizeBytes || 0))}</td>
      <td>${escapeHtml(formatDuration(video.durationSecs))}</td>
      <td>${escapeHtml(formatDate(video.metadataDate || video.date))}</td>
      <td><span class="status status-${escapeHtml(video.status)}">${escapeHtml(video.status)}</span></td>
    </tr>`;

  const folderSectionHtml = (folder, items) => `
    <div class="folder-group">
      <h3>${escapeHtml(folder)} <span>(${items.length})</span></h3>
      <table>
        <thead>
          <tr>
            <th>Filename</th>
            <th>Size</th>
            <th>Duration</th>
            <th>Date</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          ${items.length > 0 ? items.map(rowHtml).join('') : '<tr><td colspan="5" class="empty">No videos</td></tr>'}
        </tbody>
      </table>
    </div>`;

  const sectionHtml = (title, items) => {
    const folders = groupByFolder(items);
    return `
    <section class="group">
      <h2>${escapeHtml(title)} <span>(${items.length})</span></h2>
      ${items.length > 0 ? folders.map((folderGroup) => folderSectionHtml(folderGroup.folder, folderGroup.videos)).join('') : '<p class="empty">No videos</p>'}
    </section>`;
  };

  return `<!doctype html>
  <html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>VideoCull Report</title>
    <style>
      :root { color-scheme: dark; }
      body { margin: 0; font-family: Arial, sans-serif; background: #0b0b12; color: #f3f4f6; }
      .wrap { max-width: 1200px; margin: 0 auto; padding: 32px 24px 48px; }
      .hero { display: flex; flex-direction: column; gap: 10px; margin-bottom: 24px; }
      .hero h1 { margin: 0; font-size: 28px; }
      .hero p { margin: 0; color: #a1a1aa; }
      .summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin: 20px 0 28px; }
      .card { background: #141420; border: 1px solid #2a2a3a; border-radius: 14px; padding: 16px; }
      .card .label { color: #9ca3af; font-size: 12px; text-transform: uppercase; letter-spacing: .08em; }
      .card .value { margin-top: 8px; font-size: 20px; font-weight: 700; }
      .group { margin: 24px 0; }
      .group h2 { margin: 0 0 12px; font-size: 18px; }
      .folder-group { margin: 14px 0 20px; }
      .folder-group h3 { margin: 0 0 8px; font-size: 14px; color: #d1d5db; }
      table { width: 100%; border-collapse: collapse; overflow: hidden; border-radius: 14px; }
      thead th { text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: .08em; color: #9ca3af; background: #141420; padding: 12px 14px; border-bottom: 1px solid #2a2a3a; }
      tbody td { padding: 12px 14px; border-bottom: 1px solid #232333; background: #101018; }
      tbody tr:nth-child(even) td { background: #0f0f16; }
      .filename { max-width: 540px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .status { display: inline-flex; align-items: center; padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 700; text-transform: uppercase; }
      .status-keep { background: rgba(0, 250, 154, 0.16); color: #34d399; }
      .status-delete { background: rgba(255, 71, 87, 0.16); color: #fb7185; }
      .status-skipped { background: rgba(245, 158, 11, 0.16); color: #f59e0b; }
      .status-pending { background: rgba(148, 163, 184, 0.16); color: #cbd5e1; }
      .empty { color: #9ca3af; text-align: center; padding: 18px; }
      @media (max-width: 900px) { .summary { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
      @media (max-width: 640px) { .summary { grid-template-columns: 1fr; } tbody td, thead th { padding: 10px 12px; } }
    </style>
  </head>
  <body>
    <div class="wrap">
      <header class="hero">
        <h1>VideoCull Report</h1>
        <p>${escapeHtml(roots.length === 1 ? roots[0] : `${roots.length} folders`)}</p>
        <p>Exported ${escapeHtml(new Date().toLocaleString())}</p>
      </header>

      <section class="summary">
        <div class="card"><div class="label">Total videos</div><div class="value">${sortedVideos.length}</div></div>
        <div class="card"><div class="label">Total size</div><div class="value">${escapeHtml(formatBytes(totalSize))}</div></div>
        <div class="card"><div class="label">Kept size</div><div class="value">${escapeHtml(formatBytes(keptSize))}</div></div>
        <div class="card"><div class="label">Delete size</div><div class="value">${escapeHtml(formatBytes(deletedSize))}</div></div>
        <div class="card"><div class="label">Skipped size</div><div class="value">${escapeHtml(formatBytes(skippedSize))}</div></div>
        <div class="card"><div class="label">Pending size</div><div class="value">${escapeHtml(formatBytes(pendingSize))}</div></div>
      </section>

      ${sectionHtml('Keep', groups.keep)}
      ${sectionHtml('Delete', groups.delete)}
      ${sectionHtml('Skipped', groups.skipped)}
      ${sectionHtml('Pending', groups.pending)}
    </div>
  </body>
  </html>`;
}

// ── IPC Handlers ────────────────────────────────────────────────────────

// 1. Select directory via OS dialog
// Electron 43+ opens dialogs in Downloads without a defaultPath, so remember the last-used folder
// within this session, then fall back to the configured defaultDirectory, active session root, or recent sessions.
let lastPickedDirectory = null;

async function getDirectoryPickerDefaultPath() {
  const config = await readJsonFile(CONFIG_FILE, {});
  const candidates = [];
  if (typeof lastPickedDirectory === 'string' && lastPickedDirectory.trim()) {
    candidates.push(lastPickedDirectory.trim());
  }
  if (typeof config.defaultDirectory === 'string' && config.defaultDirectory.trim()) {
    candidates.push(config.defaultDirectory.trim());
  }
  for (const root of libraryRegistry.loadedRoots()) {
    candidates.push(root);
  }
  if (Array.isArray(config.recentSessions)) {
    for (const session of config.recentSessions) {
      if (Array.isArray(session?.folders)) {
        for (const folder of session.folders) {
          if (typeof folder === 'string') candidates.push(folder);
        }
      }
    }
  }
  if (Array.isArray(config.recentDirectories)) {
    for (const dir of config.recentDirectories) {
      if (typeof dir === 'string') candidates.push(dir);
    }
  }

  const seen = new Set();
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    try {
      if ((await fs.stat(dir)).isDirectory()) return dir;
    } catch {
      // Folder is gone or offline; try the next one.
    }
  }
  return undefined;
}

ipcMain.handle('consume-pending-open-folder', () => {
  rendererReadyForOpenFolder = true;
  const folderPath = pendingOpenFolder;
  pendingOpenFolder = null;
  return folderPath;
});

ipcMain.handle('select-directory', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    defaultPath: await getDirectoryPickerDefaultPath(),
  });
  if (result.canceled || !result.filePaths[0]) return null;
  lastPickedDirectory = result.filePaths[0];
  return result.filePaths[0];
});

// 1b. Validate a drag-dropped path — confirms it exists and is a directory
ipcMain.handle('validate-dropped-path', async (_event, droppedPath) => {
  try {
    const stats = await fs.stat(droppedPath);
    return { valid: true, isDirectory: stats.isDirectory() };
  } catch {
    return { valid: false, isDirectory: false };
  }
});

ipcMain.handle('reset-loaded-directories', async () => {
  processingRuns.invalidateSession();
  const cacheOptions = await getCacheOptions();
  const cacheFolders = await getKnownCacheFolders(Array.from(libraryRegistry.loadedRoots()));
  for (const folderPath of cacheFolders) cacheService.blockFolder(folderPath, cacheOptions);
  await cacheService.beginTransition();
  try {
    currentScanDir = null;
    activeCacheRoots = new Set();
    libraryRegistry.reset();
    clearDuplicateSessionCache();
    return true;
  } finally {
    cacheService.endTransition();
  }
});

// Unloads one of several loaded folders and keeps the others, without a rescan. The renderer calls it
// only while nothing is scanning or processing, after its pending review saves are written.
ipcMain.handle('unload-directory', async (_event, dirPath) => {
  if (typeof dirPath !== 'string' || !libraryRegistry.isLoadedRoot(dirPath) || libraryRegistry.rootCount() < 2) return false;
  // Through links, another loaded folder can reach a video this folder listed first; only a rescan of
  // the remaining folders lists it again, so the renderer falls back to that.
  if (libraryRegistry.hasFollowedLinks()) return false;
  processingRuns.cancelKinds('thumbnails', 'metadata', 'duplicate');
  const cacheOptions = await getCacheOptions();
  // Late writes for the removed folder are refused; scanning it again allows its cache once more.
  for (const folderPath of await getKnownCacheFolders([dirPath])) cacheService.blockFolder(folderPath, cacheOptions);
  libraryRegistry.removeRoot(dirPath);
  if (currentScanDir === dirPath) currentScanDir = libraryRegistry.loadedRoots().values().next().value;
  activeCacheRoots = new Set([...activeCacheRoots].filter((cacheRoot) => !isFolderInsideSync(cacheRoot, dirPath)));
  return true;
});

// The cache worker runs one request at a time; small batches let a decision save in between wait only briefly.
const CACHE_LOAD_BATCH_SIZE = 16;

// Opens a folder from what the cache already knows, before the walk (ADR-0008). Read-only: no folder
// registration or cache writes. Returns no videos when the cache has none; stored followedLinks let
// cache-first loads serve and safely verify linked videos when followLinks is on, and skip them when off.
ipcMain.handle('load-cached-folder', async (_event, dirPath, includeSubfolders, scanOptions = {}) => {
  if (typeof dirPath !== 'string' || !path.isAbsolute(dirPath)) return { videos: [] };
  const mediaMode = scanOptions?.mediaMode === 'videos' || scanOptions?.mediaMode === 'photos'
    ? scanOptions.mediaMode
    : 'both';
  const startedAt = performance.now();
  const sessionToken = processingRuns.beginScan();
  // Do not stall local cache reads on a cold mount's stat; settle reachability at the end with a short cap.
  const reachablePromise = fs.stat(dirPath).then((stats) => stats.isDirectory(), () => false);
  const followLinks = await shouldFollowLinks();
  const cacheOptions = await getCacheOptions();
  const { knownFolders, followedLinks: allStoredLinks } = await getKnownCacheIndex();
  const storedLinks = selectFollowedLinksForFolder(allStoredLinks, dirPath, Boolean(includeSubfolders));
  const isThroughStoredLink = (candidatePath) => resolveRealPathViaLinks(candidatePath, storedLinks) !== candidatePath;
  const folders = knownFolders.filter((folderPath) => (
    (isSameFolderSync(folderPath, dirPath) || (includeSubfolders && isFolderInsideSync(folderPath, dirPath)))
    && (followLinks || !isThroughStoredLink(folderPath))
  ));
  const cacheRoots = new Set();
  const videos = [];
  for (let i = 0; i < folders.length; i += CACHE_LOAD_BATCH_SIZE) {
    if (!processingRuns.isScanCurrent(sessionToken)) return { videos: [] };
    const batch = folders.slice(i, i + CACHE_LOAD_BATCH_SIZE);
    for (const folderPath of batch) cacheService.allowFolder(folderPath, cacheOptions);
    const batchResults = await cacheService.loadVideosBatch(batch, cacheOptions).catch((err) => {
      log.warn('[load-cached-folder] Batch read failed:', err?.message || err);
      return [];
    });
    for (const entry of batchResults) {
      const { folderPath, videos: rows } = entry;
      const { cacheRootDir } = getCachePaths(folderPath, cacheOptions);
      const folderVideos = rows
        .filter((video) => {
          if (!isSameFolderSync(path.dirname(video.path), folderPath)) return false;
          if (!followLinks && isThroughStoredLink(video.path)) return false;
          const isPhoto = video.mediaType === 'photo' || isPhotoFile(video.path);
          if (mediaMode === 'videos' && isPhoto) return false;
          if (mediaMode === 'photos' && !isPhoto) return false;
          return true;
        })
        .map((video) => ({
          ...video,
          thumbnails: video.thumbnails.map((thumb) => thumbAbsolute(thumb, cacheRootDir)),
          // No identity until the walk records the full one: size and modified time alone cannot tell a
          // replacement file from the reviewed one, so delete refuses the video until then.
          fileIdentity: null,
        }));
      if (folderVideos.length > 0) {
        cacheRoots.add(cacheRootDir);
        videos.push(...folderVideos);
      }
    }
  }
  if (!processingRuns.isScanCurrent(sessionToken)) return { videos: [] };
  if (videos.length === 0) return { videos: [] };
  let reachableTimer;
  const reachable = await Promise.race([
    reachablePromise,
    new Promise((resolve) => { reachableTimer = setTimeout(() => resolve(undefined), 150); }),
  ]);
  clearTimeout(reachableTimer);
  currentScanDir = currentScanDir || dirPath;
  libraryRegistry.addRoot(dirPath);
  publishScanCacheRoots(cacheRoots);
  const realPathsByPath = new Map();
  if (followLinks && storedLinks.length > 0) {
    libraryRegistry.recordFollowedLinks(storedLinks);
    for (const video of videos) {
      const realPath = resolveRealPathViaLinks(video.path, storedLinks);
      if (realPath !== video.path) realPathsByPath.set(video.path, realPath);
    }
  }
  // Videos the session already knows keep the identity their walk recorded; the cached one is weaker.
  const sessionVideos = libraryRegistry.recordScanned(videos.filter((video) => !libraryRegistry.isKnownPath(video.path)), realPathsByPath);
  log.info('[load-cached-folder] complete', {
    dirPath,
    folderCount: folders.length,
    videoCount: sessionVideos.length,
    reachable,
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
  });
  return { videos: sessionVideos, reachable };
});

// 2. Scan directory for video files
ipcMain.handle('scan-directory', (_event, dirPath, includeSubfolders, scanOptions = {}) => powerManager.trackWork(async () => {
  const scanToken = processingRuns.beginScan();
  const scanCacheRoots = new Set();
  const mediaMode = scanOptions?.mediaMode === 'videos' || scanOptions?.mediaMode === 'photos'
    ? scanOptions.mediaMode
    : 'both';
  log.info(`[scan-directory] called for: ${dirPath} (mode=${mediaMode})`);
  // Security: Validate dirPath
  try {
    const stats = await fs.stat(dirPath);
    if (!stats.isDirectory()) throw new Error('Not a directory');
  } catch (err) {
    // The renderer matches this message to keep a cache-opened folder's videos as offline (roadmap L.4).
    throw new Error('Invalid directory path');
  }

  const perfRun = perfMetrics.beginRun('scan', {
    dirPath,
    includeSubfolders: Boolean(includeSubfolders),
  });
  const stageTimings = {};
  const recordStageTiming = (name, startedAt, options = {}) => {
    const durationMs = performance.now() - startedAt;
    stageTimings[name] = Math.round(durationMs * 100) / 100;
    perfMetrics.recordRunTiming(perfRun, name, durationMs, options);
  };

  try {
  let stageStartedAt = performance.now();
  const scanDiagnostics = createScanDiagnostics();
  currentScanDiagnostics = scanDiagnostics;
  activeCacheIndexBatch = await createCacheIndexBatch();
  const cacheOptions = await getCacheOptions();
  assertScanCurrent(scanToken);
  const cachePaths = await prepareCacheFolder(dirPath, cacheOptions, { publish: false, cacheRoots: scanCacheRoots });
  assertScanCurrent(scanToken);
  recordStageTiming('prepareCacheFolder', stageStartedAt);

  // Prepare SQLite cache for this directory (creates schema if first time)
  stageStartedAt = performance.now();
  try {
    assertScanCurrent(scanToken);
    await cacheService.migrateJson(dirPath, cacheOptions);
    assertScanCurrent(scanToken);
    await splitDescendantRowsFromParentDb(dirPath, cacheOptions, cachePaths.cacheRootDir, scanToken, scanCacheRoots);
    assertScanCurrent(scanToken);
  } catch (err) {
    if (!isSqliteCorruptionError(err)) throw err;
    await quarantineCorruptCacheDb(dirPath, cacheOptions, err.code || err.message);
    await cacheService.migrateJson(dirPath, cacheOptions);
    assertScanCurrent(scanToken);
  }
  recordStageTiming('openAndRecoverPrimaryCache', stageStartedAt);

  stageStartedAt = performance.now();
  let knownCacheFolders = await getKnownCacheFolders();
  assertScanCurrent(scanToken);
  const parentCacheFolders = knownCacheFolders.filter((folderPath) => isFolderInsideSync(dirPath, folderPath));
  const yieldToEventLoop = createEventLoopYieldController();
  for (const parentFolder of parentCacheFolders) {
    try {
      assertScanCurrent(scanToken);
      const parentPaths = getCachePaths(parentFolder, cacheOptions);
      scanCacheRoots.add(parentPaths.cacheRootDir);
      await splitDescendantRowsFromParentDb(parentFolder, cacheOptions, parentPaths.cacheRootDir, scanToken, scanCacheRoots);
      assertScanCurrent(scanToken);
      await yieldToEventLoop();
    } catch (err) {
      if (err instanceof ScanSupersededError) throw err;
      log.warn(`[scan-directory] Failed to split parent cache for ${parentFolder}:`, err);
    }
  }
  recordStageTiming('splitParentCaches', stageStartedAt, { items: parentCacheFolders.length });

  // Migrate any old .video-cull-thumbs thumbnails into the cache directory.
  // Filesystem-based: checks disk directly, not the DB, so it works even when
  // the DB has no thumbnail records (e.g. first launch after JSON→SQLite migration).
  // Runs once per folder; subsequent scans find nothing to move and are instant.
  stageStartedAt = performance.now();
  const oldThumbBase = path.join(dirPath, THUMB_DIR);
  const oldVideoIds = await fs.readdir(oldThumbBase).catch(() => []);
  assertScanCurrent(scanToken);
  if (oldVideoIds.length > 0) {
    const newThumbRoot = cachePaths.thumbRootDir;
    log.info(`[scan-directory] Migrating ${oldVideoIds.length} thumb dirs from ${oldThumbBase} → ${newThumbRoot}`);
    const BATCH = 10;
    for (let i = 0; i < oldVideoIds.length; i += BATCH) {
      await Promise.all(oldVideoIds.slice(i, i + BATCH).map(async (videoId) => {
        const oldDir = path.join(oldThumbBase, videoId);
        const newDir = path.join(newThumbRoot, videoId);
        try {
          await fs.rename(oldDir, newDir);
        } catch (err) {
          if (err.code === 'EXDEV') {
            // Cross-device move: copy then delete
            try {
              await fs.cp(oldDir, newDir, { recursive: true, force: true });
              await fs.rm(oldDir, { recursive: true, force: true });
            } catch { /* leave in place if copy fails */ }
          }
          // ENOENT = already gone, ignore
        }
      }));
      assertScanCurrent(scanToken);
    }
    // Remove old base dir if now empty
    const remaining = await fs.readdir(oldThumbBase).catch(() => ['x']);
    if (remaining.length === 0) await fs.rmdir(oldThumbBase).catch(() => {});
    log.info('[scan-directory] Thumbnail migration complete');
  }
  recordStageTiming('migrateLegacyThumbs', stageStartedAt, { items: oldVideoIds.length });

  stageStartedAt = performance.now();
  const scanResult = await scanDirectory(dirPath, includeSubfolders, (progress) => {
    if (!processingRuns.isScanCurrent(scanToken)) return;
    perfMetrics.recordRunCounter(perfRun, 'scanProgressEventCount');
    perfMetrics.recordRunCounter(perfRun, 'scanProgressPayloadBytes', measurePayloadBytes(progress));
    sendToRenderer('scan-progress', progress);
  }, {
    includeVisitedDirs: true,
    followLinks: await shouldFollowLinks(),
    mediaMode,
    assertNotCancelled: () => assertScanCurrent(scanToken),
    beforeRead: () => playbackActivity.waitUntilQuiet(getDriveKeyForPath(dirPath), () => assertScanCurrent(scanToken)),
  });
  assertScanCurrent(scanToken);
  const videos = Array.isArray(scanResult) ? scanResult : scanResult.videos;
  const visitedDirs = Array.isArray(scanResult?.visitedDirs) ? scanResult.visitedDirs : [dirPath];
  const scanSummary = Array.isArray(scanResult) ? undefined : scanResult.summary;
  recordStageTiming('scanDirectoryWalk', stageStartedAt, { items: videos.length });
  stageStartedAt = performance.now();
  const cacheReconcileResult = await reconcileScannedVideosByFolder(videos, cacheOptions, {
    scanToken,
    scanCacheRoots,
    visitedFolders: visitedDirs,
    incompleteFolders: scanResult?.incompleteDirs,
    shouldPrune: mediaMode === 'both' && cacheOptions.autoPruneMissingSubfolderCache !== false,
    diagnostics: scanDiagnostics,
  });
  assertScanCurrent(scanToken);
  const merged = cacheReconcileResult.videos;
  recordStageTiming('reconcileScannedFolders', stageStartedAt, {
    items: merged.length,
    prunedVideoCount: cacheReconcileResult.prunedVideoCount,
    prunedFolderCount: cacheReconcileResult.prunedFolderCount,
  });

  stageStartedAt = performance.now();
  const autoPrunedMissingCacheFolders = await pruneMissingDescendantCaches(dirPath, cacheOptions, includeSubfolders, scanResult?.skippedDirs);
  assertScanCurrent(scanToken);
  recordStageTiming('pruneMissingDescendantCaches', stageStartedAt, { items: autoPrunedMissingCacheFolders.length });
  const linkUpdate = updateFollowedLinksForScan(activeCacheIndexBatch.followedLinks, {
    dirPath,
    includeSubfolders: Boolean(includeSubfolders),
    scannedLinks: scanResult?.followedLinks ?? [],
    offlineFolders: scanResult?.skippedDirs ?? [],
  });
  if (linkUpdate.changed) {
    activeCacheIndexBatch.followedLinks = linkUpdate.links;
    activeCacheIndexBatch.indexDirty = true;
  }
  await flushCacheIndexBatch(activeCacheIndexBatch);
  activeCacheIndexBatch = null;

  // Commit loaded-directory globals only after the scan is still current.
  currentScanDir = currentScanDir || dirPath;
  libraryRegistry.addRoot(dirPath);
  publishScanCacheRoots(scanCacheRoots);
  libraryRegistry.replaceFollowedLinks(dirPath, Boolean(includeSubfolders), scanResult?.followedLinks, scanResult?.skippedDirs);

  // A file another loaded folder already reaches (through a link) is listed once; a second
  // entry would be paired with itself as a duplicate, and deleting "the copy" deletes the only one.
  const realPathsByPath = new Map(videos.map((video) => [video.path, video.realPath ?? video.path]));
  const sessionVideos = libraryRegistry.recordScanned(merged, realPathsByPath);
  libraryRegistry.forgetUnlisted(dirPath, Boolean(includeSubfolders), new Set(sessionVideos.map((video) => video.path)), scanResult?.skippedDirs, scanResult?.incompleteDirs);

  const scanSnapshot = perfMetrics.finishRun(perfRun, {
    status: 'ok',
    videoCount: sessionVideos.length,
  });
  logSlowCacheFolderDiagnostics(scanDiagnostics);
  log.info('[scan-directory] complete', {
    dirPath,
    includeSubfolders: Boolean(includeSubfolders),
    videoCount: sessionVideos.length,
    followedLinks: scanResult?.followedLinks?.length ?? 0,
    autoPrunedStaleVideos: cacheReconcileResult.prunedVideoCount,
    autoPrunedStaleFolders: cacheReconcileResult.prunedFolderCount,
    autoPrunedStaleVideoSamples: cacheReconcileResult.prunedVideos
      ?.flatMap((entry) => entry.videos.map((video) => ({ folderPath: entry.folderPath, ...video })))
      .slice(0, 25) ?? [],
    autoPrunedMissingCacheFolders: autoPrunedMissingCacheFolders.length,
    skippedDirectoryCount: scanSummary?.skippedDirectoryCount ?? 0,
    skippedFileCount: scanSummary?.skippedFileCount ?? 0,
    durationMs: Math.round((scanSnapshot?.durationMs ?? 0) * 100) / 100,
    stageTimings,
    cacheDiagnostics: summarizeScanDiagnostics(scanDiagnostics),
    counters: scanSnapshot?.counters ?? {},
  });
  currentScanDiagnostics = null;
  return {
    videos: sessionVideos,
    summary: scanSummary,
    offlineFolders: scanResult?.skippedDirs ?? [],
    incompleteFolders: scanResult?.incompleteDirs ?? [],
  };
  } catch (err) {
    currentScanDiagnostics = null;
    activeCacheIndexBatch = null;
    const scanSnapshot = perfMetrics.finishRun(perfRun, {
      status: err instanceof ScanSupersededError ? 'superseded' : 'error',
      error: err?.message || String(err),
    });
    log.warn('[scan-directory] aborted', {
      dirPath,
      status: err instanceof ScanSupersededError ? 'superseded' : 'error',
      error: err?.message || String(err),
      durationMs: Math.round((scanSnapshot?.durationMs ?? 0) * 100) / 100,
      stageTimings,
    });
    throw err;
  }
}));

// 3. Probe metadata for videos that are missing or stale.
ipcMain.handle('process-metadata', (_event, videos, dirPath, options = {}) => processingRuns.trackWork(() => powerManager.trackWork(async () => {
  if (processingRuns.isShuttingDown()) return false;
  if (!Array.isArray(videos)) {
    log.warn('[process-metadata] videos must be an array, rejecting');
    return false;
  }
  processingRuns.cancelKinds('metadata');

  if (!libraryRegistry.isLoadedRoot(dirPath)) {
    log.warn('[process-metadata] dirPath is not loaded, rejecting');
    return false;
  }

  const safeVideos = videos.filter((v) => {
    if (!v || typeof v !== 'object') {
      log.warn('[process-metadata] Rejected invalid video record');
      return false;
    }
    if (!VALID_VIDEO_ID.test(v.id)) {
      log.warn(`[process-metadata] Rejected video with invalid id: ${v.id}`);
      return false;
    }
    if (!isKnownVideoRecord(v)) {
      log.warn(`[process-metadata] Rejected mismatched or unknown video record: ${v.path}`);
      return false;
    }
    return true;
  });

  const cacheOptions = await getCacheOptions();
  const retryAfterMs = 24 * 60 * 60 * 1000;
  const recentFailures = new Set();
  if (!options?.force) {
    for (const [folderPath, folderVideos] of groupVideosByFolder(safeVideos)) {
      const ids = folderVideos.map((video) => video.id);
      const failureIds = await cacheService.loadRecentMetadataFailureIds(folderPath, cacheOptions, ids, retryAfterMs);
      for (const id of failureIds) recentFailures.add(id);
    }
  }

  const videosToProcess = safeVideos.filter((video) => !recentFailures.has(video.id));
  const videoById = new Map(videosToProcess.map((video) => [video.id, video]));
  log.info('[process-metadata] prepared', {
    requested: Array.isArray(videos) ? videos.length : 0,
    safe: safeVideos.length,
    queued: videosToProcess.length,
    skippedRecentFailures: recentFailures.size,
    force: Boolean(options?.force),
  });
  let config = {};
  try {
    const data = await fs.readFile(path.join(app.getPath('userData'), CONFIG_FILE), 'utf8');
    config = JSON.parse(data);
  } catch (e) {
    // Defaults are fine
  }

  let readyBatch = [];
  let lastProgress = null;
  const pendingMetadataSuccesses = new Map();
  const pendingMetadataFailures = new Map();
  const metadataFlushPromisesByFolder = new Map();
  let metadataFlushAllPromise = null;
  const METADATA_DB_BATCH_SIZE = 64;

  const appendPendingFolderWrite = (map, folderPath, entry) => {
    const queue = map.get(folderPath) ?? new Map();
    queue.set(entry.videoId, entry);
    map.set(folderPath, queue);
  };

  const deletePendingFolderWrite = (map, folderPath, videoId) => {
    const queue = map.get(folderPath);
    if (!queue) return;
    queue.delete(videoId);
    if (queue.size === 0) map.delete(folderPath);
  };

  const takePendingFolderWrites = (map, folderPath) => {
    const queue = map.get(folderPath);
    if (!queue || queue.size === 0) return [];
    map.delete(folderPath);
    return Array.from(queue.values());
  };

  const writeMetadataFolderBatch = async (folderPath, successes, failures) => {
    if (successes.length === 0 && failures.length === 0) return;

    try {
      await cacheService.saveMetadata(folderPath, cacheOptions, successes, failures);
    } catch (err) {
      if (!isSqliteCorruptionError(err)) throw err;
      await quarantineCorruptCacheDb(folderPath, cacheOptions, err.code || err.message);
      await cacheService.saveMetadata(folderPath, cacheOptions, successes, failures);
    }
  };

  const flushMetadataFolderWrites = async (folderPath) => {
    const queuedPromise = metadataFlushPromisesByFolder.get(folderPath);
    if (queuedPromise) return queuedPromise;

    const flushPromise = (async () => {
      while (true) {
        const successes = takePendingFolderWrites(pendingMetadataSuccesses, folderPath);
        const failures = takePendingFolderWrites(pendingMetadataFailures, folderPath);
        if (successes.length === 0 && failures.length === 0) return;
        await writeMetadataFolderBatch(folderPath, successes, failures);
      }
    })().finally(() => {
      metadataFlushPromisesByFolder.delete(folderPath);
    });

    metadataFlushPromisesByFolder.set(folderPath, flushPromise);
    return flushPromise;
  };

  const flushAllMetadataWrites = () => {
    if (metadataFlushAllPromise) return metadataFlushAllPromise;

    metadataFlushAllPromise = (async () => {
      while (true) {
        const folderPaths = new Set([
          ...pendingMetadataSuccesses.keys(),
          ...pendingMetadataFailures.keys(),
          ...metadataFlushPromisesByFolder.keys(),
        ]);
        if (folderPaths.size === 0) return;
        await mapWithConcurrency(
          Array.from(folderPaths),
          METADATA_FLUSH_CONCURRENCY,
          (folderPath) => flushMetadataFolderWrites(folderPath)
        );
      }
    })().finally(() => {
      metadataFlushAllPromise = null;
    });
    return metadataFlushAllPromise;
  };

  const flushBatch = () => {
    void flushAllMetadataWrites();
    if (!canSendToRenderer()) return;
    if (readyBatch.length > 0) {
      const batch = readyBatch;
      readyBatch = [];
      sendToRenderer('metadata-ready-batch', batch);
    }
    if (lastProgress) {
      const progress = lastProgress;
      lastProgress = null;
      sendToRenderer('metadata-progress', progress);
    }
  };

  const batchInterval = setInterval(flushBatch, 250);
  activeBatchIntervals.add(batchInterval);
  let saved = 0;
  let failed = 0;
  const failureExamples = [];

  const pipelineRun = processingRuns.register({
    kind: 'metadata',
    cancel: cancelMetadata,
    skipFiles: skipMetadataFiles,
    isFileActive: isMetadataFileActive,
  });
  try {
    await processMetadata(videosToProcess, config, (progress) => {
      lastProgress = progress;
    }, async (videoId, result) => {
      const video = videoById.get(videoId);
      if (!video) return;
      const metadataUpdate = {
        videoId,
        durationSecs: result.durationSecs,
        metadataDate: result.creationTime,
        videoCodec: result.videoCodec,
        audioCodec: result.audioCodec,
        videoBitrate: result.videoBitrate,
        audioBitrate: result.audioBitrate,
        totalBitrate: result.totalBitrate,
        containerFormat: result.containerFormat,
        width: result.width,
        height: result.height,
        fps: result.fps,
        metadataVersion: result.metadataVersion,
        metadataCheckedAt: result.metadataCheckedAt,
        metadataFailedAt: null,
        metadataFailureReason: null,
      };
      const videoFolder = getVideoFolderPath(video);
      saved++;
      deletePendingFolderWrite(pendingMetadataFailures, videoFolder, videoId);
      appendPendingFolderWrite(pendingMetadataSuccesses, videoFolder, metadataUpdate);
      if ((pendingMetadataSuccesses.get(videoFolder)?.size ?? 0) >= METADATA_DB_BATCH_SIZE) {
        await flushMetadataFolderWrites(videoFolder);
      }
      readyBatch.push(metadataUpdate);
    }, async (videoId, err) => {
      const video = videoById.get(videoId);
      if (!video) return;
      const reason = summarizeMediaProbeError(err);
      const videoFolder = getVideoFolderPath(video);
      failed++;
      deletePendingFolderWrite(pendingMetadataSuccesses, videoFolder, videoId);
      if (await shouldRememberMediaProbeFailure(err, videoFolder)) {
        appendPendingFolderWrite(pendingMetadataFailures, videoFolder, { videoId, reason });
        if ((pendingMetadataFailures.get(videoFolder)?.size ?? 0) >= METADATA_DB_BATCH_SIZE) {
          await flushMetadataFolderWrites(videoFolder);
        }
        // The renderer skips frame extraction for this video; a timed-out one still gets its attempt.
        readyBatch.push({ videoId, metadataFailedAt: Date.now(), metadataFailureReason: reason });
      }
      if (failureExamples.length < 8) {
        failureExamples.push({
          filename: video.filename,
          path: video.path,
          error: reason,
        });
      }
    });
  } finally {
    clearInterval(batchInterval);
    activeBatchIntervals.delete(batchInterval);
    pipelineRun.finish();
    await flushAllMetadataWrites();
    if (!processingRuns.isShuttingDown()) flushBatch();
  }
  log.info('[process-metadata] complete', {
    queued: videosToProcess.length,
    saved,
    failed,
    failureExamples,
  });

  return true;
})));

// 4. Generate thumbnails for videos that don't have them
// One generation at a time. A new request cancels the running one but starts only after it has saved what it
// finished: its cleanup of unfinished rebuild folders would otherwise delete frames still being committed.
const thumbnailRuns = createKeyedOperationQueue();

ipcMain.on('prioritize-work', (_event, videoIds) => {
  if (Array.isArray(videoIds)) {
    prioritizeActiveWork(videoIds);
  }
});

ipcMain.handle('generate-thumbnails', (_event, videos, dirPath, options = {}) => processingRuns.trackWork(() => powerManager.trackWork(() => {
  processingRuns.cancelKinds('thumbnails');
  return thumbnailRuns.run('thumbnails', () => generateThumbnailsRun(videos, dirPath, options));
})));

async function generateThumbnailsRun(videos, dirPath, options) {
  if (processingRuns.isShuttingDown()) return false;
  if (!Array.isArray(videos)) {
    log.warn('[generate-thumbnails] videos must be an array, rejecting');
    return false;
  }
  // Cancel any in-progress generation before starting a new one
  processingRuns.cancelKinds('thumbnails');

  // Security: validate that dirPath is one of the loaded scan directories
  if (!libraryRegistry.isLoadedRoot(dirPath)) {
    log.warn('[generate-thumbnails] dirPath is not loaded, rejecting');
    return false;
  }

  // Security: filter out any video with an invalid id or a path not in the known set
  const safeVideos = videos.filter((v) => {
    if (!v || typeof v !== 'object') {
      log.warn('[generate-thumbnails] Rejected invalid video record');
      return false;
    }
    if (!VALID_VIDEO_ID.test(v.id)) {
      log.warn(`[generate-thumbnails] Rejected video with invalid id: ${v.id}`);
      return false;
    }
    if (!isKnownVideoRecord(v)) {
      log.warn(`[generate-thumbnails] Rejected mismatched or unknown video record: ${v.path}`);
      return false;
    }
    return true;
  });

  // Thumbnails are written to each video's owning cache directory, not the scan root.
  const cacheOptions = await getCacheOptions();
  const thumbRootByFolder = new Map();
  const cacheRootByFolder = new Map();
  for (const video of safeVideos) {
    const videoFolder = getVideoFolderPath(video);
    if (thumbRootByFolder.has(videoFolder)) continue;
    const videoCachePaths = await prepareCacheFolder(videoFolder, cacheOptions);
    thumbRootByFolder.set(videoFolder, videoCachePaths.thumbRootDir);
    cacheRootByFolder.set(videoFolder, videoCachePaths.cacheRootDir);
  }
  // A crash between generating and committing leaves rebuild folders no row points at. A cache that does
  // not load is skipped, as every folder would look unreferenced.
  for (const [folderPath, thumbRoot] of thumbRootByFolder) {
    try {
      const names = await fs.readdir(thumbRoot).catch(() => []);
      if (!names.some((name) => name.includes('.gen-'))) continue;
      const rows = await cacheService.loadVideos(folderPath, cacheOptions);
      const live = new Set(rows.flatMap((row) => row.thumbnails.map((thumb) => path.basename(path.dirname(thumb)))));
      await removeUnreferencedGenDirs(thumbRoot, live);
    } catch (err) {
      log.warn(`[generate-thumbnails] Skipped cleanup of unfinished thumbnail rebuilds in ${folderPath}:`, err);
    }
  }

  let config = {};
  try {
    const data = await fs.readFile(path.join(app.getPath('userData'), CONFIG_FILE), 'utf8');
    config = JSON.parse(data);
  } catch (e) {
    // Defaults are fine
  }
  const targetThumbCount = Math.max(1, Number(config.thumbsPerVideo) || 6);
  const skipIntroSecs = config.skipIntroDelaySecs !== undefined ? Number(config.skipIntroDelaySecs) : 3;
  const singleThumbnailBelowSecs = resolveSingleThumbnailCutoff(config.singleThumbnailBelowSecs);
  const expectedThumbCount = (video) => expectedThumbnailCount(video.durationSecs, targetThumbCount, skipIntroSecs, singleThumbnailBelowSecs, video.path);

  const forceRegenerate = Boolean(options?.force);
  const needThumbs = forceRegenerate
    ? safeVideos
    : safeVideos.filter((v) => (
      !v.thumbnails ||
      thumbnailSetIncomplete(v.thumbnails.length, expectedThumbCount(v))
    ));

  let readyBatch = [];
  let lastProgress = null;
  const videoById = new Map(safeVideos.map((video) => [video.id, video]));
  const pendingThumbnailWrites = new Map();
  const thumbnailFlushPromisesByFolder = new Map();
  let thumbnailFlushAllPromise = null;
  let thumbnailPersistenceFailed = false;
  const THUMBNAIL_DB_BATCH_SIZE = 64;

  const takePendingThumbnailWrites = (folderPath) => {
    const queued = pendingThumbnailWrites.get(folderPath);
    if (!queued || queued.size === 0) return [];
    pendingThumbnailWrites.delete(folderPath);
    return Array.from(queued.values());
  };

  const writeThumbnailFolderBatch = async (folderPath, updates) => {
    if (updates.length === 0) return;
    try {
      await cacheService.saveThumbnails(folderPath, cacheOptions, updates);
    } catch (err) {
      if (!isSqliteCorruptionError(err)) throw err;
      await quarantineCorruptCacheDb(folderPath, cacheOptions, err.code || err.message);
      await cacheService.saveThumbnails(folderPath, cacheOptions, updates);
    }
    // Only after the commit is awaited: the rows now point at the rebuilt folder, so the old one can go.
    await Promise.all(updates.filter((update) => update.replacedDir).map((update) => (
      fs.rm(update.replacedDir, { recursive: true, force: true }).catch(() => {})
    )));
  };

  const flushThumbnailFolderWrites = (folderPath) => {
    const queuedPromise = thumbnailFlushPromisesByFolder.get(folderPath);
    if (queuedPromise) return queuedPromise;
    const promise = (async () => {
      while (true) {
        const updates = takePendingThumbnailWrites(folderPath);
        if (updates.length === 0) return;
        await writeThumbnailFolderBatch(folderPath, updates);
      }
    })().catch((err) => {
      thumbnailPersistenceFailed = true;
      log.error(`[generate-thumbnails] Failed to persist thumbnail batch for ${folderPath}:`, err);
    }).finally(() => {
      thumbnailFlushPromisesByFolder.delete(folderPath);
    });
    thumbnailFlushPromisesByFolder.set(folderPath, promise);
    return promise;
  };

  const flushAllThumbnailWrites = () => {
    if (thumbnailFlushAllPromise) return thumbnailFlushAllPromise;
    thumbnailFlushAllPromise = (async () => {
      while (true) {
        const folderPaths = new Set([
          ...pendingThumbnailWrites.keys(),
          ...thumbnailFlushPromisesByFolder.keys(),
        ]);
        if (folderPaths.size === 0) return;
        await mapWithConcurrency(
          Array.from(folderPaths),
          METADATA_FLUSH_CONCURRENCY,
          (folderPath) => flushThumbnailFolderWrites(folderPath),
        );
      }
    })().finally(() => {
      thumbnailFlushAllPromise = null;
    });
    return thumbnailFlushAllPromise;
  };
  
  const flushBatch = () => {
    void flushAllThumbnailWrites();
    if (!canSendToRenderer()) return;
    if (readyBatch.length > 0) {
      const batch = readyBatch;
      readyBatch = [];
      sendToRenderer('thumb-ready-batch', batch);
    }
    if (lastProgress) {
      const progress = lastProgress;
      lastProgress = null;
      sendToRenderer('thumb-progress', progress);
    }
  };

  const batchInterval = setInterval(flushBatch, 250);
  activeBatchIntervals.add(batchInterval);

  const pipelineRun = processingRuns.register({
    kind: 'thumbnails',
    cancel: cancelThumbnails,
    skipFiles: skipThumbnailFiles,
    isFileActive: isThumbnailFileActive,
  });
  const probeMetadataIfMissing = Boolean(options?.probeMetadataIfMissing);
  try {
    await processVideos(needThumbs, (video) => thumbRootByFolder.get(getVideoFolderPath(video)), config, (progress) => {
      lastProgress = progress;
    }, (videoId, thumbnails, durationSecs, creationTime, videoCodec, audioCodec, videoBitrate, audioBitrate, totalBitrate, containerFormat, width, height, fps, metadataProbeSucceeded, frameInfo) => {
      const checkedAt = metadataProbeSucceeded ? Date.now() : undefined;
      const video = videoById.get(videoId);
      if (video) {
        const folderPath = getVideoFolderPath(video);
        const cacheRoot = cacheRootByFolder.get(folderPath);
        const folderUpdates = pendingThumbnailWrites.get(folderPath) ?? new Map();
        folderUpdates.set(videoId, {
          videoId,
          thumbnails: thumbnails.map((thumb) => thumbRelative(thumb, cacheRoot)),
          thumbSeekSecs: frameInfo?.thumbSeekSecs,
          thumbGeneration: frameInfo?.thumbGeneration,
          replacedDir: frameInfo?.replacedDir,
          durationSecs,
          metadataDate: creationTime,
          videoCodec,
          audioCodec,
          videoBitrate,
          audioBitrate,
          totalBitrate,
          containerFormat,
          width,
          height,
          fps,
          compatible: detectCompatibility(containerFormat, videoCodec, video.path),
          ...(metadataProbeSucceeded ? {
            metadataCheckedAt: checkedAt,
            metadataVersion: METADATA_SCHEMA_VERSION,
            metadataFailedAt: null,
            metadataFailureReason: null,
          } : {}),
        });
        pendingThumbnailWrites.set(folderPath, folderUpdates);
        if (folderUpdates.size >= THUMBNAIL_DB_BATCH_SIZE) void flushThumbnailFolderWrites(folderPath);
      }
      readyBatch.push({
        videoId,
        thumbnails,
        thumbSeekSecs: frameInfo?.thumbSeekSecs,
        thumbGeneration: frameInfo?.thumbGeneration,
        durationSecs,
        metadataDate: creationTime,
        videoCodec,
        audioCodec,
        videoBitrate,
        audioBitrate,
        totalBitrate,
        containerFormat,
        width,
        height,
        fps,
        ...(metadataProbeSucceeded ? {
          metadataCheckedAt: checkedAt,
          metadataVersion: METADATA_SCHEMA_VERSION,
          metadataFailedAt: null,
          metadataFailureReason: null,
        } : {}),
      });
      if (frameInfo?.wasPrioritized && canSendToRenderer()) {
        const batch = readyBatch;
        readyBatch = [];
        sendToRenderer('thumb-ready-batch', batch);
      }
    }, { forceRegenerate, probeMetadataIfMissing });
  } finally {
    clearInterval(batchInterval);
    activeBatchIntervals.delete(batchInterval);
    pipelineRun.finish();
    await flushAllThumbnailWrites();
    if (!processingRuns.isShuttingDown()) flushBatch();
  }

  if (thumbnailPersistenceFailed) {
    sendToRenderer('app-notification', {
      title: 'Some thumbnails were not saved',
      detail: 'Generated thumbnails remain visible, but some may need to be regenerated after restarting.',
      kind: 'warning',
      dedupeKey: 'thumbnail-persistence-failed',
    });
  }
  return !thumbnailPersistenceFailed;
}

/** The renderer's videos that may be compared: scanned, inside the session, each file once. */
async function comparableVideos(videos, context = 'find-duplicates') {
  const result = await selectComparableVideos({
    videos,
    loadedRoots: libraryRegistry.loadedRoots(),
    isKnownVideoRecord,
    scannedRealPathFor: libraryRegistry.scannedRealPathFor,
    stillLeadsToScannedFile,
  });
  if (result.rejectedCount > 0) {
    log.warn(`[${context}] Comparable videos rejected`, {
      input: result.inputCount,
      accepted: result.videos.length,
      loadedRoots: libraryRegistry.rootCount(),
      knownPaths: libraryRegistry.knownPathCount(),
      dropped: result.counts,
      samples: result.samples,
    });
  }
  return result;
}

ipcMain.handle('find-duplicates', (_event, videos, options = {}) => powerManager.trackWork(async () => {
  processingRuns.cancelKinds('duplicate');
  if (!Array.isArray(videos) || libraryRegistry.rootCount() === 0) {
    return { status: 'error', error: 'No loaded videos to compare.' };
  }

  const { videos: safeVideos, inputCount, rejectedCount, counts } = await comparableVideos(videos, 'find-duplicates');
  if (safeVideos.length < 2) {
    if (inputCount >= 2 && rejectedCount > 0) {
      return { status: 'error', error: buildComparableVideosRejectionError(inputCount, safeVideos.length, counts) };
    }
    return { status: 'ok', groups: [], videos: [], stats: { groupCount: 0, duplicateVideoCount: 0, exactGroupCount: 0, similarityGroupCount: 0 } };
  }

  const cacheOptions = await getCacheOptions();
  const appConfig = await readJsonFile(CONFIG_FILE, {});
  const settings = {
    ...appConfig.duplicates,
    ...(options?.settings ?? options ?? {}),
  };
  const duplicateConcurrency = getConcurrentLimit(appConfig);
  const duplicateExecutionOptions = {
    cpuThreadsLimited: appConfig.cpuThreadsLimited,
  };
  const perfRun = perfMetrics.beginRun('duplicate', {
    videoCount: safeVideos.length,
    sampleCount: settings.sampleCount,
    comparisonMode: settings.comparisonMode,
    maxConcurrency: duplicateConcurrency,
  });
  const run = createDuplicateRun();
  const runHandle = processingRuns.register({ kind: 'duplicate', cancel: () => run.cancel() });
  try {
    const result = await findDuplicates({
      videos: safeVideos,
      settings,
      cacheAccess: cacheService,
      cacheOptions,
      maxConcurrency: duplicateConcurrency,
      executionOptions: duplicateExecutionOptions,
      run,
      sendProgress: (payload) => sendToRenderer('duplicate-progress', payload),
      // "Check remaining near misses": no limit on how many videos get a burst this run.
      checkAllNearMisses: options?.checkAllNearMisses === true,
    });
    runHandle.finish();
    sendToRenderer('duplicate-progress', { stage: 'Done', current: result.stats.duplicateVideoCount, total: result.stats.duplicateVideoCount });
    perfMetrics.finishRun(perfRun, {
      status: 'ok',
      groupCount: result.stats.groupCount,
      duplicateVideoCount: result.stats.duplicateVideoCount,
    });
    return { status: 'ok', ...result };
  } catch (err) {
    runHandle.finish();
    if (err instanceof DuplicateCancelledError || run.cancelled) {
      sendToRenderer('duplicate-progress', { stage: 'Cancelled', current: 0, total: 0 });
      perfMetrics.finishRun(perfRun, { status: 'cancelled' });
      return { status: 'cancelled' };
    }
    log.warn('[find-duplicates] Failed:', err);
    sendToRenderer('duplicate-progress', { stage: 'Error', current: 0, total: 0, message: err.message });
    perfMetrics.finishRun(perfRun, {
      status: 'error',
      error: err?.message || String(err),
    });
    return { status: 'error', error: err.message || String(err) };
  }
}));

const PAIR_KEY_PATTERN = /^[0-9a-f]{16}\|[0-9a-f]{16}$/;
const MAX_SKIPPED_PAIRS = 1_000_000;

// Shares the duplicate run's slot, progress channel and cancel action: starting one stops the other.
ipcMain.handle('find-partial-clips', (_event, videos, options = {}) => powerManager.trackWork(async () => {
  processingRuns.cancelKinds('duplicate');
  if (!Array.isArray(videos) || libraryRegistry.rootCount() === 0) {
    return { status: 'error', error: 'No loaded videos to compare.' };
  }
  const { videos: safeVideos, inputCount, rejectedCount, counts } = await comparableVideos(videos, 'find-partial-clips');
  if (safeVideos.length < 2) {
    if (inputCount >= 2 && rejectedCount > 0) {
      return { status: 'error', error: buildComparableVideosRejectionError(inputCount, safeVideos.length, counts) };
    }
    return { status: 'ok', clips: [], stats: null };
  }

  const cacheOptions = await getCacheOptions();
  const appConfig = await readJsonFile(CONFIG_FILE, {});
  const settings = normalizeDuplicateSettings({ ...appConfig.duplicates, ...(options?.settings ?? {}) });
  const skipPairKeys = skipPairKeysFor([], settings.ignoredDuplicatePairs);
  // The shown groups' pairs are skipped only when those groups were found under these matching
  // settings; groups from other settings are replaced by this search and must not hide its pairs.
  const groupsMatchSettings = options?.skipPairsSettingsKey === getDuplicateResultsSettingsKey(settings);
  const requestedSkips = groupsMatchSettings && Array.isArray(options?.skipPairKeys) ? options.skipPairKeys.slice(0, MAX_SKIPPED_PAIRS) : [];
  for (const key of requestedSkips) if (typeof key === 'string' && PAIR_KEY_PATTERN.test(key)) skipPairKeys.add(key);

  const run = createDuplicateRun();
  const runHandle = processingRuns.register({ kind: 'duplicate', cancel: () => run.cancel() });
  try {
    const result = await findPartialClips({
      videos: safeVideos,
      settings,
      skipPairKeys,
      cacheAccess: cacheService,
      cacheOptions,
      pictureChecks: getPictureCheckStore(),
      maxConcurrency: getConcurrentLimit(appConfig),
      executionOptions: { cpuThreadsLimited: appConfig.cpuThreadsLimited },
      run,
      sendProgress: (payload) => sendToRenderer('duplicate-progress', payload),
    });
    runHandle.finish();
    sendToRenderer('duplicate-progress', { stage: 'Done', current: result.clips.length, total: result.clips.length });
    log.info('[find-partial-clips] Done', result.stats);
    return { status: 'ok', settingsKey: getDuplicateResultsSettingsKey(settings), ...result };
  } catch (err) {
    runHandle.finish();
    if (err instanceof DuplicateCancelledError || run.cancelled) {
      sendToRenderer('duplicate-progress', { stage: 'Cancelled', current: 0, total: 0 });
      return { status: 'cancelled' };
    }
    log.warn('[find-partial-clips] Failed:', err);
    sendToRenderer('duplicate-progress', { stage: 'Error', current: 0, total: 0, message: err.message });
    return { status: 'error', error: err.message || String(err) };
  }
}));

ipcMain.handle('cancel-duplicate-detection', async () => {
  if (!processingRuns.cancelKinds('duplicate')) return false;
  sendToRenderer('duplicate-progress', { stage: 'Cancelled', current: 0, total: 0 });
  return true;
});

let shootGroupingController = null;
let activeShootModelDownloadAbort = null;

function getShootGroupingController() {
  shootGroupingController ??= createShootGroupingController({
    userDataDir: app.getPath('userData'),
    getNativeImage: () => nativeImage,
    getFfmpegPath: () => ffmpegPath,
  });
  return shootGroupingController;
}

ipcMain.handle('get-shoot-model-status', async (_event, hybridModels, useGpuAcceleration = false) => {
  const models = await getAllShootModelStatuses(app.getPath('userData'), { hybridModels, useGpuAcceleration });
  const primary = models.find((m) => m.available) || models[0];
  const embeddingCache = getShootGroupingController().getEmbeddingCacheStats();
  return {
    ...primary,
    available: models.some((m) => m.available),
    models,
    embeddingCache,
  };
});

ipcMain.handle('clear-shoot-embedding-cache', async () => {
  try {
    const removed = getShootGroupingController().clearEmbeddingCache();
    const embeddingCache = getShootGroupingController().getEmbeddingCacheStats();
    return { status: 'ok', removed, embeddingCache };
  } catch (err) {
    log.warn('[clear-shoot-embedding-cache] Failed:', err);
    return { status: 'error', removed: 0, embeddingCache: { count: 0, sizeBytes: 0 }, error: err?.message || String(err) };
  }
});

ipcMain.handle('download-shoot-model', (_event, modelId, hybridModels, useGpuAcceleration = false) => powerManager.trackWork(async () => {
  if (activeShootModelDownloadAbort) {
    activeShootModelDownloadAbort.abort();
    activeShootModelDownloadAbort = null;
  }
  const abortController = new AbortController();
  activeShootModelDownloadAbort = abortController;
  const isHybrid = isHybridShootModelId(modelId);
  const spec = isHybrid ? null : getShootModelSpec(modelId);
  const targetId = isHybrid ? modelId : spec.id;
  const precisionSuffix = useGpuAcceleration ? ' (FP16 GPU)' : '';
  const displayLabel = isHybrid ? `Hybrid vision models${precisionSuffix}` : `${spec.shortLabel}${precisionSuffix}`;
  try {
    sendToRenderer('shoot-grouping-progress', {
      phase: 'downloading',
      current: 0,
      total: 100,
      percent: 0,
      message: `Downloading ${displayLabel}...`,
    });
    const status = await downloadShootModel(app.getPath('userData'), {
      modelId: targetId,
      hybridModels,
      useGpuAcceleration,
      signal: abortController.signal,
      onProgress: ({ downloadedBytes, totalBytes, percent, componentLabel }) => {
        sendToRenderer('shoot-grouping-progress', {
          phase: 'downloading',
          current: downloadedBytes,
          total: totalBytes,
          percent,
          message: `Downloading ${componentLabel ? `${componentLabel}${precisionSuffix}` : displayLabel} (${percent}%)...`,
        });
      },
    });
    if (activeShootModelDownloadAbort === abortController) activeShootModelDownloadAbort = null;
    const models = await getAllShootModelStatuses(app.getPath('userData'), { hybridModels, useGpuAcceleration });
    return { status: 'ok', model: { ...status, models } };
  } catch (err) {
    if (activeShootModelDownloadAbort === abortController) activeShootModelDownloadAbort = null;
    const cancelled = abortController.signal.aborted || err?.message === 'Download cancelled';
    if (cancelled) return { status: 'cancelled' };
    log.warn('[download-shoot-model] Failed:', err);
    return { status: 'error', error: err?.message || String(err) };
  }
}));

ipcMain.handle('delete-shoot-model', async (_event, modelId, hybridModels, options = {}) => {
  try {
    const precision = options?.precision || 'all';
    const useGpuAcceleration = Boolean(options?.useGpuAcceleration);
    const deleted = await deleteShootModel(app.getPath('userData'), modelId, { precision });
    const models = await getAllShootModelStatuses(app.getPath('userData'), { hybridModels, useGpuAcceleration });
    return { status: 'ok', deleted, models };
  } catch (err) {
    log.warn('[delete-shoot-model] Failed:', err);
    return { status: 'error', deleted: false, error: err?.message || String(err) };
  }
});

ipcMain.handle('group-photo-shoots', (_event, photos, options = {}) => powerManager.trackWork(async () => {
  if (!Array.isArray(photos) || libraryRegistry.rootCount() === 0) {
    return { status: 'error', error: 'No loaded photos to group.' };
  }
  const { videos: safeCandidates } = await comparableVideos(photos, 'group-photo-shoots');
  const safePhotos = safeCandidates.filter((item) => isPhotoFile(item.path));
  if (safePhotos.length < 2) {
    const models = await getAllShootModelStatuses(app.getPath('userData'));
    return {
      status: 'ok',
      groups: [],
      ungroupedIds: safePhotos.map((p) => p.id),
      usedAiModel: false,
      activeModelId: 'color-exif-v1',
      modelAvailable: models.some((m) => m.available),
      models,
      threshold: 0,
      stats: { totalPhotos: safePhotos.length, cachedCount: 0, computedCount: 0, durationMs: 0 },
    };
  }
  try {
    return await getShootGroupingController().groupPhotoShoots(safePhotos, options, {
      onProgress: (payload) => sendToRenderer('shoot-grouping-progress', payload),
    });
  } catch (err) {
    if (err instanceof ShootGroupingCancelledError) {
      return { status: 'cancelled' };
    }
    log.warn('[group-photo-shoots] Failed:', err);
    return { status: 'error', error: err?.message || String(err) };
  }
}));

ipcMain.handle('recluster-photo-shoots', async (_event, tightness) => {
  return getShootGroupingController().reclusterPhotoShoots(tightness);
});

ipcMain.handle('cancel-shoot-grouping', async () => {
  let cancelled = false;
  if (activeShootModelDownloadAbort) {
    activeShootModelDownloadAbort.abort();
    activeShootModelDownloadAbort = null;
    cancelled = true;
  }
  if (shootGroupingController?.cancelActive()) {
    cancelled = true;
  }
  return cancelled;
});

ipcMain.handle('get-performance-stats', async () => {
  return perfMetrics.getSnapshot();
});

ipcMain.handle('get-idle-diagnostics', async () => {
  return collectIdleDiagnostics();
});

ipcMain.handle('reset-performance-stats', async () => {
  perfMetrics.reset();
  return true;
});

ipcMain.on('renderer-error', (_event, payload = {}) => {
  const safePayload = {
    kind: String(payload.kind || 'error').slice(0, 80),
    message: String(payload.message || '').slice(0, 1000),
    stack: payload.stack ? String(payload.stack).slice(0, 4000) : null,
    componentStack: payload.componentStack ? String(payload.componentStack).slice(0, 4000) : null,
    source: payload.source ? String(payload.source).slice(0, 500) : null,
    lineno: Number.isFinite(payload.lineno) ? payload.lineno : null,
    colno: Number.isFinite(payload.colno) ? payload.colno : null,
  };
  log.error('[renderer-error]', safePayload);
});

// 4. Cancel running thumbnail generation
ipcMain.handle('cancel-generation', async () => {
  cancelProcessing();
  return true;
});

ipcMain.handle('get-processing-pause-state', async () => processingPause.getState());

ipcMain.handle('set-processing-paused', async (_event, paused) => (
  paused ? processingPause.pause() : processingPause.resume()
));

// 5. Save cache
ipcMain.handle('save-cache', async (event, dirPath, videos) => {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    const safeVideos = await validateCacheSavePayload(dirPath, videos);
    if (safeVideos.length === 0) return false;
    const cacheOptions = await getCacheOptions();
    await saveVideosByParentFolder(safeVideos, cacheOptions);
    return true;
  } catch (err) {
    log.error('[save-cache] Error saving cache:', err);
    return false;
  }
});

ipcMain.handle('save-review-state', (_event, dirPath, updates) => {
  return processingRuns.trackProducer(async () => {
    if (!dirPath || typeof dirPath !== 'string') return false;
    try {
      const safeUpdates = await validateCacheSavePayload(dirPath, updates);
      const normalizedUpdates = safeUpdates.flatMap((update) => {
        const changes = normalizeReviewStateChanges(update.changes);
        if (!changes) {
          log.warn(`[save-review-state] Rejected invalid changes for video ${update.id}`);
          return [];
        }
        return [{ id: update.id, path: update.path, changes }];
      });
      if (normalizedUpdates.length === 0) return false;
      const cacheOptions = await getCacheOptions();
      await saveReviewStateByParentFolder(normalizedUpdates, cacheOptions);
      return true;
    } catch (err) {
      log.error('[save-review-state] Error saving cache:', err);
      return false;
    }
  });
});

// Part of the scan pipeline (between scanning and metadata), so it counts as processing: a chosen
// sleep or shutdown must wait for it, and quitting drains it before the cache closes.
ipcMain.handle('save-cache-atomic', (_event, dirPath, videos) => {
  return processingRuns.trackProducer(() => powerManager.trackWork(async () => {
    if (!dirPath || typeof dirPath !== 'string') return false;
    try {
      const safeVideos = await validateCacheSavePayload(dirPath, videos);
      if (safeVideos.length === 0) return false;
      const cacheOptions = await getCacheOptions();
      if (safeVideos.length > ATOMIC_SAVE_SYNC_LIMIT) {
        log.warn(`[save-cache-atomic] ${safeVideos.length} videos exceeds sync transaction limit; using chunked save to keep UI responsive.`);
      }
      await saveVideosByParentFolder(safeVideos, cacheOptions, { atomic: true });
      return true;
    } catch (err) {
      log.error('[save-cache-atomic] Error saving cache:', err);
      return false;
    }
  }));
});

let duplicateResultsStore = null;

function getDuplicateResultsStore() {
  // Created on first use: the profile decides the data folder only after start-up.
  duplicateResultsStore ??= createDuplicateResultsStore({ rootDir: app.getPath('userData'), writeJsonFile });
  return duplicateResultsStore;
}

let pictureCheckStore = null;
function getPictureCheckStore() {
  pictureCheckStore ??= createPictureCheckStore({
    rootDir: app.getPath('userData'),
    writeJsonFile,
    onError: (error) => log.warn('[find-partial-clips] Picture checks not kept:', error?.message || error),
  });
  return pictureCheckStore;
}

/** A session as the renderer names it, accepted only for folders that are loaded now. */
function validDuplicateResultsSession(session) {
  if (!session || typeof session !== 'object') return null;
  const { folders, includeSubfolders, scope } = session;
  if (!Array.isArray(folders) || folders.length === 0) return null;
  if (!folders.every((folder) => typeof folder === 'string' && libraryRegistry.isLoadedRoot(folder))) return null;
  if (typeof includeSubfolders !== 'boolean' || (scope !== 'all' && scope !== 'filtered')) return null;
  return { folders: [...folders], includeSubfolders, scope };
}

ipcMain.handle('save-duplicate-results', async (_event, session, results) => {
  const validSession = validDuplicateResultsSession(session);
  if (!validSession) return false;
  try {
    return await getDuplicateResultsStore().save(validSession, results);
  } catch (error) {
    log.warn('[duplicate-results] Could not save:', error?.message || error);
    return false;
  }
});

ipcMain.handle('load-duplicate-results', async (_event, session) => {
  const validSession = validDuplicateResultsSession(session);
  if (!validSession) return { status: 'none' };
  try {
    const results = await getDuplicateResultsStore().load(validSession);
    if (!results) return { status: 'none' };
    const appConfig = await readJsonFile(CONFIG_FILE, {});
    if (results.settingsKey !== getDuplicateResultsSettingsKey(appConfig.duplicates ?? {})) {
      // A matching setting or the engine changed since: these pairs might no longer match.
      await getDuplicateResultsStore().remove(validSession);
      return { status: 'outdated' };
    }
    return { status: 'ok', results };
  } catch (error) {
    log.warn('[duplicate-results] Could not load:', error?.message || error);
    return { status: 'none' };
  }
});

ipcMain.handle('clear-duplicate-results', async (_event, session) => {
  const validSession = validDuplicateResultsSession(session);
  if (!validSession) return false;
  await getDuplicateResultsStore().remove(validSession).catch(() => {});
  return true;
});

ipcMain.handle('clear-cache', async (event, dirPath) => {
  log.warn(`[clear-cache] called for: ${dirPath}`);
  log.warn(`[clear-cache] stack:\n${new Error().stack}`);
  if (!dirPath || typeof dirPath !== 'string') return false;

  // Security: only allow clearing the cache of the currently scanned directory
  if (!libraryRegistry.isLoadedRoot(dirPath)) {
    log.warn('[clear-cache] dirPath is not loaded, rejecting');
    return false;
  }

  processingRuns.invalidateSession();
  clearDuplicateSessionCache();
  await getDuplicateResultsStore().removeFolders([...libraryRegistry.loadedRoots()]).catch((error) => log.warn('[clear-cache] Could not clear duplicate results:', error?.message || error));
  await getPictureCheckStore().clear().catch((error) => log.warn('[clear-cache] Could not clear picture checks:', error?.message || error));
  try {
    getShootGroupingController().pruneFolder(dirPath);
  } catch (error) {
    log.warn('[clear-cache] Could not prune shoot embeddings:', error?.message || error);
  }

  const cacheOptions = await getCacheOptions();
  const knownCacheFolders = await getKnownCacheFolders();
  const cacheFoldersToClear = Array.from(new Set([
    dirPath,
    ...knownCacheFolders.filter((folderPath) => isFolderInsideSync(folderPath, dirPath)),
  ]));
  for (const folderPath of cacheFoldersToClear) cacheService.blockFolder(folderPath, cacheOptions);
  await cacheService.beginTransition();
  try {
    for (const folderPath of cacheFoldersToClear) {
      const cachePaths = getCachePaths(folderPath, cacheOptions);
      await cacheService.deleteDb(folderPath, cacheOptions);
      await fs.rm(cachePaths.thumbRootDir, { recursive: true, force: true }).catch(() => {});
    }

    // Also clean up any legacy .video-cull-thumbs in the video folder
    const legacyThumbDir = path.join(dirPath, THUMB_DIR);
    await fs.rm(legacyThumbDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});

    return true;
  } catch (err) {
    log.error('[clear-cache] Error clearing thumbs:', err);
    return false;
  } finally {
    cacheService.endTransition();
  }
});

// 6. Delete to the OS Trash first; permanent fallback requires renderer review.
const fileOpsDelete = createFileOpsDelete({
  libraryRegistry,
  fs,
  shell,
  cacheService,
  getCacheOptions,
  getCachePaths,
  mapWithConcurrency,
  cacheIoConcurrency: CACHE_IO_CONCURRENCY,
  shouldRemoveEmptyFoldersAfterDelete,
  removeEmptyDeletedVideoFolders,
  isPathWithinAnyDir,
  filterLoadedDeletionPaths,
  checkFileIdentityAtPath,
  isValidLoadedPath,
  forgetDuplicateVideos,
  processingRuns,
  log,
  onDeletedPaths: (deletedPaths) => {
    try { getShootGroupingController().pruneFilePaths(deletedPaths); } catch { /* ignore */ }
  },
});

ipcMain.handle('batch-delete', (_event, filePaths) => fileOpsDelete.batchDelete(filePaths));

ipcMain.handle('permanently-delete', (_event, filePaths) => fileOpsDelete.permanentlyDelete(filePaths));

const movedVideoRecordsByDestPath = new Map();

async function moveFileAcrossDevices(sourcePath, destPath) {
  try {
    await fs.rename(sourcePath, destPath);
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    await fs.copyFile(sourcePath, destPath, require('fs').constants.COPYFILE_EXCL);
    await fs.unlink(sourcePath);
  }
}

/**
 * Resolves destination path for Move/Copy, optionally preserving relative subfolder structure
 * under the file's loaded root directory.
 * @param {string} filePath
 * @param {string} resolvedTargetFolder
 * @param {boolean} preserveSubfolders
 * @returns {string}
 */
function resolveTransferDestPath(filePath, resolvedTargetFolder, preserveSubfolders) {
  if (!preserveSubfolders) {
    return path.join(resolvedTargetFolder, path.basename(filePath));
  }
  const fileDir = path.dirname(path.resolve(filePath));
  let bestRel = '';
  for (const root of libraryRegistry.loadedRoots()) {
    const resolvedRoot = path.resolve(root);
    const rel = path.relative(resolvedRoot, fileDir);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      if (!bestRel || rel.length < bestRel.length) bestRel = rel;
    }
  }
  return bestRel
    ? path.join(resolvedTargetFolder, bestRel, path.basename(filePath))
    : path.join(resolvedTargetFolder, path.basename(filePath));
}

ipcMain.handle('move-videos-to-folder', async (_event, filePaths, targetFolder, options = {}) => {
  const preserveSubfolders = Boolean(options?.preserveSubfolders);
  const results = [];
  if (!targetFolder || typeof targetFolder !== 'string' || !targetFolder.trim()) {
    return (Array.isArray(filePaths) ? filePaths : []).map((filePath) => ({
      path: String(filePath || ''),
      success: false,
      error: 'No destination folder specified.',
    }));
  }
  const resolvedTargetFolder = path.resolve(targetFolder.trim());
  try {
    await fs.mkdir(resolvedTargetFolder, { recursive: true });
  } catch (err) {
    return (Array.isArray(filePaths) ? filePaths : []).map((filePath) => ({
      path: String(filePath || ''),
      success: false,
      error: `Cannot create destination folder: ${err?.message || String(err)}`,
    }));
  }

  const validPaths = await filterLoadedDeletionPaths({
    filePaths,
    isValidLoadedPath,
    onReject: (filePath) => {
      log.warn(`[move-videos-to-folder] Rejected path outside loaded directory: ${filePath}`);
      results.push({ path: filePath, success: false, error: 'Path is outside the loaded directory scope.' });
    },
  });

  for (const filePath of validPaths) {
    const realPath = libraryRegistry.scannedRealPathFor(filePath) ?? filePath;
    const expectedIdentity = libraryRegistry.identityFor(filePath);
    const identityMatches = await matchesFileIdentityAtPath({
      filePath: realPath,
      expectedIdentity,
      statPath: fs.stat,
    });
    if (!identityMatches) {
      results.push({
        path: filePath,
        success: false,
        error: 'File changed since it was scanned. Scan again before moving.',
      });
      continue;
    }

    const destPath = resolveTransferDestPath(filePath, resolvedTargetFolder, preserveSubfolders);
    if (preserveSubfolders) {
      await fs.mkdir(path.dirname(destPath), { recursive: true });
    }
    if (path.resolve(destPath) === path.resolve(realPath)) {
      results.push({
        path: filePath,
        newPath: destPath,
        newId: libraryRegistry.idFor(filePath) ?? null,
        success: true,
      });
      continue;
    }

    if (await pathExists(destPath)) {
      results.push({
        path: filePath,
        success: false,
        error: 'A file with that name already exists in the destination folder.',
      });
      continue;
    }

    try {
      await moveFileAcrossDevices(realPath, destPath);
      const destStat = await fs.stat(destPath);
      const destIdentity = createFileIdentity(destStat);
      const oldVideoId = libraryRegistry.idFor(filePath) ?? makeVideoId(filePath, destStat.size);
      const newVideoId = makeVideoId(destPath, destStat.size);

      movedVideoRecordsByDestPath.set(destPath, {
        fromPath: filePath,
        fromRealPath: realPath,
        toPath: destPath,
        oldVideoId,
        newVideoId,
        identity: destIdentity,
      });

      libraryRegistry.forget(filePath);
      try {
        getShootGroupingController().pruneVideoIds([oldVideoId]);
      } catch {
        // ignore embedding prune error
      }

      if (await isPathWithinAnyDir(destPath, libraryRegistry.loadedRoots())) {
        libraryRegistry.recordScanned(
          [{ path: destPath, id: newVideoId, fileIdentity: destIdentity }],
          new Map([[destPath, destPath]]),
        );
      }

      results.push({
        path: filePath,
        newPath: destPath,
        newId: newVideoId,
        success: true,
      });
    } catch (err) {
      results.push({
        path: filePath,
        success: false,
        error: err?.message || String(err),
      });
    }
  }

  return results;
});

ipcMain.handle('copy-videos-to-folder', async (_event, filePaths, targetFolder, options = {}) => {
  const preserveSubfolders = Boolean(options?.preserveSubfolders);
  const results = [];
  if (!targetFolder || typeof targetFolder !== 'string' || !targetFolder.trim()) {
    return (Array.isArray(filePaths) ? filePaths : []).map((filePath) => ({
      path: String(filePath || ''),
      success: false,
      error: 'No destination folder specified.',
    }));
  }
  const resolvedTargetFolder = path.resolve(targetFolder.trim());
  try {
    await fs.mkdir(resolvedTargetFolder, { recursive: true });
  } catch (err) {
    return (Array.isArray(filePaths) ? filePaths : []).map((filePath) => ({
      path: String(filePath || ''),
      success: false,
      error: `Cannot create destination folder: ${err?.message || String(err)}`,
    }));
  }

  const validPaths = await filterLoadedDeletionPaths({
    filePaths,
    isValidLoadedPath,
    onReject: (filePath) => {
      log.warn(`[copy-videos-to-folder] Rejected path outside loaded directory: ${filePath}`);
      results.push({ path: filePath, success: false, error: 'Path is outside the loaded directory scope.' });
    },
  });

  for (const filePath of validPaths) {
    const realPath = libraryRegistry.scannedRealPathFor(filePath) ?? filePath;
    const expectedIdentity = libraryRegistry.identityFor(filePath);
    const identityMatches = await matchesFileIdentityAtPath({
      filePath: realPath,
      expectedIdentity,
      statPath: fs.stat,
    });
    if (!identityMatches) {
      results.push({
        path: filePath,
        success: false,
        error: 'File changed since it was scanned. Scan again before copying.',
      });
      continue;
    }

    const destPath = resolveTransferDestPath(filePath, resolvedTargetFolder, preserveSubfolders);
    if (preserveSubfolders) {
      await fs.mkdir(path.dirname(destPath), { recursive: true });
    }
    if (path.resolve(destPath) === path.resolve(realPath)) {
      results.push({
        path: filePath,
        success: false,
        error: 'Source and destination paths are the same.',
      });
      continue;
    }

    if (await pathExists(destPath)) {
      results.push({
        path: filePath,
        success: false,
        error: 'A file with that name already exists in the destination folder.',
      });
      continue;
    }

    try {
      await fs.copyFile(realPath, destPath);
      results.push({
        path: filePath,
        newPath: destPath,
        success: true,
      });
    } catch (err) {
      results.push({
        path: filePath,
        success: false,
        error: err?.message || String(err),
      });
    }
  }

  return results;
});

ipcMain.handle('restore-moved-videos', async (_event, moves) => {
  const results = [];
  for (const move of Array.isArray(moves) ? moves : []) {
    const fromPath = typeof move?.fromPath === 'string' ? move.fromPath : '';
    const toPath = typeof move?.toPath === 'string' ? move.toPath : '';
    const record = movedVideoRecordsByDestPath.get(toPath);
    if (!fromPath || !toPath || !record || record.fromPath !== fromPath) {
      results.push({ path: toPath, fromPath, success: false, error: 'Move record is no longer available.' });
      continue;
    }

    const identityMatches = await matchesFileIdentityAtPath({
      filePath: toPath,
      expectedIdentity: record.identity,
      statPath: fs.stat,
    });
    if (!identityMatches) {
      results.push({ path: toPath, fromPath, success: false, error: 'Moved file changed on disk and cannot be restored automatically.' });
      continue;
    }

    if (await pathExists(record.fromRealPath)) {
      results.push({ path: toPath, fromPath, success: false, error: 'A file already exists at the original location.' });
      continue;
    }

    try {
      await fs.mkdir(path.dirname(record.fromRealPath), { recursive: true });
      await moveFileAcrossDevices(toPath, record.fromRealPath);
      const restoredStat = await fs.stat(record.fromRealPath);
      const restoredIdentity = createFileIdentity(restoredStat);

      movedVideoRecordsByDestPath.delete(toPath);
      libraryRegistry.forget(toPath);

      libraryRegistry.recordScanned(
        [{ path: fromPath, id: record.oldVideoId, fileIdentity: restoredIdentity }],
        new Map([[fromPath, record.fromRealPath]]),
      );

      results.push({ path: toPath, fromPath, success: true });
    } catch (err) {
      results.push({ path: toPath, fromPath, success: false, error: err?.message || String(err) });
    }
  }
  return results;
});

ipcMain.handle('export-report', async (_event, videos, dirPaths) => {
  const roots = normalizeReportRoots(dirPaths);
  if (roots.length === 0 || !Array.isArray(videos) || videos.length === 0) return 'error';

  const defaultFileName = `videocull-report-${new Date().toISOString().slice(0, 10)}.html`;
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Export VideoCull Report',
    defaultPath: path.join(app.getPath('documents'), defaultFileName),
    filters: [{ name: 'HTML', extensions: ['html'] }],
    properties: ['createDirectory'],
  });

  if (result.canceled || !result.filePath) return 'cancelled';

  try {
    const html = buildReportHtml(videos, roots);
    await fs.writeFile(result.filePath, html, 'utf8');
    return 'saved';
  } catch (err) {
    log.error('[export-report] Error writing report:', err);
    return 'error';
  }
});

ipcMain.handle('choose-report-scope', async () => {
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'Export Report',
    message: 'What do you want to export?',
    detail: 'Choose whether to export all loaded videos or only the current filtered selection.',
    buttons: ['All videos', 'Filtered selection', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });

  if (result.response === 0) return 'all';
  if (result.response === 1) return 'filtered';
  return null;
});

ipcMain.handle('validate-cache-location', async (_event, dirPath, expectedDriveKey = null) => {
  if (!dirPath || typeof dirPath !== 'string') {
    return { ok: false, error: 'No folder selected.' };
  }
  if (expectedDriveKey && getDriveKeyForPath(dirPath) !== String(expectedDriveKey).toUpperCase()) {
    return { ok: false, error: `Pick a folder on ${expectedDriveKey}.` };
  }
  return testWritableDirectory(dirPath);
});

ipcMain.handle('rename-video-file', async (_event, filePath, newNameInput) => {
  if (!filePath || typeof filePath !== 'string' || !await isValidLoadedPath(filePath)) {
    return { ok: false, error: 'File is outside the loaded directory scope.' };
  }
  const rawName = typeof newNameInput === 'string' ? newNameInput.trim() : '';
  if (!rawName || rawName === '.' || rawName === '..' || /[<>:"/\\|?*\x00-\x1F]/.test(rawName)) {
    return { ok: false, error: 'Invalid filename. Avoid slashes or reserved characters.' };
  }

  const parsed = path.parse(filePath);
  const origExt = parsed.ext;
  const finalFilename = origExt && rawName.toLowerCase().endsWith(origExt.toLowerCase())
    ? rawName
    : `${rawName}${origExt}`;
  const newPath = path.join(parsed.dir, finalFilename);

  if (path.resolve(newPath) === path.resolve(filePath)) {
    return { ok: true, oldPath: filePath, newPath: filePath, newFilename: parsed.base, newId: libraryRegistry.idFor(filePath) };
  }

  const isCaseOnlyRename = newPath.toLowerCase() === filePath.toLowerCase();
  if (!isCaseOnlyRename && require('fs').existsSync(newPath)) {
    return { ok: false, error: `A file named "${finalFilename}" already exists in this folder.` };
  }

  try {
    await fs.rename(filePath, newPath);
    const stat = await fs.stat(newPath);
    const newId = makeVideoId(newPath, stat.size);
    const fileIdentity = {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
    libraryRegistry.forget(filePath);
    libraryRegistry.forget(newPath);
    libraryRegistry.recordScanned([{ id: newId, path: newPath, fileIdentity }], new Map());
    return {
      ok: true,
      oldPath: filePath,
      newPath,
      newFilename: finalFilename,
      newId,
    };
  } catch (err) {
    log.error('[rename-video-file] Failed:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

const { planBatchRename, executeBatchRename } = require('./batch-rename');

ipcMain.handle('batch-rename-files', async (_event, items) => {
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: true, renamed: [], conflicts: [] };
  }
  for (const item of items) {
    if (!item?.oldPath || typeof item.oldPath !== 'string' || !await isValidLoadedPath(item.oldPath)) {
      return {
        ok: false,
        renamed: [],
        conflicts: [],
        error: 'One or more files are outside the loaded directory scope.',
      };
    }
  }

  const planResult = planBatchRename(items);
  if (!planResult.ok) {
    return {
      ok: false,
      renamed: [],
      conflicts: planResult.conflicts,
      error: planResult.conflicts[0]?.reason || 'One or more filenames have conflicts.',
    };
  }

  const execResult = await executeBatchRename(planResult.plans, {
    makeIdFn: makeVideoId,
  });
  if (!execResult.ok) {
    log.error('[batch-rename-files] Failed:', execResult.error);
    return {
      ok: false,
      renamed: [],
      conflicts: [],
      error: execResult.error || 'Batch rename failed.',
      rolledBack: execResult.rolledBack,
    };
  }

  for (const item of execResult.renamed) {
    libraryRegistry.forget(item.oldPath);
    libraryRegistry.forget(item.newPath);
    libraryRegistry.recordScanned([{
      id: item.newId,
      path: item.newPath,
      fileIdentity: item.fileIdentity,
    }], new Map());
  }

  return {
    ok: true,
    renamed: execResult.renamed.map(({ oldPath, newPath, newFilename, newId }) => ({
      oldPath,
      newPath,
      newFilename,
      newId,
    })),
    conflicts: [],
  };
});

ipcMain.handle('rename-folder', async (_event, folderPath, newFolderNameInput, affectedItems = []) => {
  const loadedRoots = Array.from(libraryRegistry.loadedRoots());
  if (!folderPath || typeof folderPath !== 'string' || !await isPathWithinAnyDir(folderPath, loadedRoots)) {
    return { ok: false, error: 'Folder is outside the loaded directory scope.' };
  }
  if (loadedRoots.some((root) => pathKey(root) === pathKey(folderPath))) {
    return { ok: false, error: 'Cannot rename a loaded root folder directly.' };
  }

  const rawName = typeof newFolderNameInput === 'string' ? newFolderNameInput.trim() : '';
  if (!rawName || rawName === '.' || rawName === '..' || /[<>:"/\\|?*\x00-\x1F]/.test(rawName)) {
    return { ok: false, error: 'Invalid folder name. Avoid slashes or reserved characters.' };
  }

  const parentDir = path.dirname(folderPath);
  const newFolderPath = path.join(parentDir, rawName);
  if (path.resolve(newFolderPath) === path.resolve(folderPath)) {
    return { ok: true, oldFolderPath: folderPath, newFolderPath: folderPath, newFolderName: path.basename(folderPath), migratedItems: [] };
  }

  const isCaseOnlyRename = pathKey(newFolderPath) === pathKey(folderPath);
  if (!isCaseOnlyRename && require('fs').existsSync(newFolderPath)) {
    return { ok: false, error: `A folder named "${rawName}" already exists here.` };
  }

  try {
    if (isCaseOnlyRename) {
      const tempPath = path.join(parentDir, `.__vc_fren_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
      await fs.rename(folderPath, tempPath);
      await fs.rename(tempPath, newFolderPath);
    } else {
      await fs.rename(folderPath, newFolderPath);
    }

    const cacheOptions = await getCacheOptions();
    const migratedItems = [];
    const itemsList = Array.isArray(affectedItems) ? affectedItems : [];
    const oldPrefix = folderPath.endsWith(path.sep) ? folderPath : `${folderPath}${path.sep}`;

    for (const item of itemsList) {
      if (!item?.path || typeof item.path !== 'string') continue;
      if (!item.path.toLowerCase().startsWith(oldPrefix.toLowerCase())) continue;
      const rel = item.path.slice(folderPath.length);
      const newPath = `${newFolderPath}${rel}`;
      const newId = makeVideoId(newPath, Number(item.sizeBytes) || 0);
      const newItemFolder = path.dirname(newPath);

      // Migrate local cached thumbnail directory (SSD rename, zero SMB traffic!)
      let migratedThumbs = [];
      if (Array.isArray(item.thumbnails) && item.thumbnails.length > 0 && typeof item.thumbnails[0] === 'string') {
        const oldThumbDir = path.dirname(item.thumbnails[0]);
        const { thumbRootDir } = getCachePaths(newItemFolder, cacheOptions);
        const newThumbDir = path.join(thumbRootDir, newId);
        try {
          if (require('fs').existsSync(oldThumbDir)) {
            await fs.mkdir(thumbRootDir, { recursive: true });
            if (path.resolve(oldThumbDir) !== path.resolve(newThumbDir)) {
              if (require('fs').existsSync(newThumbDir)) {
                await fs.rm(newThumbDir, { recursive: true, force: true }).catch(() => {});
              }
              await fs.rename(oldThumbDir, newThumbDir);
            }
            migratedThumbs = item.thumbnails.map((t) => path.join(newThumbDir, path.basename(t)));
          }
        } catch (thumbErr) {
          log.warn(`[rename-folder] Could not migrate thumb dir ${oldThumbDir} -> ${newThumbDir}:`, thumbErr);
          migratedThumbs = [];
        }
      }

      const prevIdentity = libraryRegistry.identityFor(item.path) ?? null;
      libraryRegistry.forget(item.path);
      libraryRegistry.forget(newPath);
      libraryRegistry.recordScanned([{
        id: newId,
        path: newPath,
        fileIdentity: prevIdentity,
      }], new Map());

      migratedItems.push({
        oldId: item.id,
        newId,
        oldPath: item.path,
        newPath,
        thumbnails: migratedThumbs,
      });
    }

    return {
      ok: true,
      oldFolderPath: folderPath,
      newFolderPath,
      newFolderName: rawName,
      migratedItems,
    };
  } catch (err) {
    log.error('[rename-folder] Failed:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle('get-auto-concurrency', async (_event, settingsOverride) => {
  const config = settingsOverride && typeof settingsOverride === 'object'
    ? settingsOverride
    : await readJsonFile(CONFIG_FILE, {});
  return getConcurrentLimit({ ...config, maxConcurrent: 'auto' });
});


ipcMain.handle('confirm-distributed-mode', async () => {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Distributed mode is not recommended',
    message: 'Are you sure you want to use Distributed cache mode?',
    detail: 'Cache is stored in a hidden .videocull folder inside each video folder. Switching back to Centralised or Per-drive later may be impossible without losing cache data if the tracking index is missing or a drive is disconnected.',
    buttons: ['I understand, use Distributed', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  return response === 0;
});

ipcMain.handle('confirm-thumbnail-rebuild', async (_event, fromCount, toCount, videoCount) => {
  const from = Number.isFinite(Number(fromCount)) ? Number(fromCount) : 0;
  const to = Number.isFinite(Number(toCount)) ? Number(toCount) : 0;
  const count = Number.isFinite(Number(videoCount)) ? Math.max(0, Number(videoCount)) : 0;
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Thumbnail count changed',
    message: 'Increasing thumbnails per video will rebuild affected thumbnails on the next scan.',
    detail: `Changed from ${from} to ${to} frames. ${count} loaded video${count === 1 ? '' : 's'} already have thumbnails. Video files are not modified.`,
    buttons: ['Save preference', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  return response === 0;
});

// Persist the new cache location in main, before old caches are removed, so a crash or a failed
// renderer settings write cannot leave settings pointing at a location that was just emptied.
async function commitCacheLocationSettings(newSettings) {
  // Re-read: the copy can take long enough for other settings (e.g. recent folders) to change meanwhile.
  await writeJsonFile(CONFIG_FILE, {
    ...await readJsonFile(CONFIG_FILE, {}),
    cacheLocation: newSettings.cacheLocation,
    centralCachePath: newSettings.centralCachePath,
    perDriveCachePaths: newSettings.perDriveCachePaths,
  });
}

ipcMain.handle('migrate-cache-settings', async (_event, _oldSettings, newSettings) => {
  const persistedSettings = await readJsonFile(CONFIG_FILE, {});
  if (!cacheRelevantSettingsChanged(persistedSettings, newSettings)) {
    return { status: 'unchanged', migrated: 0, errors: [] };
  }

  const knownFolders = await getKnownCacheFolders(Array.from(libraryRegistry.loadedRoots()));
  if (knownFolders.length === 0) {
    return { status: 'no-cache', migrated: 0, errors: [] };
  }

  const fromOptions = normalizeCacheSettings(persistedSettings);
  const toOptions = normalizeCacheSettings(newSettings);
  const targetRoots = new Set(knownFolders.map((folderPath) => cache.resolveCachePaths(folderPath, toOptions).cacheRootDir));

  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'Cache storage changed',
    message: 'How should VideoCull handle existing cache data?',
    detail: `${knownFolders.length} known folder cache${knownFolders.length === 1 ? '' : 's'} can be moved to the new location. Choose Start fresh to discard cache and regenerate thumbnails/metadata next scan.`,
    buttons: ['Migrate existing cache', 'Start fresh', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });

  if (response === 2) {
    return { status: 'cancelled', migrated: 0, errors: [] };
  }

  processingRuns.invalidateSession();
  clearDuplicateSessionCache();
  for (const folderPath of knownFolders) cacheService.blockFolder(folderPath, fromOptions);
  let transitionStarted = false;
  let switchedLocation = false;
  try {
    await cacheService.beginTransition();
    transitionStarted = true;

    for (const targetRoot of targetRoots) {
      const writable = await testWritableDirectory(targetRoot);
      if (!writable.ok) {
        return { status: 'error', migrated: 0, errors: [`Cannot write to ${targetRoot}: ${writable.error}`] };
      }
    }

    if (response === 1) {
      await commitCacheLocationSettings(newSettings);
      for (const folderPath of knownFolders) {
        const fromPaths = cache.resolveCachePaths(folderPath, fromOptions);
        await cacheService.deleteDb(folderPath, fromOptions);
        await fs.rm(fromPaths.thumbRootDir, { recursive: true, force: true });
      }
      if (toOptions.mode === 'distributed') {
        await writeJsonFile(DISTRIBUTED_INDEX_FILE, { knownDistributedPaths: knownFolders });
      } else {
        await writeJsonFile(DISTRIBUTED_INDEX_FILE, { knownDistributedPaths: [] });
      }
      await writeJsonFile(CACHE_INDEX_FILE, { knownFolders });
      switchedLocation = true;
      return { status: 'fresh', migrated: 0, errors: [] };
    }

    const moves = knownFolders.flatMap((folderPath) => (
      getCacheMigrationMoves(folderPath, fromOptions, toOptions)
    ));
    const { promoted } = await migrateCacheMoves(moves, {
      beforeSourceCleanup: async () => {
        if (toOptions.mode === 'distributed') {
          await writeJsonFile(DISTRIBUTED_INDEX_FILE, { knownDistributedPaths: knownFolders });
        } else {
          await writeJsonFile(DISTRIBUTED_INDEX_FILE, { knownDistributedPaths: [] });
        }
        const existingIndex = await readJsonFile(CACHE_INDEX_FILE, { knownFolders: [] });
        await writeJsonFile(CACHE_INDEX_FILE, { ...existingIndex, knownFolders });
        await commitCacheLocationSettings(newSettings);
      },
      onCleanupError: (error, move) => {
        log.warn(`[cache] Migrated cache copied but source cleanup failed for ${move.source}:`, error);
      },
    });

    switchedLocation = true;
    return {
      status: 'migrated',
      migrated: new Set(promoted.map((move) => move.folderPath)).size,
      errors: [],
    };
  } catch (error) {
    log.error('[cache] Cache settings migration failed:', error);
    return { status: 'error', migrated: 0, errors: [error?.message || String(error)] };
  } finally {
    if (transitionStarted) cacheService.endTransition();
    // Settings still point at the old location, so its caches must stay writable.
    if (!switchedLocation) {
      for (const folderPath of knownFolders) cacheService.allowFolder(folderPath, fromOptions);
    }
  }
});


// 8. Open video in default system player
let wasFullscreenBeforePhoto = false;
let photoFullscreenActive = false;
let photoFullscreenRevealTimer = null;
let photoFullscreenNudgeWindow = null;

function cleanupPhotoFullscreenNudge() {
  if (photoFullscreenRevealTimer) {
    clearTimeout(photoFullscreenRevealTimer);
    photoFullscreenRevealTimer = null;
  }
  if (photoFullscreenNudgeWindow && !photoFullscreenNudgeWindow.isDestroyed()) {
    photoFullscreenNudgeWindow.destroy();
  }
  photoFullscreenNudgeWindow = null;
}

ipcMain.handle('set-photo-fullscreen', async (_event, enabled) => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const wantFullscreen = Boolean(enabled);
  const isMac = process.platform === 'darwin';

  cleanupPhotoFullscreenNudge();

  const refocusWindow = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.focus();
  };

  // Work around Electron/macOS bug #54816: exiting setSimpleFullScreen while the cursor
  // is over the window mutates NSWindowStyleMaskTitled and breaks AppKit's NSTrackingArea,
  // freezing mousemove/:hover until the cursor leaves and re-enters the window.
  // Briefly placing a transparent, hit-testable (opacity 0.01) helper window over mainWindow
  // on exit cycles mouseExited/resignKeyWindow -> mouseEntered/becomeKeyWindow without
  // hiding mainWindow, flashing the desktop, or showing a black backing frame.
  const exitMacSimpleFullScreen = () => {
    mainWindow.setSimpleFullScreen(false);
    photoFullscreenRevealTimer = setTimeout(() => {
      photoFullscreenRevealTimer = null;
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const bounds = mainWindow.getBounds();
      const nudge = new BrowserWindow({
        x: bounds.x,
        y: bounds.y,
        width: Math.max(4, bounds.width),
        height: Math.max(4, bounds.height),
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        opacity: 0.01,
        show: true,
      });
      // Forward rapid keypresses (e.g. fast double-Esc) that land during the 25ms handoff.
      nudge.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown' || !mainWindow || mainWindow.isDestroyed()) return;
        event.preventDefault();
        mainWindow.webContents.sendInputEvent({ type: 'keyDown', keyCode: input.key });
      });
      photoFullscreenNudgeWindow = nudge;
      photoFullscreenRevealTimer = setTimeout(() => {
        photoFullscreenRevealTimer = null;
        if (!nudge.isDestroyed()) nudge.destroy();
        if (photoFullscreenNudgeWindow === nudge) photoFullscreenNudgeWindow = null;
        refocusWindow();
      }, 25);
    }, 20);
  };

  if (wantFullscreen) {
    if (!photoFullscreenActive) {
      wasFullscreenBeforePhoto = isMac
        ? (mainWindow.isSimpleFullScreen() || mainWindow.isFullScreen())
        : mainWindow.isFullScreen();
      photoFullscreenActive = true;
    }
    if (!wasFullscreenBeforePhoto) {
      if (isMac) mainWindow.setSimpleFullScreen(true);
      else mainWindow.setFullScreen(true);
    }
    refocusWindow();
    setImmediate(refocusWindow);
    setTimeout(refocusWindow, 60);
    setTimeout(refocusWindow, 180);
    return true;
  }

  if (photoFullscreenActive) {
    photoFullscreenActive = false;
    const shouldExit = !wasFullscreenBeforePhoto;
    wasFullscreenBeforePhoto = false;
    if (shouldExit) {
      if (isMac) {
        exitMacSimpleFullScreen();
        return false;
      }
      mainWindow.setFullScreen(false);
    }
    refocusWindow();
    setImmediate(refocusWindow);
    setTimeout(refocusWindow, 60);
    setTimeout(refocusWindow, 180);
  }
  return false;
});

ipcMain.handle('open-video', async (_event, filePath) => {
  const allowedByProcessing = Boolean(processingServices?.queueManager.isAllowedProcessingPath(filePath));
  if (!allowedByProcessing && !await isValidLoadedPath(filePath)) return false;
  // openPath reports failure by resolving to an error message instead of rejecting.
  const error = await shell.openPath(filePath);
  if (error) log.warn(`[open-video] Could not open ${filePath}: ${error}`);
  return error === '';
});

ipcMain.handle('get-distribution-info', () => ({
  channel: distributionChannel,
}));

ipcMain.handle('get-cache-location-info', () => getCurrentCacheLocationInfo());

ipcMain.handle('open-cache-folder', async (_event, requestedPath) => {
  const info = await getCurrentCacheLocationInfo();
  const allowed = info.locations.find((item) => item.path.toLowerCase() === String(requestedPath || '').toLowerCase());
  if (!allowed?.available) return false;
  return (await shell.openPath(allowed.path)) === '';
});

ipcMain.handle('copy-cache-path', async (_event, requestedPath) => {
  const info = await getCurrentCacheLocationInfo();
  const allowed = info.locations.find((item) => item.path.toLowerCase() === String(requestedPath || '').toLowerCase());
  if (!allowed) return false;
  try {
    await clipboard.writeText(allowed.path);
    return true;
  } catch (error) {
    log.warn('[cache-location] Could not copy cache path', error);
    return false;
  }
});

ipcMain.handle('get-legacy-install-status', () => getLegacyTransitionStatus());

ipcMain.handle('dismiss-legacy-install-prompt', async () => {
  if (!isWindowsStore) return false;
  const status = await getLegacyTransitionStatus();
  if (!status.eligible) return false;
  await writeJsonFile(
    LEGACY_TRANSITION_FILE,
    { dismissedPromptKey: createLegacyPromptKey(app.getVersion(), status) },
    profileBootstrap.storage.runtimeState,
  );
  return true;
});

ipcMain.handle('uninstall-legacy-install', async () => {
  const status = await getLegacyTransitionStatus();
  if (!status.eligible) return false;
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Remove previous VideoCull installation',
    message: `Uninstall ${status.displayName}?`,
    detail: 'Your shared VideoCull profile and cache folders will remain. VideoCull does not delete them automatically.',
    buttons: ['Open uninstaller', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (response !== 0) return false;
  launchLegacyUninstaller(status);
  setImmediate(() => app.quit());
  return true;
});

// 9. Config management
ipcMain.handle('get-config', async () => {
  try {
    const configPath = path.join(app.getPath('userData'), CONFIG_FILE);
    const data = await fs.readFile(configPath, 'utf8');
    return JSON.parse(data);
  } catch (e) {
    return null;
  }
});

ipcMain.handle('save-config', async (_event, config) => {
  try {
    const theme = normalizeColorTheme(config?.theme);
    const normalizedConfig = { ...config, theme };
    await writeJsonFile(CONFIG_FILE, normalizedConfig);
    applyNativeTheme(theme);
    powerManager.setKeepAwake(normalizedConfig.keepAwakeWhileProcessing !== false);
    const wantsMica = normalizedConfig.micaTitleBar !== false;
    if (micaSupported && wantsMica !== useMica) applyWindowMaterial(wantsMica);
    return true;
  } catch (e) {
    log.error('[save-config] Error saving config:', e);
    return false;
  }
});

// 10. Open a directory in explorer
ipcMain.handle('open-in-explorer', async (_event, filePath) => {
  const allowedByProcessing = Boolean(processingServices?.queueManager.isAllowedProcessingPath(filePath));
  const allowed = allowedByProcessing || await canRevealInExplorerPath({
    filePath,
    knownVideoPaths: { has: libraryRegistry.isKnownPath },
    loadedDirectories: libraryRegistry.loadedRoots(),
    isPathWithinAnyDir,
  });
  if (!allowed) return false;
  shell.showItemInFolder(filePath);
  return true;
});

ipcMain.on('start-file-drag', (event, payload) => {
  startFileDrag(event.sender, payload, { libraryRegistry, activeCacheRoots, nativeImage, log });
});

// 11. App version
ipcMain.handle('get-app-version', () => app.getVersion());

ipcMain.handle('open-legal-file', (_event, name) => openLegalFile(name, {
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  appRoot: path.join(__dirname, '..'),
}, { openPath: (filePath) => shell.openPath(filePath), exists: (filePath) => require('fs').existsSync(filePath) }));

ipcMain.handle('open-external-url', async (_event, url) => {
  if (!isAllowedExternalUrl(url, ALLOWED_EXTERNAL_URLS, ALLOWED_EXTERNAL_HTTPS_HOSTS)) return false;
  await shell.openExternal(url);
  return true;
});

// 12. Auto-updater IPC
ipcMain.handle('check-for-updates', async () => {
  if (!updatesEnabled) {
    return { ok: false, status: isWindowsStore ? 'managed-by-store' : (isE2E ? 'disabled-e2e' : 'disabled-dev') };
  }

  try {
    const autoUpdater = getAutoUpdater();
    updateReadyToInstall = false;
    downloadedUpdateVersion = null;
    updateInstallOnQuitScheduled = false;
    updateInstallInProgress = false;
    pendingUpdateInstallOptions = null;
    await autoUpdater.checkForUpdates();
    return { ok: true, status: 'checking' };
  } catch (err) {
    log.error('[auto-updater] manual check failed:', err);
    sendToRenderer('update-status', { status: 'error', message: err.message });
    return { ok: false, status: 'error', error: err.message };
  }
});

ipcMain.handle('install-update', () => {
  if (!updateReadyToInstall) {
    log.warn('[auto-updater] install-update rejected because no downloaded update is ready');
    return false;
  }
  updateInstallOnQuitScheduled = true;
  pendingUpdateInstallOptions = { isSilent: false, isForceRunAfter: true };
  app.quit();
  return true;
});

ipcMain.handle('schedule-update-on-exit', () => {
  if (!updateReadyToInstall) {
    log.warn('[auto-updater] schedule-update-on-exit rejected because no downloaded update is ready');
    return false;
  }
  updateInstallOnQuitScheduled = true;
  pendingUpdateInstallOptions = { isSilent: true, isForceRunAfter: false };
  sendToRenderer('update-status', { status: 'scheduled', version: downloadedUpdateVersion ?? undefined });
  return true;
});

ipcMain.handle('defer-update', () => {
  if (!updateReadyToInstall) {
    log.warn('[auto-updater] defer-update rejected because no downloaded update is ready');
    return false;
  }
  updateInstallOnQuitScheduled = false;
  pendingUpdateInstallOptions = null;
  sendToRenderer('update-status', { status: 'deferred', version: downloadedUpdateVersion ?? undefined });
  return true;
});

// ── Auto-updater setup ───────────────────────────────────────────────────
function setupAutoUpdater() {
  const autoUpdater = getAutoUpdater();
  autoUpdater.logger = log;
  configureUpdatePolicy(autoUpdater);

  autoUpdater.on('checking-for-update', () => {
    updateReadyToInstall = false;
    downloadedUpdateVersion = null;
    updateInstallOnQuitScheduled = false;
    updateInstallInProgress = false;
    sendToRenderer('update-status', { status: 'checking' });
  });

  autoUpdater.on('update-available', (info) => {
    updateReadyToInstall = false;
    downloadedUpdateVersion = null;
    updateInstallOnQuitScheduled = false;
    updateInstallInProgress = false;
    sendToRenderer('update-status', { status: 'available', version: info.version });
  });

  autoUpdater.on('update-not-available', () => {
    updateReadyToInstall = false;
    downloadedUpdateVersion = null;
    updateInstallOnQuitScheduled = false;
    updateInstallInProgress = false;
    sendToRenderer('update-status', { status: 'up-to-date' });
  });

  autoUpdater.on('download-progress', (progress) => {
    sendToRenderer('update-status', {
      status: 'downloading',
      percent: Math.round(progress.percent),
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    updateReadyToInstall = true;
    downloadedUpdateVersion = info.version;
    updateInstallOnQuitScheduled = false;
    updateInstallInProgress = false;
    sendToRenderer('update-status', { status: 'ready', version: info.version });
  });

  autoUpdater.on('error', (err) => {
    updateReadyToInstall = false;
    downloadedUpdateVersion = null;
    updateInstallOnQuitScheduled = false;
    updateInstallInProgress = false;
    log.error('[auto-updater] error:', err);
    sendToRenderer('update-status', { status: 'error', message: err.message });
  });

  // Check shortly after launch (if auto-updates are enabled in settings)
  setTimeout(async () => {
    try {
      try {
        const configPath = path.join(app.getPath('userData'), CONFIG_FILE);
        const data = await require('fs').promises.readFile(configPath, 'utf8');
        const config = JSON.parse(data);
        if (config.autoUpdates === false) return;
      } catch {
        // No config yet — default is enabled
      }
      await autoUpdater.checkForUpdates();
    } catch (err) {
      log.error('[auto-updater] startup check failed:', err);
      sendToRenderer('update-status', { status: 'error', message: err.message });
    }
  }, 5000);
}

// ── Processing & Encoding Queue Services & IPC ──────────────────────────
let processingServices = null;
let cachedToolsStatus = null;
const sampleOutputPaths = new Set();

function getProcessingServices() {
  if (processingServices) return processingServices;
  const userDataDir = app.getPath('userData');
  const profileStore = createProfileStore(path.join(userDataDir, 'processing-profiles.json'));
  const queueManager = createProcessingQueueManager({
    queueFilePath: path.join(userDataDir, 'processing-queue.json'),
    profileStore,
    powerManager,
    logger: log,
  });

  let lastDockBadge = '';
  queueManager.events.on('state-changed', (snapshot) => {
    sendToRenderer('processing-queue-update', snapshot);
    if (process.platform === 'darwin' && app.dock) {
      const remaining = snapshot.summary.remainingCount;
      const nextBadge = remaining > 0 ? String(remaining) : '';
      if (nextBadge !== lastDockBadge) {
        lastDockBadge = nextBadge;
        app.dock.setBadge(nextBadge);
        if (!app.isPackaged) {
          app.dock.setIcon(path.join(__dirname, '..', 'src', 'assets', 'videocull-icon.png'));
        }
      }
    }
  });

  queueManager.events.on('queue-completed', (snapshot) => {
    const settings = profileStore.getSettings();
    if (settings.notifyOnQueueComplete && Notification.isSupported()) {
      const { completedCount, failedCount } = snapshot.summary;
      const body = failedCount > 0
        ? `Finished ${completedCount} item${completedCount === 1 ? '' : 's'} (${failedCount} failed).`
        : `Finished processing ${completedCount} item${completedCount === 1 ? '' : 's'}.`;
      try {
        new Notification({
          title: 'VideoCull Processing Complete',
          body,
          silent: !settings.playSoundOnComplete,
        }).show();
      } catch (err) {
        log.warn('[processing-queue] Notification failed:', err);
      }
    }
  });

  processingServices = { profileStore, queueManager };
  return processingServices;
}

ipcMain.handle('processing-get-tools-status', async (_event, forceRefresh = false) => {
  const { profileStore, queueManager } = getProcessingServices();
  if (!forceRefresh && cachedToolsStatus) return cachedToolsStatus;
  if (forceRefresh) queueManager.clearCapabilitiesCache();

  const settings = profileStore.getSettings();
  const binaries = await locateAllBinaries({
    handbrakeCliPath: settings.handbrakeCliPath || null,
    ffmpegPath: settings.ffmpegPath || null,
    ffprobePath: settings.ffprobePath || null,
  });

  const [hbCaps, ffmpegCaps] = await Promise.all([
    binaries.handbrakeCli.found && binaries.handbrakeCli.path
      ? handbrakeCliTool.probeCapabilities(binaries.handbrakeCli.path)
      : Promise.resolve(null),
    binaries.ffmpeg.found && binaries.ffmpeg.path
      ? ffmpegVideoTool.probeCapabilities(binaries.ffmpeg.path)
      : Promise.resolve(null),
  ]);

  cachedToolsStatus = {
    binaries,
    capabilities: {
      handbrakeCli: hbCaps,
      ffmpeg: ffmpegCaps,
    },
  };
  return cachedToolsStatus;
});

ipcMain.handle('processing-select-tool-binary', async (_event, tool) => {
  const label = tool === 'handbrake-cli' ? 'HandBrakeCLI' : tool === 'ffprobe' ? 'ffprobe' : 'FFmpeg';
  const result = await dialog.showOpenDialog(mainWindow, {
    title: `Select ${label} executable`,
    properties: ['openFile'],
    filters: process.platform === 'win32'
      ? [{ name: 'Executables', extensions: ['exe'] }, { name: 'All Files', extensions: ['*'] }]
      : undefined,
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('processing-select-handbrake-preset-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select HandBrake Preset JSON File',
    properties: ['openFile'],
    filters: [{ name: 'HandBrake Presets (JSON)', extensions: ['json'] }],
  });
  if (result.canceled || !result.filePaths.length) return null;
  const filePath = result.filePaths[0];
  const parsed = parseHandBrakePresetFile(filePath);
  return {
    path: filePath,
    presets: parsed.presets,
    error: parsed.error,
  };
});

ipcMain.handle('processing-get-state', () => {
  const { profileStore, queueManager } = getProcessingServices();
  return {
    settings: profileStore.getSettings(),
    profiles: profileStore.listProfiles(),
    queue: queueManager.getSnapshot(),
  };
});

ipcMain.handle('processing-update-settings', (_event, partial) => {
  const { profileStore, queueManager } = getProcessingServices();
  const prev = profileStore.getSettings();
  const updated = profileStore.updateSettings(partial);
  if (
    prev.handbrakeCliPath !== updated.handbrakeCliPath ||
    prev.ffmpegPath !== updated.ffmpegPath ||
    prev.ffprobePath !== updated.ffprobePath
  ) {
    cachedToolsStatus = null;
    queueManager.clearCapabilitiesCache();
  }
  return updated;
});

ipcMain.handle('processing-save-profile', (_event, profile) => {
  const { profileStore } = getProcessingServices();
  return profileStore.saveProfile(profile);
});

ipcMain.handle('processing-delete-profile', (_event, profileId) => {
  const { profileStore } = getProcessingServices();
  return profileStore.deleteProfile(profileId);
});

ipcMain.handle('processing-export-profiles', () => {
  const { profileStore } = getProcessingServices();
  return profileStore.exportProfilesJson();
});

ipcMain.handle('processing-import-profiles', (_event, jsonText) => {
  const { profileStore } = getProcessingServices();
  return profileStore.importProfilesJson(jsonText);
});

ipcMain.handle('processing-enqueue', (_event, items, options) => {
  const { queueManager } = getProcessingServices();
  const created = queueManager.enqueueJobs(items, options);
  return { created, queue: queueManager.getSnapshot() };
});

ipcMain.handle('processing-start-queue', () => {
  const { queueManager } = getProcessingServices();
  return queueManager.startQueue();
});

ipcMain.handle('processing-pause-queue', () => {
  const { queueManager } = getProcessingServices();
  return queueManager.pauseQueue();
});

ipcMain.handle('processing-resume-queue', () => {
  const { queueManager } = getProcessingServices();
  return queueManager.resumeQueue();
});

ipcMain.handle('processing-cancel-job', (_event, jobId) => {
  const { queueManager } = getProcessingServices();
  return queueManager.cancelJob(jobId);
});

ipcMain.handle('processing-retry-job', (_event, jobId) => {
  const { queueManager } = getProcessingServices();
  return queueManager.retryJob(jobId);
});

ipcMain.handle('processing-remove-job', (_event, jobId) => {
  const { queueManager } = getProcessingServices();
  return queueManager.removeJob(jobId);
});

ipcMain.handle('processing-reorder-queue', (_event, orderedQueuedIds) => {
  const { queueManager } = getProcessingServices();
  return queueManager.reorderQueue(orderedQueuedIds);
});

ipcMain.handle('processing-move-job', (_event, jobId, direction) => {
  const { queueManager } = getProcessingServices();
  return queueManager.moveJob(jobId, direction);
});

ipcMain.handle('processing-clear-finished', () => {
  const { queueManager } = getProcessingServices();
  return queueManager.clearFinished();
});

ipcMain.handle('processing-clear-all', () => {
  const { queueManager } = getProcessingServices();
  return queueManager.clearAll();
});

ipcMain.handle('processing-probe-output', async (_event, jobId) => {
  const { profileStore, queueManager } = getProcessingServices();
  const job = queueManager.getJob(jobId);
  if (!job || !job.outputPath) {
    return { ok: false, error: 'Processing job not found' };
  }
  if (!require('fs').existsSync(job.outputPath)) {
    return { ok: false, error: `Encoded file no longer exists: ${job.outputPath}` };
  }
  const settings = profileStore.getSettings();
  const ffprobeInfo = await locateBinary('ffprobe', {
    overridePath: settings.ffprobePath || null,
    allowBundledFallback: true,
    probeVersion: false,
  });
  const encodedVideo = await probeOutputVideoMetadata(
    job.outputPath,
    ffprobeInfo.found ? ffprobeInfo.path : null,
    `encoded::${job.id}`
  );
  return { ok: true, encodedVideo };
});

ipcMain.handle('processing-apply-decision', async (_event, jobId, decision, options = {}) => {
  const { profileStore, queueManager } = getProcessingServices();
  const job = queueManager.getJob(jobId);
  if (!job) {
    return { ok: false, error: 'Processing job not found', queue: queueManager.getSnapshot() };
  }
  try {
    const result = await applyProcessingDecision({
      job,
      decision,
      renameToOriginalStem: Boolean(options?.renameToOriginalStem),
      permanentDeleteIfNoTrash: Boolean(options?.permanentDeleteIfNoTrash),
      trashItemFn: (filePath) => shell.trashItem(filePath),
    });
    if (!result.ok) {
      return { ...result, queue: queueManager.getSnapshot() };
    }
    const resolution = decision === 'keep_encoded'
      ? 'kept_encoded'
      : decision === 'keep_original'
        ? 'discarded_encoded'
        : 'kept_both';
    const queue = queueManager.markJobResolution(jobId, resolution, result.finalEncodedPath);

    let encodedVideo = null;
    if ((decision === 'keep_encoded' || decision === 'keep_both') && require('fs').existsSync(result.finalEncodedPath)) {
      const settings = profileStore.getSettings();
      const ffprobeInfo = await locateBinary('ffprobe', {
        overridePath: settings.ffprobePath || null,
        allowBundledFallback: true,
        probeVersion: false,
      });
      const finalStat = require('fs').statSync(result.finalEncodedPath);
      encodedVideo = await probeOutputVideoMetadata(
        result.finalEncodedPath,
        ffprobeInfo.found ? ffprobeInfo.path : null,
        makeVideoId(result.finalEncodedPath, finalStat.size)
      );
      encodedVideo.fileIdentity = {
        dev: finalStat.dev,
        ino: finalStat.ino,
        size: finalStat.size,
        mtimeMs: finalStat.mtimeMs,
      };
      if (decision === 'keep_encoded') {
        libraryRegistry.forget(job.sourcePath);
      }
      libraryRegistry.forget(result.finalEncodedPath);
      libraryRegistry.recordScanned([encodedVideo], new Map());
    }

    return {
      ...result,
      encodedVideo,
      queue,
    };
  } catch (err) {
    return {
      ok: false,
      decision,
      finalEncodedPath: job.outputPath,
      trashedPath: null,
      renamed: false,
      error: err instanceof Error ? err.message : String(err),
      queue: queueManager.getSnapshot(),
    };
  }
});

ipcMain.handle('processing-run-sample', async (_event, payload) => {
  const { profileStore } = getProcessingServices();
  const settings = profileStore.getSettings();
  const sourcePath = payload?.sourcePath;
  if (!sourcePath || typeof sourcePath !== 'string' || !require('fs').existsSync(sourcePath)) {
    return { ok: false, error: 'Source video file not found.' };
  }
  const profile = payload?.profileOverride
    ? payload.profileOverride
    : profileStore.getProfile(payload?.profileId || settings.defaultProfileId);
  if (!profile) {
    return { ok: false, error: 'Encoding profile not found.' };
  }
  const result = await powerManager.trackWork(() => runSampleEncode({
    sourcePath,
    durationSecs: payload?.durationSecs ?? null,
    profile,
    settings,
  }));
  if (result.ok && result.samplePath) {
    sampleOutputPaths.add(path.resolve(result.samplePath));
  }
  return result;
});

const { runSceneDetection, cancelSceneDetection } = require('./processing/scene-detect');

ipcMain.handle('detect-video-scenes', async (event, payload) => {
  const { profileStore } = getProcessingServices();
  const settings = profileStore.getSettings();
  const sourcePath = payload?.sourcePath;
  if (!sourcePath || typeof sourcePath !== 'string' || !require('fs').existsSync(sourcePath)) {
    return { ok: false, error: 'Source video file not found.', clips: [], blackGapsCount: 0, filteredGapsCount: 0, silenceIntervalsCount: 0 };
  }
  const ffmpegInfo = await locateBinary('ffmpeg', {
    overridePath: settings.ffmpegPath || null,
    allowBundledFallback: true,
    probeVersion: false,
  });
  if (!ffmpegInfo.found || !ffmpegInfo.path) {
    return { ok: false, error: 'FFmpeg binary not found.', clips: [], blackGapsCount: 0, filteredGapsCount: 0, silenceIntervalsCount: 0 };
  }
  const jobId = typeof payload?.jobId === 'string' && payload.jobId ? payload.jobId : `sd-${Date.now()}`;
  const durationSecs = Number(payload?.durationSecs) || 0;
  return powerManager.trackWork(() => runSceneDetection({
    jobId,
    ffmpegPath: ffmpegInfo.path,
    inputPath: sourcePath,
    durationSecs,
    detectionMode: payload?.detectionMode === 'cuts' ? 'cuts' : 'black',
    minBlackDurationSecs: payload?.minBlackDurationSecs ?? 0.5,
    cutThreshold: payload?.cutThreshold ?? 14,
    highConfidenceSilence: Boolean(payload?.highConfidenceSilence),
    minClipLengthSecs: payload?.minClipLengthSecs ?? 30,
    onProgress: (progress) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('scene-detect-progress', progress);
      }
    },
  }));
});

ipcMain.handle('cancel-video-scene-detect', (_event, jobId) => {
  if (typeof jobId !== 'string' || !jobId) return false;
  return cancelSceneDetection(jobId);
});
