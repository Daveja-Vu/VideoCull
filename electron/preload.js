// @ts-check
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const initialThemeArgument = process.argv.find((value) => value.startsWith('--video-cull-theme='));
const initialTheme = initialThemeArgument?.slice('--video-cull-theme='.length) === 'light' ? 'light' : 'dark';
const usesMica = process.argv.includes('--video-cull-mica');
const micaSupported = process.argv.includes('--video-cull-mica-supported');

/**
 * @template T
 * @param {string} channel
 * @param {(data: T) => void} callback
 * @returns {() => void}
 */
function subscribe(channel, callback) {
  /** @type {(event: unknown, data: T) => void} */
  const handler = (_event, data) => callback(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

/** @type {import('../src/types').ElectronAPI} */
const electronAPI = {
  initialTheme: initialTheme,
  usesMica: usesMica,
  micaSupported: micaSupported,
  platform: process.platform,

  // Directory
  selectDirectory: () => ipcRenderer.invoke('select-directory'),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  validateDroppedPath: (droppedPath) => ipcRenderer.invoke('validate-dropped-path', droppedPath),
  openInExplorer: (filePath) => ipcRenderer.invoke('open-in-explorer', filePath),
  startFileDrag: (payload) => ipcRenderer.send('start-file-drag', payload),

  // Scanning
  loadCachedFolder: (dirPath, includeSubfolders, options) =>
    ipcRenderer.invoke('load-cached-folder', dirPath, includeSubfolders, options),
  scanDirectory: (dirPath, includeSubfolders, options) =>
    ipcRenderer.invoke('scan-directory', dirPath, includeSubfolders, options),
  resetLoadedDirectories: () => ipcRenderer.invoke('reset-loaded-directories'),
  unloadDirectory: (dirPath) => ipcRenderer.invoke('unload-directory', dirPath),
  onScanProgress: (callback) => subscribe('scan-progress', callback),

  // Thumbnail generation
  processMetadata: (videos, dirPath, options) =>
    ipcRenderer.invoke('process-metadata', videos, dirPath, options),
  generateThumbnails: (videos, dirPath, options) =>
    ipcRenderer.invoke('generate-thumbnails', videos, dirPath, options),
  prioritizeWork: (videoIds) => ipcRenderer.send('prioritize-work', videoIds),
  cancelGeneration: () => ipcRenderer.invoke('cancel-generation'),
  getProcessingPauseState: () => ipcRenderer.invoke('get-processing-pause-state'),
  setProcessingPaused: (paused) => ipcRenderer.invoke('set-processing-paused', paused),
  onProcessingPauseState: (callback) => subscribe('processing-pause-state', callback),
  getPowerState: () => ipcRenderer.invoke('get-power-state'),
  cancelFinishAction: () => ipcRenderer.invoke('cancel-finish-action'),
  onPowerState: (callback) => subscribe('power-state', callback),
  onMetadataProgress: (callback) => subscribe('metadata-progress', callback),
  onMetadataReadyBatch: (callback) => subscribe('metadata-ready-batch', callback),
  onThumbProgress: (callback) => subscribe('thumb-progress', callback),
  onThumbReadyBatch: (callback) => subscribe('thumb-ready-batch', callback),

  // Duplicate detection
  findDuplicates: (videos, options) => ipcRenderer.invoke('find-duplicates', videos, options),
  findPartialClips: (videos, options) => ipcRenderer.invoke('find-partial-clips', videos, options),
  cancelDuplicateDetection: () => ipcRenderer.invoke('cancel-duplicate-detection'),
  onDuplicateProgress: (callback) => subscribe('duplicate-progress', callback),

  // Photo shoot grouping
  getShootModelStatus: (hybridModels, useGpuAcceleration) => ipcRenderer.invoke('get-shoot-model-status', hybridModels, useGpuAcceleration),
  downloadShootModel: (modelId, hybridModels, useGpuAcceleration) => ipcRenderer.invoke('download-shoot-model', modelId, hybridModels, useGpuAcceleration),
  deleteShootModel: (modelId, hybridModels, options) => ipcRenderer.invoke('delete-shoot-model', modelId, hybridModels, options),
  clearShootEmbeddingCache: () => ipcRenderer.invoke('clear-shoot-embedding-cache'),
  groupPhotoShoots: (photos, options) => ipcRenderer.invoke('group-photo-shoots', photos, options),
  reclusterPhotoShoots: (tightness) => ipcRenderer.invoke('recluster-photo-shoots', tightness),
  cancelShootGrouping: () => ipcRenderer.invoke('cancel-shoot-grouping'),
  onShootGroupingProgress: (callback) => subscribe('shoot-grouping-progress', callback),

  // Cache & Config
  saveCache: (dirPath, videos) => ipcRenderer.invoke('save-cache', dirPath, videos),
  saveCacheAtomic: (dirPath, videos) => ipcRenderer.invoke('save-cache-atomic', dirPath, videos),
  saveReviewState: (dirPath, updates) => ipcRenderer.invoke('save-review-state', dirPath, updates),
  clearCache: (dirPath) => ipcRenderer.invoke('clear-cache', dirPath),
  saveDuplicateResults: (session, results) => ipcRenderer.invoke('save-duplicate-results', session, results),
  loadDuplicateResults: (session) => ipcRenderer.invoke('load-duplicate-results', session),
  clearDuplicateResults: (session) => ipcRenderer.invoke('clear-duplicate-results', session),
  getConfig: () => ipcRenderer.invoke('get-config'),
  saveConfig: (config) => ipcRenderer.invoke('save-config', config),
  getAutoConcurrency: (config) => ipcRenderer.invoke('get-auto-concurrency', config),
  getPerformanceStats: () => ipcRenderer.invoke('get-performance-stats'),
  getIdleDiagnostics: () => ipcRenderer.invoke('get-idle-diagnostics'),
  resetPerformanceStats: () => ipcRenderer.invoke('reset-performance-stats'),
  validateCacheLocation: (dirPath, expectedDriveKey) => ipcRenderer.invoke('validate-cache-location', dirPath, expectedDriveKey),
  confirmDistributedMode: () => ipcRenderer.invoke('confirm-distributed-mode'),
  confirmThumbnailRebuild: (fromCount, toCount, videoCount) =>
    ipcRenderer.invoke('confirm-thumbnail-rebuild', fromCount, toCount, videoCount),
  migrateCacheSettings: (oldSettings, newSettings, loadedDirs) =>
    ipcRenderer.invoke('migrate-cache-settings', oldSettings, newSettings, loadedDirs),
  getCacheLocationInfo: () => ipcRenderer.invoke('get-cache-location-info'),
  openCacheFolder: (cachePath) => ipcRenderer.invoke('open-cache-folder', cachePath),
  copyCachePath: (cachePath) => ipcRenderer.invoke('copy-cache-path', cachePath),

  // Store distribution and direct-install transition
  getDistributionInfo: () => ipcRenderer.invoke('get-distribution-info'),
  onStoreTransitionReady: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('store-transition-ready', handler);
    return () => ipcRenderer.removeListener('store-transition-ready', handler);
  },
  getLegacyInstallStatus: () => ipcRenderer.invoke('get-legacy-install-status'),
  dismissLegacyInstallPrompt: () => ipcRenderer.invoke('dismiss-legacy-install-prompt'),
  uninstallLegacyInstall: () => ipcRenderer.invoke('uninstall-legacy-install'),

  // Actions
  batchDelete: (filePaths) => ipcRenderer.invoke('batch-delete', filePaths),
  permanentlyDelete: (filePaths) => ipcRenderer.invoke('permanently-delete', filePaths),
  moveVideosToFolder: (filePaths, targetFolder, options) => ipcRenderer.invoke('move-videos-to-folder', filePaths, targetFolder, options),
  copyVideosToFolder: (filePaths, targetFolder, options) => ipcRenderer.invoke('copy-videos-to-folder', filePaths, targetFolder, options),
  restoreMovedVideos: (moves) => ipcRenderer.invoke('restore-moved-videos', moves),
  renameVideoFile: (filePath, newName) => ipcRenderer.invoke('rename-video-file', filePath, newName),
  batchRenameFiles: (items) => ipcRenderer.invoke('batch-rename-files', items),
  renameFolder: (folderPath, newName, affectedItems) => ipcRenderer.invoke('rename-folder', folderPath, newName, affectedItems),
  exportReport: (videos, dirPaths) => ipcRenderer.invoke('export-report', videos, dirPaths),
  chooseReportScope: () => ipcRenderer.invoke('choose-report-scope'),
  setMenuState: (state) => ipcRenderer.send('set-menu-state', state),
  setTaskbarProgress: (progress) => ipcRenderer.send('set-taskbar-progress', progress),
  openAppMenu: (id, x, y) => ipcRenderer.invoke('open-app-menu', id, x, y),
  getCommands: () => ipcRenderer.invoke('get-commands'),
  runCommand: (id) => ipcRenderer.invoke('run-command', id),
  openVideo: (filePath) => ipcRenderer.invoke('open-video', filePath),
  setPhotoFullscreen: (enabled) => ipcRenderer.invoke('set-photo-fullscreen', enabled),
  openExternalUrl: (url) => ipcRenderer.invoke('open-external-url', url),
  openLegalFile: (name) => ipcRenderer.invoke('open-legal-file', name),

  // Menu & external open events
  onMenuAction: (callback) => subscribe('menu-action', callback),
  consumePendingOpenFolder: () => ipcRenderer.invoke('consume-pending-open-folder'),
  onOpenFolder: (callback) => subscribe('open-folder', callback),

  // Updates
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  scheduleUpdateOnExit: () => ipcRenderer.invoke('schedule-update-on-exit'),
  deferUpdate: () => ipcRenderer.invoke('defer-update'),
  onUpdateStatus: (callback) => subscribe('update-status', callback),

  // App notifications
  reportRendererError: (payload) => ipcRenderer.send('renderer-error', payload),
  onAppNotification: (callback) => subscribe('app-notification', callback),

  // Processing & Encoding Queue
  processingGetToolsStatus: (forceRefresh) => ipcRenderer.invoke('processing-get-tools-status', forceRefresh),
  processingSelectToolBinary: (tool) => ipcRenderer.invoke('processing-select-tool-binary', tool),
  processingSelectHandBrakePresetFile: () => ipcRenderer.invoke('processing-select-handbrake-preset-file'),
  processingGetState: () => ipcRenderer.invoke('processing-get-state'),
  processingUpdateSettings: (partial) => ipcRenderer.invoke('processing-update-settings', partial),
  processingSaveProfile: (profile) => ipcRenderer.invoke('processing-save-profile', profile),
  processingDeleteProfile: (profileId) => ipcRenderer.invoke('processing-delete-profile', profileId),
  processingExportProfiles: () => ipcRenderer.invoke('processing-export-profiles'),
  processingImportProfiles: (jsonText) => ipcRenderer.invoke('processing-import-profiles', jsonText),
  processingEnqueue: (items, options) => ipcRenderer.invoke('processing-enqueue', items, options),
  processingStartQueue: () => ipcRenderer.invoke('processing-start-queue'),
  processingPauseQueue: () => ipcRenderer.invoke('processing-pause-queue'),
  processingResumeQueue: () => ipcRenderer.invoke('processing-resume-queue'),
  processingCancelJob: (jobId) => ipcRenderer.invoke('processing-cancel-job', jobId),
  processingRetryJob: (jobId) => ipcRenderer.invoke('processing-retry-job', jobId),
  processingRemoveJob: (jobId) => ipcRenderer.invoke('processing-remove-job', jobId),
  processingReorderQueue: (orderedQueuedIds) => ipcRenderer.invoke('processing-reorder-queue', orderedQueuedIds),
  processingMoveJob: (jobId, direction) => ipcRenderer.invoke('processing-move-job', jobId, direction),
  processingClearFinished: () => ipcRenderer.invoke('processing-clear-finished'),
  processingClearAll: () => ipcRenderer.invoke('processing-clear-all'),
  processingProbeOutput: (jobId) => ipcRenderer.invoke('processing-probe-output', jobId),
  processingApplyDecision: (jobId, decision, options) => ipcRenderer.invoke('processing-apply-decision', jobId, decision, options),
  processingRunSample: (payload) => ipcRenderer.invoke('processing-run-sample', payload),
  onProcessingQueueUpdate: (callback) => subscribe('processing-queue-update', callback),
  detectVideoScenes: (payload) => ipcRenderer.invoke('detect-video-scenes', payload),
  cancelVideoSceneDetect: (jobId) => ipcRenderer.invoke('cancel-video-scene-detect', jobId),
  onSceneDetectProgress: (callback) => subscribe('scene-detect-progress', callback),

  // Quit: main waits for the answer before it closes the cache.
  onFlushPendingSaves: (callback) => subscribe('flush-pending-saves', async () => {
    ipcRenderer.send('pending-saves-flushed', await callback());
  }),
};

contextBridge.exposeInMainWorld('electronAPI', electronAPI);
