// ── Video Status ────────────────────────────────────────────────────
import type { DuplicateRunInfo } from './duplicateResultsPersistence';

export type VideoStatus = 'pending' | 'keep' | 'delete' | 'skipped';

export type VideoReviewChanges = Partial<Pick<Video, 'status' | 'rating' | 'favorite' | 'bookmarks'>>;

export interface VideoReviewUpdate {
  id: string;
  path: string;
  changes: VideoReviewChanges;
}

export interface Video {
  /** Its folder could not be reached on the last check; shown from the cache, dimmed (roadmap L.4). */
  offline?: boolean;
  id: string;
  filename: string;
  path: string;
  sizeBytes: number;
  date: number;
  metadataDate?: number | null;
  durationSecs: number | null;
  duplicateHash: string | null;
  status: VideoStatus;
  thumbnails: string[];
  /** Time in seconds each thumbnail was taken at, aligned with `thumbnails`; null or missing = unknown. */
  thumbSeekSecs?: (number | null)[];
  /** 'legacy' thumbnails predate stored times. */
  thumbGeneration?: ThumbGeneration;
  osThumbnail?: string | null;
  bookmarks?: number[]; // seconds into the video
  rating: 0 | 1 | 2 | 3 | 4 | 5;
  favorite: boolean;
  compatible: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
  videoBitrate?: number | null;
  audioBitrate?: number | null;
  totalBitrate?: number | null;
  metadataCheckedAt?: number | null;
  metadataVersion?: number | null;
  metadataFailedAt?: number | null;
  metadataFailureReason?: string | null;
  containerFormat: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  duplicateGroupId?: string | null;
  duplicateSimilarity?: number | null;
  duplicateMatchType?: DuplicateMatchType;
  duplicateSuggestedKeeper?: boolean;
  duplicateExact?: boolean;
  duplicateGroupSize?: number;
  duplicateMatchReason?: string | null;
}

export type MediaProbeVideoInput = Pick<Video, 'id' | 'filename' | 'path' | 'sizeBytes' | 'date'>;

// ── Progress Events ────────────────────────────────────────────────
export interface ScanProgress {
  found: number;
  currentFile: string;
  /** Set by the renderer while the cache is read, before the walk starts; main never sends it. */
  opening?: boolean;
}

export interface ScanSummary {
  skippedDirectoryCount: number;
  skippedDirectorySamples: Array<{ path: string; reason: string }>;
  skippedFileCount?: number;
  skippedFileSamples?: Array<{ path: string }>;
}

export type ScanDirectoryResult = Video[] | {
  videos: Video[];
  summary?: ScanSummary;
  /** Folders the walk could not list; their cached videos stay, as offline. */
  offlineFolders?: string[];
  /** Folders listed with files that could not be read; their own cached videos stay as they are. */
  incompleteFolders?: string[];
};

export interface ThumbProgress {
  current: number;
  total: number;
  phase?: 'thumbnails' | 'metadata' | 'media';
}

export interface ProcessingPauseState {
  status: 'running' | 'pausing' | 'paused';
}

/** One app menu item, as listed in the command palette. */
export interface AppCommand {
  id: string;
  /** Menu path, such as ['View', 'Sort By', 'Size']. */
  path: string[];
  accelerator: string | null;
  enabled: boolean;
  /** For checkbox and radio items; null otherwise. */
  checked: boolean | null;
}

/** What the app menu can act on; items that cannot do anything are disabled. */
export interface AppMenuState {
  hasSession: boolean;
  videoCount: number;
  markedCount: number;
  canUndo: boolean;
  canRedo: boolean;
  /** The edit Undo and Redo would act on, such as "Keep · beach.mp4"; empty when there is none. */
  undoLabel: string;
  redoLabel: string;
  canExport: boolean;
  /** Marked videos exist and no scan is running, which is when the delete handler acts. */
  canDeleteMarked: boolean;
  canFindDuplicates: boolean;
  canPauseProcessing: boolean;
  /** Videos the Video menu acts on: the one open in Review, or the videos selected in the grid. */
  activeVideoCount: number;
  canRegenerateThumbnails: boolean;
  sortBy: SortField;
  sortOrder: SortOrder;
  sortOptions: SortField[];
  groupByFolder: boolean;
  filtersActive: boolean;
  muteAvailable: boolean;
  muted: boolean;
  isPrivate: boolean;
  /** Each recent session, newest first: all of its folders, and its label with only the reachable ones. */
  recentSessions: Array<{ folders: string[]; label: string }>;
  /** The folders loaded in the session. */
  folders: string[];
}

/** What VideoCull does once the current processing has finished. Applies to one run only. */
export type FinishAction = 'none' | 'sleep' | 'shutdown';

/** Progress on the taskbar button; `fraction` is 0–1. */
export type TaskbarProgress =
  | { mode: 'none' | 'indeterminate' }
  | { mode: 'normal' | 'paused'; fraction: number };

export interface ReviewSeekRequest {
  requestId: number;
  videoId: string;
  secs: number;
}

export type ThumbGeneration = 'legacy' | 'v2-seek-times';

export interface PowerState {
  processing: boolean;
  finishAction: FinishAction;
  /** Set while the finish action counts down; endsAt is a Date.now() timestamp. */
  countdown: { action: Exclude<FinishAction, 'none'>; endsAt: number } | null;
}

export interface ThumbReadyEvent {
  videoId: string;
  thumbnails?: string[];
  thumbSeekSecs?: (number | null)[];
  thumbGeneration?: ThumbGeneration;
  durationSecs?: number;
  metadataDate?: number | null;
  videoCodec?: string | null;
  audioCodec?: string | null;
  videoBitrate?: number | null;
  audioBitrate?: number | null;
  totalBitrate?: number | null;
  metadataCheckedAt?: number | null;
  metadataVersion?: number | null;
  metadataFailedAt?: number | null;
  metadataFailureReason?: string | null;
  containerFormat?: string | null;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
  compatible?: boolean;
}

// ── Delete Result ──────────────────────────────────────────────────
export type DeleteFailureReason =
  | 'changed'
  | 'unverifiable'
  /** Shown from the cache and not yet confirmed by the folder check. */
  | 'not-checked'
  | 'out-of-scope'
  | 'in-use'
  | 'permission'
  | 'not-found'
  | 'trash-unavailable'
  | 'unknown';

export interface DeleteResult {
  path: string;
  success: boolean;
  error?: string;
  /** Why a failed delete failed; absent on success. Only 'trash-unavailable' may lead to a permanent delete. */
  reason?: DeleteFailureReason;
  /** The raw error code (for example EPERM) when the failure had one. */
  code?: string;
  method?: 'trash' | 'permanent';
  removedFolder?: string;
}

export interface MoveVideoResult {
  path: string;
  newPath?: string;
  newId?: string | null;
  success: boolean;
  error?: string;
}

export interface CopyVideoResult {
  path: string;
  newPath?: string;
  success: boolean;
  error?: string;
}

export interface RestoreMovedVideoResult {
  path: string;
  fromPath: string;
  success: boolean;
  error?: string;
}

export type FolderHotkeySlot = '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | '0';

export const FOLDER_HOTKEY_SLOTS: readonly FolderHotkeySlot[] = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];

export interface FolderHotkeyConfig {
  folderPath: string;
  label?: string;
}

// ── Statistics ─────────────────────────────────────────────────────
export interface VideoStats {
  total: number;
  pending: number;
  skipped: number;
  keep: number;
  delete: number;
  totalSize: number;
  deleteSize: number;
}

export interface SidebarAggregates {
  maxSizeBytes: number;
  maxDurationSeconds: number;
  maxPhotoMegapixels: number;
  duplicateCount: number;
  incompatibleCount: number;
  resolutionCounts: Record<ResolutionBucket, number>;
  megapixelCounts: Record<MegapixelBucket, number>;
}

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

export interface ToastNotification {
  id: number;
  title: string;
  detail?: string;
  kind: ToastKind;
  createdAt: number;
  durationMs: number;
  replaceKey?: string;
  actionLabel?: string;
  action?: () => void;
}

export interface ToastInput {
  title: string;
  detail?: string;
  kind?: ToastKind;
  dedupeKey?: string;
  /** A new toast with the same key takes the place of the shown one instead of stacking. */
  replaceKey?: string;
  durationMs?: number;
  actionLabel?: string;
  action?: () => void;
}

// ── Sort & Filter ──────────────────────────────────────────────────
/** What the application menu asks the window to do; electron/app-menu.js sends these. */
export type MenuAction =
  | 'add-folder' | 'check-updates' | 'clear-cache' | 'clear-filters' | 'close-session' | 'copy-path'
  | 'delete-all' | 'export-report' | 'find-duplicates' | 'go-to-folder' | 'mark-short-videos' | 'open-about'
  | 'open-command-palette' | 'open-directory' | 'open-documentation' | 'open-settings' | 'play-external'
  | 'regenerate-thumbnails' | 'rescan-directory' | 'reveal-video' | 'show-shortcuts' | 'show-whats-new'
  | 'toggle-group-by-folder' | 'toggle-mute' | 'toggle-privacy' | 'toggle-theme' | 'undo' | 'redo' | 'zoom-in' | 'zoom-out'
  | `sort:${SortField}` | `sort-order:${SortOrder}` | `open-recent:${string}` | `reveal-folder:${string}` | `remove-folder:${string}`;

export type SortField = 'name' | 'size' | 'duration' | 'date' | 'rating' | 'resolution' | 'fps' | 'status' | 'codec' | 'bitrate' | 'type' | 'folder';
export type PhotoSortField = 'name' | 'size' | 'resolution' | 'date' | 'rating';
export type FolderSortField = 'name' | 'size' | 'unreviewed';
export type SortOrder = 'asc' | 'desc';

export interface ViewSortState {
  sortBy: SortField;
  sortOrder: SortOrder;
  groupByFolder: boolean;
  folderSortBy: FolderSortField;
  folderSortOrder: SortOrder;
}
export type StatusFilter = 'all' | VideoStatus;
export type MediaTypeFilter = 'all' | 'videos' | 'photos';
export type MediaMode = 'videos' | 'photos' | 'both';
export type RatingFilter = 0 | 1 | 2 | 3 | 4 | 5;
export type ResolutionBucket = '4k+' | '1440p' | '1080p' | '720p' | 'sd';
export type MegapixelBucket = '24mp+' | '12mp' | '5mp' | '1mp' | '<1mp';
export type CacheLocationMode = 'centralised' | 'per-drive' | 'distributed';
export type DuplicateMatchType = 'exact' | 'phash' | 'visual' | 'mixed' | null;
export type DuplicateComparisonMode = 'phash' | 'visual';
export type DuplicateViewMode = 'rows' | 'gallery';
export type GridViewMode = 'grid' | 'list';

export interface CompareSession {
  aId: string;
  bId: string;
  candidateIds?: string[];
  syncOffsetsById?: Record<string, { offsetSecs: number; anchorMasterSecs: number }>;
  initialOffsetBSecs?: number;
  initialTimeSecs?: number;
  suggestedKeeperId?: string | null;
  duplicateGroupId?: string;
  title?: string;
  /** External/synthetic Video entries (e.g. an encoded output outside the loaded library). */
  externalVideos?: Record<string, Video>;
  /** When set, CompareView operates in Original (A) vs. Encoded (B) mode for this queue job. */
  processingJobId?: string;
  /** When true, CompareView is previewing a temporary 10-second sample encode. */
  isSampleCompare?: boolean;
  /** When true, CompareView is comparing a single clip from a multi-clip split (never trashes original). */
  isSeparateClipCompare?: boolean;
  /** When true, CompareView scopes playback/scrubbing to Pane B's clip window starting at initialTimeSecs. */
  isClipWindowCompare?: boolean;
  paneLabels?: { a: string; b: string };
}
export type DuplicateSortField = 'similarity' | 'groupSize' | 'totalSize';
export type PartialClipSortField = 'sharedLength' | 'similarity' | 'videoCount' | 'spaceToFree' | 'totalSize';
/** What a partial clip card shows, as its badge names it: Same video, Fully inside, Shares, Same sound. */
export type PartialClipKind = 'sameVideo' | 'excerpt' | 'contains' | 'sameSound';
export type DuplicateScope = 'all' | 'filtered';
export type DuplicateSamplingWindow = 'even' | '25-75' | '20-80' | '15-85' | 'custom';

export interface FeatureSettings {
  ratings: boolean;
  favorites: boolean;
  bookmarks: boolean;
  codecBadges: boolean;
  compatibilityCheck: boolean;
  globalMute: boolean;
  nextUndecided: boolean;
}

export interface DuplicateSettings {
  enabled: boolean;
  runAfterScan: boolean;
  comparisonMode: DuplicateComparisonMode;
  sampleCount: 1 | 2 | 3 | 4 | 5 | 7 | 9;
  defaultScope: DuplicateScope;
  protectKeep: boolean;
  protectSkipped: boolean;
  keeperOrder: string[];
  codecOrder: string[];
  samplingWindow: DuplicateSamplingWindow;
  customStartPercent: number;
  customEndPercent: number;
  similarityThreshold?: number;
  finalSimilarityThreshold: number;
  separateSimilarityThresholds: boolean;
  phashSimilarityThreshold: number;
  visualSimilarityThreshold: number;
  phashFirstSampleOnly: boolean;
  durationTolerancePercent: number;
  requireEverySample: boolean;
  compareFlipped: boolean;
  matchBlackBars: boolean;
  skipBlankFrames: boolean;
  matchPartlyUnreadable: boolean;
  minComparedSamples: 'auto' | 1 | 2 | 3;
  /** 'auto': pairs up to nearMissRange points below the similarity value are double-checked (pHash). */
  verifyNearMatches: 'auto' | 'off';
  nearMissRange: 5 | 10 | 15 | 20 | 25 | 30;
  /** Visual similarity: the pHash similarity each compared sample also needs, or 'off'. */
  visualOutlineCheck: 'off' | 70 | 75 | 80 | 85 | 90;
  /** 'sound': the sidebar offers Find partial clips, which reads the sound of every video once. */
  partialClips: 'off' | 'sound';
  /** Percent of the shorter video the shared sound must cover (or five minutes) to be checked. */
  partialClipMinShare: number;
  /** Sound found in more than this many other videos is common sound and is not searched. */
  partialClipCommonLimit: number;
  /**
   * Seconds at the start or end of a video (at most a tenth of it) that may be missing from the other
   * video without counting: intros and outros. Only labels results; the search does not use it.
   */
  partialClipEdgeSecs: number;
  /** Experimental: partial clip cards suggest a keeper and the videos that can go. */
  partialClipKeeper: boolean;
  maxSamplingDuration: number;
  retryFailedFingerprintExtraction: boolean;
  checkpointIntervalMinutes: number;
  ignoredDuplicatePairs: string[];
  phashDefaultApplied?: boolean;
  averageSamplesDefaultApplied?: boolean;
  visualCorrelationDefaultApplied?: boolean;
}

/** An accepted pair inside a duplicate group, with the score and evidence the group used. */
export interface DuplicateGroupPair {
  aId: string;
  bId: string;
  similarity: number;
  matchType: 'exact' | 'phash' | 'visual';
  comparedSamples?: number | null;
  confidence?: 'normal' | 'low';
  static?: boolean;
  borderAdjusted?: boolean;
  flipped?: boolean;
  partialFingerprint?: boolean;
  timingAdjusted?: boolean;
}

export interface DuplicateGroup {
  id: string;
  videoIds: string[];
  /** Weakest matched pair in the group; the value the similarity threshold tests. */
  similarity: number;
  averageSimilarity?: number;
  matchType: Exclude<DuplicateMatchType, null>;
  suggestedKeeperId: string | null;
  manualSuggestedKeeperId?: string | null;
  reason: string;
  exactVideoIds?: string[];
  /** A matched pair in the group shows (nearly) the same picture at every sample in both videos. */
  static?: boolean;
  /** Fewest samples compared in any similarity match of the group; null for exact-only groups. */
  comparedSamples?: number | null;
  /** 'low' when a match was decided by one sample or a static pair. */
  confidence?: 'normal' | 'low';
  /** 'exact' for byte-identical files only; 'sameSpan' when similarity matches are part of the group. */
  relation?: 'exact' | 'sameSpan';
  /** Samples per video in the run that found the group. */
  sampleCount?: number;
  /** A match only reached the threshold with a video cut to the picture inside its black bars. */
  borderAdjusted?: boolean;
  /** A match used the mirrored picture. */
  flipped?: boolean;
  /** A video was compared without the samples that could not be read. */
  partialFingerprint?: boolean;
  /** A match was only found after the sample times were corrected for a copy that starts a moment earlier or later. */
  timingAdjusted?: boolean;
  /** How far the members' lengths differ, when it is more than 1 second and 1 percent. */
  durationDifferenceSecs?: number | null;
  /** The keeper rule that decided, or 'path' when nothing else did. */
  keeperRule?: string | null;
  /** The deciding rule only separates copies whose picture does not differ (size, codec, path). */
  keeperTieBreak?: boolean;
  /** Per member other than the suggested keeper: why it was not suggested. */
  keeperReasons?: Record<string, string>;
  /** Per member with fingerprint data: sample positions it could not read (empty when all were read). */
  unreadableSamples?: Record<string, Array<{ index: number; percent: number | null }>>;
  /** Per member with black bars: the picture inside them, which the resolution rule compares. */
  pictureSizes?: Record<string, { width: number; height: number }>;
  /** The accepted pairs between members; a group is rebuilt from these when members or pairs go away. */
  pairs?: DuplicateGroupPair[];
}

/** The session stored duplicate results belong to: its folders, subfolder choice and run scope. */
export interface DuplicateResultsSession {
  folders: string[];
  includeSubfolders: boolean;
  scope: 'all' | 'filtered';
}

/** What is kept of a duplicate run between sessions: IDs, scores and choices, never paths. */
export interface StoredDuplicateResults {
  version: 1;
  createdAt: number;
  settingsKey: string;
  scope: 'all' | 'filtered';
  /** Every video that took part, with the size and modification time it had. */
  videos: Array<{ id: string; sizeBytes: number; date: number }>;
  groups: Array<Pick<DuplicateGroup, 'id' | 'videoIds' | 'manualSuggestedKeeperId' | 'sampleCount' | 'matchType' | 'unreadableSamples' | 'pictureSizes'> & {
    pairs: DuplicateGroupPair[];
  }>;
  /** The last Find partial clips of the session, when one ran. */
  partialClips?: PartialClip[];
}

export type LoadedDuplicateResults =
  | { status: 'ok'; results: StoredDuplicateResults }
  | { status: 'outdated' }
  | { status: 'none' };

export interface DuplicateProgress {
  stage: 'Preparing' | 'Building fingerprints' | 'Checking exact matches' | 'Comparing pHashes' | 'Verifying matches' | 'Finding candidates' | 'Confirming visual matches' | 'Building groups'
    | 'Reading sound' | 'Searching partial clips' | 'Checking pictures' | 'Done' | 'Cancelled' | 'Error';
  current: number;
  total: number;
  message?: string;
}

export interface DuplicateResult {
  status: 'ok' | 'cancelled' | 'error';
  /** Identity of the matching settings of the run; stored results with another key are discarded. */
  settingsKey?: string;
  groups?: DuplicateGroup[];
  videos?: Array<Pick<Video, 'id' | 'duplicateGroupId' | 'duplicateSimilarity' | 'duplicateMatchType' | 'duplicateSuggestedKeeper' | 'duplicateExact' | 'duplicateGroupSize' | 'duplicateMatchReason'>>;
  stats?: {
    groupCount: number;
    duplicateVideoCount: number;
    exactGroupCount: number;
    similarityGroupCount: number;
    /** Near misses double-checked with frames around the sample times; absent when that is off. */
    verification?: DuplicateVerificationStats;
  };
  error?: string;
}

/** One shared stretch of a partial clip: where it starts in each video, and what pictures showed. */
export interface PartialClipSegment {
  startA: number;
  startB: number;
  lengthSecs: number;
  soundSimilarity: number;
  pictureState: 'confirmed' | 'differentPicture' | 'unconfirmed';
  pictureSimilarity: number | null;
}

/**
 * Two videos that share stretches. 'partial': sound and pictures match, so one contains part of the
 * other. 'audioOnly': only the sound matches; the pictures differ or could not be checked.
 */
export interface PartialClip {
  aId: string;
  bId: string;
  relation: 'partial' | 'audioOnly';
  state: 'confirmed' | 'differentPicture' | 'unconfirmed';
  shorterId: string;
  segments: PartialClipSegment[];
  /** Share of the shorter video the stretches cover. */
  coverage: number | null;
  soundSimilarity: number;
  pictureSimilarity: number | null;
}

export interface PartialClipResult {
  status: 'ok' | 'cancelled' | 'error';
  clips?: PartialClip[];
  settingsKey?: string;
  stats?: {
    videos: number;
    soundRead: number;
    candidates: number;
    /** Videos with sound found in more than partialClipCommonLimit others, which was not searched. */
    commonSoundVideos: number;
    partial: number;
    audioOnly: number;
  } | null;
  error?: string;
}

export interface DuplicateVerificationStats {
  candidates: number;
  accepted: number;
  rejected: number;
  unverifiable: number;
  /** Not checked yet; a later run, or Check remaining near misses, checks them. */
  pending: number;
  /** Weaker near misses beyond the list a run keeps; no run checks them, a smaller near-miss range drops them. */
  unlisted: number;
  complete: boolean;
  /** More near misses than five per video: many videos in this library resemble each other. */
  manyNearMisses: boolean;
}

// ── Undo Entry ─────────────────────────────────────────────────────
export interface FolderFilter {
  path: string;
  includeSubfolders: boolean;
}

/** One edit in the undo history: undo applies each `before`, redo each `after`. */
export interface UndoEntry {
  /** What the edit did, for the menu and the toast, such as "Keep · beach.mp4". */
  label: string;
  changes: Array<{ videoId: string; before: VideoReviewChanges; after: VideoReviewChanges }>;
  previousIndex?: number;
  previousStatus?: VideoStatus;
  previousStatuses?: Record<string, VideoStatus>;
  movedFiles?: Array<{
    videoSnapshot: Video;
    fromPath: string;
    toPath: string;
    newId?: string | null;
    wasInReviewScopeIndex?: number;
  }>;
}

// ── Settings ───────────────────────────────────────────────────────
/** The loaded folders and whether their subfolders are scanned. */
export interface SavedSession {
  folders: string[];
  includeSubfolders: boolean;
}

export interface RecentSession extends SavedSession {
  openedAt: number;
}

import type { Keybind } from './keybinds';
import type { QueuedAction } from './actionQueue';

export type { QueuedAction };

export type ColorTheme = 'dark' | 'light';
export type PhotoSpacebarAction = 'fullscreen' | 'external';

export interface ShootGroupingSettings {
  defaultModelId: string;
  hybridModels: [string, string];
  defaultTightness: number;
  useExifDates: boolean;
  useGpuAcceleration: boolean;
}

export interface AppSettings {
  theme: ColorTheme;
  cacheLocation: CacheLocationMode;
  centralCachePath: string | null;
  perDriveCachePaths: Record<string, string>;
  autoPruneMissingSubfolderCache: boolean;
  removeEmptyFoldersAfterDelete: boolean;
  /** Experimental, off by default: scan through symbolic links and directory junctions; read by the main process at scan time. */
  followLinks: boolean;
  thumbsPerVideo: 1 | 2 | 4 | 6 | 9;
  defaultCardScale: number;
  defaultSortBy: SortField;
  defaultSortOrder: SortOrder;
  defaultGroupByFolder: boolean;
  keepReviewControlsVisible: boolean;
  seekStepSecs: number;
  photoSpacebarAction: PhotoSpacebarAction;
  wheelSeek: boolean;
  wheelSeekSensitivity: number;
  loopPlayback: boolean;
  maxConcurrent: number | 'auto';
  cpuThreadsLimited: boolean;
  /** How to select several cards: Shift-click a range, drag over them, or both. */
  selectionGesture: 'shift' | 'drag' | 'both';
  skipIntroDelaySecs: number;
  /** Videos shorter than this many seconds get one thumbnail; 0 gives every video the full set. */
  singleThumbnailBelowSecs: number;
  /** Version whose What's New was last shown, so the window appears once per update. */
  lastSeenVersion?: string;
  hardwareAccel: boolean;
  keepAwakeWhileProcessing: boolean;
  /** Windows 11 only; temporary while the look is evaluated. */
  micaTitleBar: boolean;
  /** Reopened at startup when `reopenLastSession` is on; null after Close Session. */
  lastSession: SavedSession | null;
  /** Newest first. */
  recentSessions: RecentSession[];
  reopenLastSession: boolean;
  rememberWindowSize: boolean;
  /** Optional default starting folder for directory pickers when no folder has been picked in the current session. */
  defaultDirectory: string | null;
  autoUpdates: boolean;
  globalMute: boolean;
  features: FeatureSettings;
  duplicates: DuplicateSettings;
  shootGrouping: ShootGroupingSettings;
  folderHotkeys: Partial<Record<FolderHotkeySlot, FolderHotkeyConfig>>;
  // Review mode — context-independent
  keyKeep: Keybind;
  keyDelete: Keybind;
  keySkip: Keybind;
  keyReset: Keybind;
  keyUndo: Keybind;
  keyPlay: Keybind;
  keyEnterPlay: Keybind;
  keyExternalPlayer: Keybind;
  keyNextUndecided: Keybind;
  // Review mode — not playing
  keyPrevVideo: Keybind;
  keyNextVideo: Keybind;
  // Review mode — playing
  keySeekBack: Keybind;
  keySeekForward: Keybind;
  keySpeedDown: Keybind;
  keySpeedUp: Keybind;
  keyBookmark: Keybind;
  keyFavorite: Keybind;
  keyRatingUp: Keybind;
  keyRatingDown: Keybind;
  // Global
  keyShowHelp: Keybind;
  keyGlobalMute: Keybind;
  keyToggleTheme: Keybind;
  keySearch: Keybind;
  keyComparePrevGroup: Keybind;
  keyCompareNextGroup: Keybind;
  keyCompareKeepA: Keybind;
  keyCompareKeepBoth: Keybind;
  keyCompareKeepB: Keybind;
}

// ── Store State ────────────────────────────────────────────────────
export interface VideoStore {
  // Directory
  directory: string | null;
  directories: string[];
  includeSubfolders: boolean;
  mediaMode: MediaMode;

  // Videos
  videos: Video[];
  videosById: Record<string, Video>;
  filteredVideos: Video[];

  // Scanning
  isScanning: boolean;
  /** The folders of a session opened from the cache are being walked for changes (ADR-0008). */
  isVerifying: boolean;
  scanProgress: ScanProgress;
  isDeleting: boolean;

  // Thumbnail generation
  isGenerating: boolean;
  genProgress: ThumbProgress;

  // Queued long-running actions
  queuedActions: QueuedAction[];

  // Filters & Sort
  searchQuery: string;
  statusFilter: StatusFilter;
  mediaTypeFilter: MediaTypeFilter;
  sortBy: SortField;
  sortOrder: SortOrder;
  photoSortBy: PhotoSortField;
  photoSortOrder: SortOrder;
  minSizeFilter: number;
  maxSizeFilter: number | null;
  minDurationFilter: number;
  maxDurationFilter: number | null;
  /** One folder of the grid, or also everything below it (the title bar path). */
  folderFilter: FolderFilter | null;
  minRatingFilter: RatingFilter;
  favoritesFilter: boolean;
  incompatibleFilter: boolean;
  duplicateFilter: boolean;
  resolutionFilter: ResolutionBucket[];
  megapixelFilter: MegapixelBucket[];
  minMegapixelsFilter: number;
  maxMegapixelsFilter: number | null;
  groupByFolder: boolean;
  folderSortBy: FolderSortField;
  folderSortOrder: SortOrder;

  // Settings
  settings: AppSettings;
  isSettingsModalOpen: boolean;
  deleteStagingOpen: boolean;

  // View Mode
  reviewMode: boolean;
  reviewIndex: number;
  reviewScopeIds: string[] | null;
  reviewAutoPlay: boolean;
  /** A pending jump to a moment of a video; each request has a new requestId so repeated clicks seek again. */
  reviewSeekRequest: ReviewSeekRequest | null;
  clearReviewSeekRequest: () => void;
  activeReviewVideoPath: string | null;
  /** Asks the grid to scroll to a folder; the id makes a repeated request for the same folder count. */
  /** Folder of the grid's topmost visible folder header, for the title bar; null without headers. */
  gridTopFolder: string | null;
  gridFolderJump: { folderPath: string; id: number } | null;
  gridVideoJump: { videoId: string; id: number } | null;
  duplicateGroupsMode: boolean;
  duplicateGroups: DuplicateGroup[];
  /** Where the groups on screen came from; null when there is no result to store. */
  duplicateRun: DuplicateRunInfo | null;
  /** Result of the last Find partial clips in this session; null before one ran. */
  partialClips: PartialClip[] | null;
  /** Videos whose common sound the last Find partial clips of this session skipped; 0 after a restore. */
  partialClipsCommonSound: number;
  /** The duplicate view shows the partial clips instead of the groups. */
  partialClipsMode: boolean;
  duplicateProgress: DuplicateProgress | null;
  isFindingDuplicates: boolean;
  duplicateViewMode: DuplicateViewMode;
  duplicatePathFilter: string;
  duplicateMinSimilarity: number;
  duplicateSortBy: DuplicateSortField;
  duplicateSortOrder: SortOrder;
  partialClipSortBy: PartialClipSortField;
  partialClipSortOrder: SortOrder;
  /** The kinds of partial clip card the list is limited to; none chosen shows all. */
  partialClipKinds: Record<PartialClipKind, boolean>;
  /** Keepers chosen by hand among copies of one video, by partialClipCopyKey of those copies. */
  partialClipKeepers: Record<string, string>;
  duplicateScrollTop: number;
  /** Review's place in its scope, for the title bar; null outside Review and on its finished screen. */
  reviewPosition: { index: number; total: number } | null;
  /** The duplicate group, or partial clip entry, at the top of the list and how many are shown, for the title bar. */
  duplicatePosition: { group: number; total: number } | null;
  duplicateGroupJump: { index: number; id: number } | null;
  /** The method the last duplicate run this session used; the setting may have changed since. */
  lastDuplicateMethod: DuplicateComparisonMode | null;
  gridSelectionIds: Set<string>;
  gridSelectionAnchorId: string | null;
  gridViewMode: GridViewMode;
  viewSortState: Record<GridViewMode, ViewSortState>;
  compareSession: CompareSession | null;
  // Card sizing
  cardScale: number;

  // Undo
  undoStack: UndoEntry[];
  redoStack: UndoEntry[];
  /** The videos the last undo or redo changed, for Review to show; the id makes each one count. */
  historyJump: { videoIds: string[]; id: number } | null;

  // Statistics
  stats: VideoStats;
  sidebarAggregates: SidebarAggregates;

  // Notifications
  toasts: ToastNotification[];

  /** `folderKey`s of recent-session folders found unreachable at startup or when opened. */
  unreachableFolders: ReadonlySet<string>;
  /** Sessions currently open in this app run for quick switching via the folder pulldown. */
  openSessions: SavedSession[];

  // Photo shoot grouping
  shootGroupsMode: boolean;
  processingQueueMode: boolean;
  processingQueue: ProcessingQueueSnapshot | null;
  processingProfiles: ProcessingProfile[];
  processingSettings: ProcessingSettings | null;
  sendToQueueVideos: Video[] | null;
  shootGroups: ShootGroup[];
  shootUngroupedIds: string[];
  shootGroupingTightness: number;
  shootGroupingUsedAiModel: boolean;
  shootActiveModelId: string;
  shootModelAvailable: boolean;
  shootModels: ShootModelStatus[];
  isGroupingShoots: boolean;
  shootGroupingProgress: ShootGroupingProgress | null;

  // Actions
  setDirectory: (dir: string | null) => Promise<void>;
  addDirectory: (dir: string) => void;
  setDirectories: (dirs: string[]) => Promise<void>;
  /** Loads `available` (default: all of the session's folders) and remembers the whole session. */
  openSession: (session: SavedSession, available?: string[]) => Promise<void>;
  /** Opens a saved session's reachable folders and reports the rest; false when none can be opened. */
  reopenSession: (session: SavedSession) => Promise<boolean>;
  /** Removes a session from the open-sessions switcher list. */
  removeOpenSession: (folders: string[]) => void;
  /** Unloads one of several loaded folders; its videos are dropped in place when nothing is running. */
  removeDirectory: (dir: string) => Promise<void>;
  /** Records which folders could and could not be reached, for the recent-session lists. */
  markFolderReachability: (reachable: string[], missing: string[]) => void;
  setIncludeSubfolders: (val: boolean) => void;
  setMediaMode: (mode: MediaMode) => void;
  /** keepView: keep Review and the selection (a background check's result), instead of starting over. */
  setVideos: (videos: Video[], options?: { keepView?: boolean }) => void;
  updateVideoThumbnailsBatch: (batch: ThumbReadyEvent[]) => void;
  setVideoStatus: (videoId: string, status: VideoStatus) => void;
  applyStatusEdits: (label: string, edits: Array<{ videoId: string; status: VideoStatus }>) => void;
  /** Sets the videos to Pending and clears their bookmarks, and their rating and favourite when shown. */
  resetVideoDecisions: (videoIds: string[]) => void;
  /** Reverts the newest edit and says so in a toast; null when there is nothing to undo. */
  undo: () => UndoEntry | null;
  /** Applies the newest undone edit again; null when there is nothing to redo. */
  redo: () => UndoEntry | null;
  setSearchQuery: (query: string) => void;
  setStatusFilter: (filter: StatusFilter) => void;
  setMediaTypeFilter: (filter: MediaTypeFilter) => void;
  setSortBy: (sortBy: SortField, sortOrder?: SortOrder) => void;
  setSortOrder: (sortOrder: SortOrder) => void;
  setPhotoSortBy: (sortBy: PhotoSortField) => void;
  setPhotoSortOrder: (sortOrder: SortOrder) => void;
  setMinSizeFilter: (minSize: number) => void;
  setSizeFilterRange: (minSize: number, maxSize: number | null) => void;
  setMinDurationFilter: (seconds: number) => void;
  setDurationFilterRange: (minSeconds: number, maxSeconds: number | null) => void;
  setFolderFilter: (filter: FolderFilter | null) => void;
  setMinRatingFilter: (rating: RatingFilter) => void;
  setFavoritesFilter: (val: boolean) => void;
  setIncompatibleFilter: (val: boolean) => void;
  setDuplicateFilter: (val: boolean) => void;
  toggleResolutionFilter: (bucket: ResolutionBucket) => void;
  setResolutionFilter: (buckets: ResolutionBucket[]) => void;
  toggleMegapixelFilter: (bucket: MegapixelBucket) => void;
  setMegapixelFilter: (buckets: MegapixelBucket[]) => void;
  setMegapixelsFilterRange: (minMp: number, maxMp: number | null) => void;
  clearFilters: () => void;
  setGroupByFolder: (val: boolean) => void;
  setGridTopFolder: (folderPath: string | null) => void;
  requestGridFolderJump: (folderPath: string) => void;
  /** Selects the video and scrolls the grid to it. */
  requestGridVideoJump: (videoId: string) => void;
  setFolderSortBy: (sortBy: FolderSortField) => void;
  setFolderSortOrder: (order: SortOrder) => void;
  setIsScanning: (val: boolean) => void;
  setIsVerifying: (val: boolean) => void;
  setIsDeleting: (val: boolean) => void;
  setScanProgress: (progress: ScanProgress) => void;
  setIsGenerating: (val: boolean) => void;
  setGenProgress: (progress: ThumbProgress) => void;
  setReviewMode: (val: boolean) => void;
  setReviewIndex: (idx: number) => void;
  setReviewScopeIds: (ids: string[] | null) => void;
  setReviewAutoPlay: (val: boolean) => void;
  setActiveReviewVideoPath: (path: string | null) => void;
  setDuplicateGroupsMode: (val: boolean) => void;
  setDuplicateGroups: (groups: DuplicateGroup[]) => void;
  setManualDuplicateKeeper: (groupId: string, videoId: string | null) => void;
  /** `run` names the videos that took part and the scope, so the result can be stored. */
  applyDuplicateResult: (result: DuplicateResult, run?: { videos: Video[]; scope: DuplicateScope }) => void;
  /** Brings back the stored groups of the open session after its scan. */
  restoreDuplicateResults: () => Promise<LoadedDuplicateResults['status'] | 'skipped'>;
  addIgnoredDuplicatePairs: (pairKeys: string[]) => void;
  /** Shows the result of Find partial clips; `run` describes it for storage when no duplicate run did. */
  applyPartialClips: (clips: PartialClip[], run?: { videos: Video[]; scope: 'all' | 'filtered'; settingsKey?: string }, commonSoundVideos?: number) => void;
  setPartialClipsMode: (mode: boolean) => void;
  /** Marks each pair as not a match and takes it off the partial clip list. */
  dismissPartialClips: (pairs: Array<{ aId: string; bId: string }>) => void;
  removeIgnoredDuplicatePairs: (pairKeys: string[]) => void;
  clearIgnoredDuplicatePairs: () => void;
  setDuplicateProgress: (progress: DuplicateProgress | null) => void;
  setIsFindingDuplicates: (val: boolean) => void;
  enqueueAction: (action: QueuedAction) => boolean;
  removeQueuedAction: (id: string) => void;
  shiftQueuedAction: () => QueuedAction | null;
  clearQueuedActions: () => void;
  setDuplicateViewMode: (mode: DuplicateViewMode) => void;
  setGridViewMode: (mode: GridViewMode) => void;
  openCompare: (aId: string, bId: string, options?: Omit<CompareSession, 'aId' | 'bId'>) => void;
  closeCompare: () => void;
  setDuplicatePathFilter: (pathFilter: string) => void;
  setDuplicateMinSimilarity: (similarity: number) => void;
  setDuplicateSortBy: (sortBy: DuplicateSortField) => void;
  setDuplicateSortOrder: (order: SortOrder) => void;
  setPartialClipSortBy: (sortBy: PartialClipSortField) => void;
  setPartialClipSortOrder: (order: SortOrder) => void;
  togglePartialClipKind: (kind: PartialClipKind) => void;
  /** Chooses the keeper among `copyIds`; null goes back to the suggested one. */
  setPartialClipKeeper: (copyIds: string[], videoId: string | null) => void;
  setDuplicateScrollTop: (scrollTop: number) => void;
  setReviewPosition: (position: { index: number; total: number } | null) => void;
  setDuplicatePosition: (position: { group: number; total: number } | null) => void;
  /** Scrolls the duplicate list to the group (or partial clip entry) at this index among the shown ones. */
  requestDuplicateGroupJump: (index: number) => void;
  setLastDuplicateMethod: (method: DuplicateComparisonMode) => void;
  clearDuplicateListFilters: () => void;
  setShootGroupsMode: (val: boolean) => void;
  setProcessingQueueMode: (val: boolean) => void;
  setProcessingQueue: (queue: ProcessingQueueSnapshot | null) => void;
  setProcessingProfiles: (profiles: ProcessingProfile[]) => void;
  setProcessingSettings: (settings: ProcessingSettings | null) => void;
  openSendToQueueModal: (videos: Video[]) => void;
  closeSendToQueueModal: () => void;
  refreshProcessingState: () => Promise<void>;
  replaceVideoWithEncoded: (originalPath: string, encodedVideo: Video, options?: { skipThumbnailGen?: boolean }) => Video | null;
  addKeptEncodedToLibrary: (encodedVideo: Video, options?: { skipThumbnailGen?: boolean }) => Video | null;
  renameVideoFile: (videoId: string, newName: string) => Promise<{ ok: boolean; error?: string; newFilename?: string }>;
  batchRenameFiles: (
    items: Array<{ videoId: string; newName: string }>,
  ) => Promise<{
    ok: boolean;
    renamedCount: number;
    renamed: Array<{ oldId: string; newId: string; oldFilename: string; newFilename: string }>;
    error?: string;
  }>;
  renameFolder: (
    folderPath: string,
    newFolderName: string,
  ) => Promise<{
    ok: boolean;
    oldFolderPath?: string;
    newFolderPath?: string;
    newFolderName?: string;
    migratedCount: number;
    error?: string;
  }>;
  setIsGroupingShoots: (val: boolean) => void;
  setShootGroupingProgress: (progress: ShootGroupingProgress | null) => void;
  setShootModelAvailable: (available: boolean) => void;
  setShootModels: (models: ShootModelStatus[]) => void;
  setShootActiveModelId: (modelId: string) => void;
  setShootGroupingTightness: (tightness: number) => void;
  applyShootGroupingResult: (result: Pick<ShootGroupingResult, 'groups' | 'ungroupedIds' | 'usedAiModel' | 'activeModelId' | 'modelAvailable' | 'models'>, options?: { openView?: boolean; preserveManual?: boolean }) => void;
  renameShootGroup: (groupId: string, name: string) => void;
  createShootGroup: (name: string, photoIds: string[]) => string | null;
  mergeShootGroups: (sourceGroupId: string, targetGroupId: string) => void;
  removePhotoFromShootGroup: (groupId: string, photoId: string) => void;
  removePhotosFromShootGroups: (photoIds: string[]) => void;
  movePhotoToShootGroup: (photoId: string, targetGroupId: string) => void;
  movePhotosToShootGroup: (photoIds: string[], targetGroupId: string) => void;
  addKeptPhotosToShoot: (target: { kind: 'existing'; groupId: string } | { kind: 'new'; name: string }) => { count: number; groupId: string; groupName: string } | null;
  reviewShootGroup: (groupId: string, startPhotoId?: string) => void;
  moveShootGroupToSubdirectory: (groupId: string, subfolderName: string) => Promise<boolean>;
  moveKeptVideosToFolder: (targetFolder: string, options?: { preserveSubfolders?: boolean }) => Promise<boolean>;
  copyKeptVideosToFolder: (targetFolder: string, options?: { preserveSubfolders?: boolean }) => Promise<boolean>;
  setGridSelectionIds: (ids: Set<string> | ((prev: Set<string>) => Set<string>)) => void;
  setGridSelectionAnchorId: (videoId: string | null) => void;
  clearGridSelection: () => void;
  enterReviewAndPlay: (videoId: string, scopeIds?: string[], options?: { startAt?: number }) => void;
  setCardScale: (scale: number) => void;
  advanceReview: () => void;
  removeDeletedVideos: (deletedPaths: string[]) => void;
  moveVideosToHotkeyFolder: (slot: FolderHotkeySlot, videoIds?: string[]) => Promise<boolean>;
  addBookmark: (videoId: string, time: number) => void;
  removeBookmark: (videoId: string, time: number) => void;
  clearRecentSessions: () => void;
  removeRecentSession: (folders: string[]) => void;
  setVideoStatusesBatch: (videoIds: string[], status: VideoStatus) => void;
  setVideoRating: (videoId: string, rating: 0 | 1 | 2 | 3 | 4 | 5) => void;
  toggleFavorite: (videoId: string) => void;
  pushToast: (toast: ToastInput | string, kind?: ToastKind) => void;
  dismissToast: (id: number) => void;
  /** Holds a toast open while the pointer or keyboard focus is on it; resume continues the countdown. */
  pauseToast: (id: number) => void;
  resumeToast: (id: number) => void;
  clearToasts: () => void;

  // Settings Actions
  setIsSettingsModalOpen: (val: boolean) => void;
  setDeleteStagingOpen: (open: boolean) => void;
  updateSettings: (newSettings: Partial<AppSettings>) => void;
  saveSettings: () => Promise<void>;
  loadSettings: () => Promise<void>;
}

// ── Auto-update ────────────────────────────────────────────────────
export type UpdateStatus = 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'scheduled' | 'deferred' | 'up-to-date' | 'error';

export interface UpdateInfo {
  status: UpdateStatus;
  version?: string;
  percent?: number;
  message?: string;
}

export type DistributionChannel = 'direct' | 'microsoft-store';

export interface DistributionInfo {
  channel: DistributionChannel;
}

export interface CacheLocationInfo {
  mode: CacheLocationMode;
  locations: Array<{
    label: string;
    path: string;
    ownership: 'package' | 'profile' | 'external';
    available: boolean;
    disposableOnReset: boolean;
  }>;
}

export interface LegacyInstallStatus {
  installed: boolean;
  eligible?: boolean;
  promptDismissed?: boolean;
  versionRelation?: 'older' | 'same' | 'newer' | 'unknown';
  displayName?: string;
  version?: string | null;
  installLocation?: string;
  uninstallerPath?: string;
  registryKey?: string;
}

export interface PerfCounterSample {
  count: number;
  total: number;
  max: number;
}

export interface PerfTimingSample {
  count: number;
  totalMs: number;
  maxMs: number;
  totalItems: number;
}

export interface PerfRunSnapshot {
  id: number;
  name: string;
  meta: Record<string, unknown>;
  extra: Record<string, unknown>;
  durationMs: number;
  counters: Record<string, PerfCounterSample>;
  timings: Record<string, PerfTimingSample>;
  /** How long the main process was held up during the run, in ms. */
  eventLoopDelay: { maxMs: number; p99Ms: number; meanMs: number };
  finishedAt: number;
}

export interface PerformanceStatsSnapshot {
  counters: Record<string, PerfCounterSample>;
  timings: Record<string, PerfTimingSample>;
  latestRuns: Record<string, PerfRunSnapshot>;
}

export interface RendererPerformanceSnapshot {
  counters: Record<string, PerfCounterSample>;
  timings: Record<string, PerfTimingSample>;
  latestRuns: Record<string, never>;
}

export interface RendererMemorySnapshot {
  jsHeapSizeLimit: number;
  totalJSHeapSize: number;
  usedJSHeapSize: number;
}

export interface MainProcessMemorySnapshot {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
}

export interface ElectronProcessMemorySnapshot {
  privateKb: number | null;
  residentSetKb: number | null;
  sharedKb: number | null;
}

export interface AppProcessMetricSnapshot {
  cpuPercent: number;
  creationTime: number;
  memory: ElectronProcessMemorySnapshot;
  pid: number;
  serviceName: string;
  type: string;
}

export interface MainIdleDiagnosticsSnapshot {
  activeBatchIntervalCount: number;
  activeCacheRootCount: number;
  activeDuplicateRun: boolean;
  appMetrics: AppProcessMetricSnapshot[];
  eventLoopUtilization: number | null;
  knownVideoCount: number;
  loadedRootCount: number;
  memory: MainProcessMemorySnapshot;
  pid: number;
  rendererMemory: ElectronProcessMemorySnapshot | null;
  rendererProcessId: number | null;
  timestamp: number;
  windowMinimized: boolean;
  windowVisible: boolean;
}

export interface RendererIdleDiagnosticsSnapshot {
  hidden: boolean;
  memory: RendererMemorySnapshot | null;
  mountedVideoCardCount: number;
  perf: RendererPerformanceSnapshot;
  timestamp: number;
  videoElementCount: number;
  visibilityState: DocumentVisibilityState | 'unknown';
}

export interface IdleDiagnosticsSnapshot {
  main: MainIdleDiagnosticsSnapshot | undefined;
  renderer: RendererIdleDiagnosticsSnapshot;
}

/** Payload for initiating an OS drag-out of one or more video files. */
export interface StartFileDragPayload {
  filePaths: string[];
  thumbnailPath?: string | null;
}

/** Bundled legal documents the About panel can open. */
export interface ShootGroup {
  id: string;
  name: string;
  suggestedFolderName: string;
  photoIds: string[];
  avgSimilarity: number;
  dateRange: { start: number; end: number } | null;
  /** True when the user manually created, renamed, merged, split, or edited this shoot. */
  isManual?: boolean;
}

export interface ShootEmbeddingCacheStats {
  count: number;
  sizeBytes: number;
}

export interface ShootModelStatus {
  available: boolean;
  modelId: string;
  label?: string;
  shortLabel?: string;
  description?: string;
  sizeBytes: number;
  expectedSizeMb: number;
  precision?: 'q8' | 'fp16';
  q8Available?: boolean;
  q8SizeBytes?: number;
  fp16Available?: boolean;
  fp16SizeBytes?: number;
  path?: string;
  isHybrid?: boolean;
  componentModelIds?: string[];
  models?: ShootModelStatus[];
  embeddingCache?: ShootEmbeddingCacheStats;
}

export interface ShootGroupingProgress {
  phase: 'downloading' | 'embedding' | 'clustering';
  current: number;
  total: number;
  percent?: number;
  message?: string;
}

export interface ShootGroupingResult {
  status: 'ok' | 'cancelled' | 'error';
  groups?: ShootGroup[];
  ungroupedIds?: string[];
  usedAiModel?: boolean;
  activeModelId?: string;
  modelAvailable?: boolean;
  models?: ShootModelStatus[];
  threshold?: number;
  stats?: {
    totalPhotos: number;
    cachedCount: number;
    computedCount: number;
    durationMs: number;
  };
  error?: string;
}

export interface ReclusterShootResult {
  status: 'ok';
  groups: ShootGroup[];
  ungroupedIds: string[];
  usedAiModel: boolean;
  activeModelId?: string;
  threshold: number;
}

export type LegalFileName = 'license' | 'notices';

// ── Processing & Encoding Queue ────────────────────────────────────
export type ProcessingToolId = 'handbrake-cli' | 'ffmpeg-video' | string;
export type ProcessingBinarySource = 'override' | 'homebrew' | 'system' | 'path' | 'bundled' | 'missing';
export type ProcessingDestinationMode = 'side_by_side' | 'fixed_folder';
export type ProcessingOverwritePolicy = 'keep_both' | 'overwrite' | 'ask';
export type ProcessingJobStatus = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface ProcessingBinaryInfo {
  tool: 'handbrake-cli' | 'ffmpeg' | 'ffprobe';
  found: boolean;
  path: string | null;
  source: ProcessingBinarySource;
  version: string | null;
  error?: string | null;
}

export interface HandBrakePresetInfo {
  name: string;
  category: string;
  description: string;
  fileFormat: string | null;
  isUserPreset: boolean;
}

export interface ProcessingToolsStatus {
  binaries: {
    handbrakeCli: ProcessingBinaryInfo;
    ffmpeg: ProcessingBinaryInfo;
    ffprobe: ProcessingBinaryInfo;
  };
  capabilities: {
    handbrakeCli: {
      toolId: 'handbrake-cli';
      encoders: string[];
      guiPresetsFile: string | null;
      userPresets: HandBrakePresetInfo[];
      presets: HandBrakePresetInfo[];
    } | null;
    ffmpeg: {
      toolId: 'ffmpeg-video';
      encoders: string[];
    } | null;
  };
}

export interface ProcessingProfile {
  id: string;
  name: string;
  isBuiltIn: boolean;
  toolId: ProcessingToolId;
  mediaType: 'video' | 'photo';
  processingMode: 'encode' | 'remux';
  handbrakeMode: 'gui_preset' | 'json_preset' | 'structured';
  handbrakePresetName: string;
  handbrakePresetFile: string;
  videoCodec: 'hevc' | 'avc' | 'av1';
  encoderBackend: 'hardware' | 'software';
  explicitEncoder?: string;
  use10Bit: boolean;
  hardwareQuality: number;
  softwareQualityRF: number;
  softwarePreset: 'veryfast' | 'faster' | 'fast' | 'medium' | 'slow' | 'slower';
  container: 'mkv' | 'mp4' | 'mov' | 'webm';
  audioCodec: 'aac' | 'passthrough' | 'copy' | 'opus';
  audioBitrateKbps: number;
  includeAllAudioTracks: boolean;
  preserveChapters: boolean;
  passthroughSubtitles: boolean;
  cropMode: 'auto' | 'none';
  extraArgs: string;
}

export interface ProcessingSettings {
  handbrakeCliPath: string;
  ffmpegPath: string;
  ffprobePath: string;
  defaultProfileId: string;
  destinationMode: ProcessingDestinationMode;
  outputDir: string;
  preserveSubfolders: boolean;
  filenamePattern: string;
  overwritePolicy: ProcessingOverwritePolicy;
  stageInLocalTemp: boolean;
  localTempDir: string;
  minSavingsPercent: number;
  autoStartQueue: boolean;
  clearQueueOnExit: boolean;
  notifyOnQueueComplete: boolean;
  playSoundOnComplete: boolean;
  preserveOriginalTimestamp: boolean;
  maxConcurrency: number;
}

export interface ProcessingSizeDelta {
  inputBytes: number;
  outputBytes: number;
  deltaBytes: number;
  savingsPercent: number;
  isLarger: boolean;
  isBelowThreshold: boolean;
  flagged: boolean;
  flagReason: 'larger_than_original' | 'below_savings_threshold' | null;
  /** True when inputBytes was pro-rated to the clip slice duration rather than the full source file. */
  isProRatedSlice?: boolean;
}

export interface ProcessingClipRange {
  startSecs: number;
  endSecs: number;
  label?: string;
}

export interface ProcessingJob {
  id: string;
  mediaId: string | null;
  sourcePath: string;
  sourceFilename: string;
  sourceVideoCodec: string | null;
  durationSecs: number | null;
  sourceDurationSecs?: number | null;
  inputBytes: number;
  outputBytes: number | null;
  outputPath: string;
  tempOutputPath: string | null;
  hasOutputConflict: boolean;
  profileId: string;
  profileName: string;
  profileSnapshot: ProcessingProfile;
  toolId: ProcessingToolId;
  clipStartSecs?: number | null;
  clipEndSecs?: number | null;
  clipLabel?: string | null;
  isSeparateClip?: boolean;
  combinedClips?: ProcessingClipRange[] | null;
  addClipChapters?: boolean;
  sampleStartSec: number | null;
  sampleDurationSec: number | null;
  status: ProcessingJobStatus;
  statusDetail: string | null;
  resolution?: 'kept_encoded' | 'kept_both' | 'discarded_encoded' | null;
  progress: number;
  fps: number | null;
  speed: number | null;
  etaSeconds: number | null;
  sizeDelta: ProcessingSizeDelta | null;
  errorMessage: string | null;
  logTail: string;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
}

export interface ProcessingQueueSummary {
  totalCount: number;
  queuedCount: number;
  runningCount: number;
  completedCount: number;
  failedCount: number;
  cancelledCount: number;
  flaggedCount: number;
  remainingCount: number;
  overallProgress: number;
  totalInputBytes: number;
  totalOutputBytes: number;
  netSavedBytes: number;
}

export interface ProcessingQueueSnapshot {
  isRunning: boolean;
  isPaused: boolean;
  summary: ProcessingQueueSummary;
  jobs: ProcessingJob[];
}

export interface ProcessingEnqueueItem {
  id?: string;
  path: string;
  filename?: string;
  sizeBytes?: number;
  durationSecs?: number | null;
  sourceDurationSecs?: number | null;
  videoCodec?: string | null;
  sourceRootDir?: string | null;
  clipStartSecs?: number | null;
  clipEndSecs?: number | null;
  clipLabel?: string | null;
  isSeparateClip?: boolean;
  combinedClips?: ProcessingClipRange[] | null;
  addClipChapters?: boolean;
}

export interface ProcessingEnqueueOptions {
  profileId?: string;
  destinationMode?: ProcessingDestinationMode;
  outputDir?: string;
  preserveSubfolders?: boolean;
  filenamePattern?: string;
  overwritePolicy?: ProcessingOverwritePolicy;
  sampleStartSec?: number | null;
  sampleDurationSec?: number | null;
  autoStart?: boolean;
}

// ── Electron API (exposed via preload) ─────────────────────────────
export interface ElectronAPI {
  initialTheme: ColorTheme;
  /** The window started with the Windows 11 Mica material behind the title bar. */
  usesMica: boolean;
  /** Windows 11 22H2 or newer, where Mica is available. */
  micaSupported: boolean;
  /** Node's process.platform: 'win32', 'darwin' or 'linux'. */
  platform: string;
  selectDirectory: () => Promise<string | null>;
  getPathForFile: (file: File) => string;
  validateDroppedPath: (droppedPath: string) => Promise<{ valid: boolean; isDirectory: boolean }>;
  /** Resolves false when the path was refused or could not be shown. */
  openInExplorer: (filePath: string) => Promise<boolean>;
  /** Starts an OS drag-out copy of one or more validated scanned video files. */
  startFileDrag: (payload: StartFileDragPayload) => void;
  /** The cached rows of a folder, shown before the walk; empty when the cache has none to offer. */
  loadCachedFolder: (dirPath: string, includeSubfolders: boolean, options?: { mediaMode?: MediaMode }) => Promise<{ videos: Video[]; reachable?: boolean }>;
  scanDirectory: (dirPath: string, includeSubfolders: boolean, options?: { mediaMode?: MediaMode }) => Promise<ScanDirectoryResult>;
  resetLoadedDirectories: () => Promise<boolean>;
  /** Unloads one of several loaded folders without a rescan; false when main refused. */
  unloadDirectory: (dirPath: string) => Promise<boolean>;
  onScanProgress: (callback: (data: ScanProgress) => void) => () => void;
  processMetadata: (videos: MediaProbeVideoInput[], dirPath: string, options?: { force?: boolean }) => Promise<boolean>;
  onMetadataProgress: (callback: (data: ThumbProgress) => void) => () => void;
  onMetadataReadyBatch: (callback: (batch: ThumbReadyEvent[]) => void) => () => void;
  generateThumbnails: (videos: Video[], dirPath: string, options?: { force?: boolean; probeMetadataIfMissing?: boolean }) => Promise<boolean>;
  prioritizeWork: (videoIds: string[]) => void;
  cancelGeneration: () => Promise<boolean>;
  getProcessingPauseState: () => Promise<ProcessingPauseState>;
  setProcessingPaused: (paused: boolean) => Promise<ProcessingPauseState>;
  getPowerState: () => Promise<PowerState>;
  cancelFinishAction: () => Promise<PowerState>;
  onPowerState: (callback: (state: PowerState) => void) => () => void;
  onProcessingPauseState: (callback: (data: ProcessingPauseState) => void) => () => void;
  onThumbProgress: (callback: (data: ThumbProgress) => void) => () => void;
  onThumbReadyBatch: (callback: (batch: ThumbReadyEvent[]) => void) => () => void;
  findDuplicates: (videos: Video[], options?: { settings?: Partial<DuplicateSettings>; checkAllNearMisses?: boolean }) => Promise<DuplicateResult>;
  /** Pairs in `skipPairKeys` (already duplicates) are not searched. Uses the duplicate run's progress and cancel. */
  /** `skipPairKeys` are the shown groups' pairs; they apply only when `skipPairsSettingsKey` names the search's matching settings. */
  findPartialClips: (videos: Video[], options?: { settings?: Partial<DuplicateSettings>; skipPairKeys?: string[]; skipPairsSettingsKey?: string }) => Promise<PartialClipResult>;
  cancelDuplicateDetection: () => Promise<boolean>;
  onDuplicateProgress: (callback: (data: DuplicateProgress) => void) => () => void;
  getShootModelStatus: (hybridModels?: [string, string], useGpuAcceleration?: boolean) => Promise<ShootModelStatus>;
  downloadShootModel: (modelId?: string, hybridModels?: [string, string], useGpuAcceleration?: boolean) => Promise<{ status: 'ok' | 'cancelled' | 'error'; model?: ShootModelStatus; error?: string }>;
  deleteShootModel: (modelId: string, hybridModels?: [string, string], options?: { precision?: 'q8' | 'fp16' | 'all'; useGpuAcceleration?: boolean }) => Promise<{ status: 'ok' | 'error'; deleted: boolean; models?: ShootModelStatus[]; error?: string }>;
  clearShootEmbeddingCache: () => Promise<{ status: 'ok' | 'error'; removed: number; embeddingCache: ShootEmbeddingCacheStats; error?: string }>;
  groupPhotoShoots: (photos: Video[], options?: { tightness?: number; useAiModel?: boolean; modelId?: string; hybridModels?: [string, string]; useExifDates?: boolean; useGpuAcceleration?: boolean }) => Promise<ShootGroupingResult>;
  reclusterPhotoShoots: (tightness: number) => Promise<ReclusterShootResult>;
  cancelShootGrouping: () => Promise<boolean>;
  onShootGroupingProgress: (callback: (data: ShootGroupingProgress) => void) => () => void;
  onMenuAction: (callback: (action: MenuAction) => void) => () => void;
  consumePendingOpenFolder: () => Promise<string | null>;
  onOpenFolder: (callback: (folderPath: string) => void) => () => void;
  saveCache: (dirPath: string, videos: Video[]) => Promise<boolean>;
  saveCacheAtomic: (dirPath: string, videos: Video[]) => Promise<boolean>;
  saveReviewState: (dirPath: string, updates: VideoReviewUpdate[]) => Promise<boolean>;
  clearCache: (dirPath: string) => Promise<boolean>;
  saveDuplicateResults: (session: DuplicateResultsSession, results: StoredDuplicateResults) => Promise<boolean>;
  loadDuplicateResults: (session: DuplicateResultsSession) => Promise<LoadedDuplicateResults>;
  clearDuplicateResults: (session: DuplicateResultsSession) => Promise<boolean>;
  batchDelete: (filePaths: string[]) => Promise<DeleteResult[]>;
  permanentlyDelete: (filePaths: string[]) => Promise<DeleteResult[]>;
  moveVideosToFolder: (filePaths: string[], targetFolder: string, options?: { preserveSubfolders?: boolean }) => Promise<MoveVideoResult[]>;
  copyVideosToFolder: (filePaths: string[], targetFolder: string, options?: { preserveSubfolders?: boolean }) => Promise<CopyVideoResult[]>;
  restoreMovedVideos: (moves: Array<{ fromPath: string; toPath: string }>) => Promise<RestoreMovedVideoResult[]>;
  renameVideoFile: (filePath: string, newName: string) => Promise<{
    ok: boolean;
    oldPath?: string;
    newPath?: string;
    newFilename?: string;
    newId?: string;
    error?: string;
  }>;
  batchRenameFiles: (
    items: Array<{ oldPath: string; newName: string }>,
  ) => Promise<{
    ok: boolean;
    renamed: Array<{ oldPath: string; newPath: string; newFilename: string; newId: string }>;
    conflicts: Array<{ oldPath: string; newFilename: string; reason: string }>;
    error?: string;
    rolledBack?: boolean;
  }>;
  renameFolder: (
    folderPath: string,
    newFolderName: string,
    affectedItems: Array<{ id: string; path: string; sizeBytes: number; thumbnails?: string[] }>,
  ) => Promise<{
    ok: boolean;
    oldFolderPath?: string;
    newFolderPath?: string;
    newFolderName?: string;
    migratedItems?: Array<{ oldId: string; newId: string; oldPath: string; newPath: string; thumbnails: string[] }>;
    error?: string;
  }>;
  exportReport: (videos: Video[], dirPaths: string[]) => Promise<'saved' | 'cancelled' | 'error'>;
  chooseReportScope: () => Promise<'all' | 'filtered' | null>;
  setMenuState: (state: AppMenuState) => void;
  setTaskbarProgress: (progress: TaskbarProgress) => void;
  /** Opens the app menu or submenu with this command id, such as "File" or "Actions > When Processing Finishes". */
  openAppMenu: (id: string, x: number, y: number) => Promise<boolean>;
  getCommands: () => Promise<AppCommand[]>;
  runCommand: (id: string) => Promise<boolean>;
  /** Resolves false when the path was refused or the system could not open it. */
  openVideo: (filePath: string) => Promise<boolean>;
  setPhotoFullscreen: (enabled: boolean) => Promise<boolean>;
  openExternalUrl: (url: string) => Promise<boolean>;
  openLegalFile: (name: LegalFileName) => Promise<boolean>;
  getConfig: () => Promise<AppSettings | null>;
  saveConfig: (config: AppSettings) => Promise<boolean>;
  getAutoConcurrency: (config?: AppSettings) => Promise<number>;
  getPerformanceStats: () => Promise<PerformanceStatsSnapshot>;
  getIdleDiagnostics: () => Promise<MainIdleDiagnosticsSnapshot>;
  resetPerformanceStats: () => Promise<boolean>;
  validateCacheLocation: (dirPath: string, expectedDriveKey?: string | null) => Promise<{ ok: boolean; error?: string }>;
  confirmDistributedMode: () => Promise<boolean>;
  confirmThumbnailRebuild: (fromCount: number, toCount: number, videoCount: number) => Promise<boolean>;
  migrateCacheSettings: (
    oldSettings: AppSettings,
    newSettings: AppSettings,
    loadedDirs: string[]
  ) => Promise<{ status: 'unchanged' | 'no-cache' | 'cancelled' | 'fresh' | 'migrated' | 'partial' | 'error'; migrated: number; errors: string[] }>;
  getCacheLocationInfo: () => Promise<CacheLocationInfo>;
  openCacheFolder: (cachePath: string) => Promise<boolean>;
  copyCachePath: (cachePath: string) => Promise<boolean>;
  getDistributionInfo: () => Promise<DistributionInfo>;
  onStoreTransitionReady: (callback: () => void) => () => void;
  getLegacyInstallStatus: () => Promise<LegacyInstallStatus>;
  dismissLegacyInstallPrompt: () => Promise<boolean>;
  uninstallLegacyInstall: () => Promise<boolean>;
  getAppVersion: () => Promise<string>;
  checkForUpdates: () => Promise<{ ok: boolean; status: string; error?: string }>;
  installUpdate: () => Promise<boolean>;
  scheduleUpdateOnExit: () => Promise<boolean>;
  deferUpdate: () => Promise<boolean>;
  onUpdateStatus: (callback: (data: UpdateInfo) => void) => () => void;
  reportRendererError: (payload: {
    kind: string;
    message: string;
    stack?: string | null;
    componentStack?: string | null;
    source?: string | null;
    lineno?: number | null;
    colno?: number | null;
  }) => void;
  onAppNotification: (callback: (data: ToastInput) => void) => () => void;
  // Processing & Encoding Queue
  processingGetToolsStatus: (forceRefresh?: boolean) => Promise<ProcessingToolsStatus>;
  processingSelectToolBinary: (tool: 'handbrake-cli' | 'ffmpeg' | 'ffprobe') => Promise<string | null>;
  processingSelectHandBrakePresetFile: () => Promise<{ path: string; presets: HandBrakePresetInfo[]; error?: string } | null>;
  processingGetState: () => Promise<{ settings: ProcessingSettings; profiles: ProcessingProfile[]; queue: ProcessingQueueSnapshot }>;
  processingUpdateSettings: (partial: Partial<ProcessingSettings>) => Promise<ProcessingSettings>;
  processingSaveProfile: (profile: Partial<ProcessingProfile>) => Promise<ProcessingProfile>;
  processingDeleteProfile: (profileId: string) => Promise<boolean>;
  processingExportProfiles: () => Promise<string>;
  processingImportProfiles: (jsonText: string) => Promise<{ imported: number; profiles: ProcessingProfile[] }>;
  processingEnqueue: (items: ProcessingEnqueueItem[], options?: ProcessingEnqueueOptions) => Promise<{ created: ProcessingJob[]; queue: ProcessingQueueSnapshot }>;
  processingStartQueue: () => Promise<ProcessingQueueSnapshot>;
  processingPauseQueue: () => Promise<ProcessingQueueSnapshot>;
  processingResumeQueue: () => Promise<ProcessingQueueSnapshot>;
  processingCancelJob: (jobId: string) => Promise<ProcessingQueueSnapshot>;
  processingRetryJob: (jobId: string) => Promise<ProcessingQueueSnapshot>;
  processingRemoveJob: (jobId: string) => Promise<ProcessingQueueSnapshot>;
  processingReorderQueue: (orderedQueuedIds: string[]) => Promise<ProcessingQueueSnapshot>;
  processingMoveJob: (jobId: string, direction: 'up' | 'down' | 'top') => Promise<ProcessingQueueSnapshot>;
  processingClearFinished: () => Promise<ProcessingQueueSnapshot>;
  processingClearAll: () => Promise<ProcessingQueueSnapshot>;
  processingProbeOutput: (jobId: string) => Promise<{ ok: boolean; encodedVideo?: Video; error?: string }>;
  processingApplyDecision: (
    jobId: string,
    decision: 'keep_encoded' | 'keep_original' | 'keep_both',
    options?: { renameToOriginalStem?: boolean; permanentDeleteIfNoTrash?: boolean },
  ) => Promise<{
    ok: boolean;
    decision?: 'keep_encoded' | 'keep_original' | 'keep_both';
    finalEncodedPath?: string;
    trashedPath?: string | null;
    renamed?: boolean;
    permanentlyDeleted?: boolean;
    trashUnavailable?: boolean;
    encodedVideo?: Video | null;
    error?: string;
    queue: ProcessingQueueSnapshot;
  }>;
  processingRunSample: (payload: {
    sourcePath: string;
    durationSecs?: number | null;
    profileId?: string;
    profileOverride?: Partial<ProcessingProfile>;
  }) => Promise<{
    ok: boolean;
    sampleVideo?: Video;
    samplePath?: string;
    sampleStartSec?: number;
    sampleDurationSec?: number;
    error?: string;
  }>;
  onProcessingQueueUpdate: (callback: (snapshot: ProcessingQueueSnapshot) => void) => () => void;
  detectVideoScenes: (payload: {
    jobId: string;
    sourcePath: string;
    durationSecs: number;
    detectionMode?: 'black' | 'cuts';
    minBlackDurationSecs?: number;
    cutThreshold?: number;
    highConfidenceSilence?: boolean;
    minClipLengthSecs?: number;
  }) => Promise<{
    ok: boolean;
    cancelled?: boolean;
    error?: string;
    clips: Array<{ startSecs: number; endSecs: number; label: string }>;
    blackGapsCount: number;
    filteredGapsCount: number;
    silenceIntervalsCount: number;
  }>;
  cancelVideoSceneDetect: (jobId: string) => Promise<boolean>;
  onSceneDetectProgress: (callback: (progress: {
    jobId: string;
    percent: number;
    currentTimeSecs: number;
    durationSecs: number;
  }) => void) => () => void;
  /** Called when the app is quitting; resolves with the number of review changes still unsaved. */
  onFlushPendingSaves: (callback: () => Promise<number>) => () => void;
}

// ── Global augmentation ────────────────────────────────────────────
declare global {
  interface Window {
    electronAPI: ElectronAPI;
    __VIDEOCULL_DEV_PERF__?: {
      getSnapshot: () => RendererPerformanceSnapshot;
      getCombinedSnapshot: () => Promise<{
        renderer: RendererPerformanceSnapshot;
        main: PerformanceStatsSnapshot | undefined;
      }>;
      getIdleDiagnostics: () => Promise<IdleDiagnosticsSnapshot>;
      getIdleSamples: () => IdleDiagnosticsSnapshot[];
      clearIdleSamples: () => void;
      startIdleMonitor: (intervalMs?: number) => void;
      stopIdleMonitor: () => void;
      reset: () => void;
      resetAll: () => Promise<void>;
    };
  }
}
