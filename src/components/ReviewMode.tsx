import { createContext, useContext, useEffect, useCallback, useState, useRef, useMemo, memo, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import useStore, { runWithUndoAction } from '../store';
import ThumbnailStrip from './ThumbnailStrip';
import { formatSize, formatDuration, formatDate, calcThumbGrid, calculateThumbnailTimestamps, formatCodecLabel, formatFps, formatResolutionLabel, fileManagerName, isPhotoPath, isWebRenderablePhoto, isWebSupported, modKeyName, thumbnailSeekSecs } from '../utils';
import { FOLDER_HOTKEY_SLOTS, type FolderHotkeySlot } from '../types';
import {
  Check, Trash2, SkipForward, Undo2, X, Play, FolderInput,
  ChevronLeft, ChevronRight, HardDrive, Clock, Calendar, Bookmark, RotateCcw, Heart, Star,
  LayoutGrid,
  FolderOpen,
  Pause,
  ZoomIn, ZoomOut, Maximize2, Minimize2,
  Repeat,
  Repeat1,
  Scissors,
  Pencil,
} from 'lucide-react';
import '@videojs/react/video/neutral-skin.css';
import { NeutralVideoSkin, Video, VideoPlayer as VideoJsPlayer } from '@videojs/react/video';
import { Hotkey, type HotkeyProps } from '@videojs/react';
import { matchesKeybind, formatKeybind } from '../keybinds';
import { beginDevInteraction, completeDevInteractionOnNextPaint, recordDevCounter } from '../perf-dev';
import ContextMenu, { copyTextToClipboard } from './ContextMenu';
import { buildCopyPathSuccessDetail, buildReviewVideoMenu } from './contextMenuBuilders';
import ReviewClipBar, { clipColorForItem, type ClipPreviewMode, type ReviewClipItem, type SceneDetectOptions } from './ReviewClipBar';
import SendClipsToQueueModal from './SendClipsToQueueModal';
import './ReviewMode.css';
import { openVideoExternally, revealInExplorer } from '../appCommands';
import { startVideoFileDrag } from '../fileDrag';

const REVIEW_MAX_MEDIA_WIDTH = 2400;
const REVIEW_ASPECT_RATIO = 16 / 9;
// 24 notches (~2400 px on a standard mouse wheel) = 60 s at 1x sensitivity.
const WHEEL_SEEK_SECS_PER_PX = 60 / 2400;
const WHEEL_SEEK_FAST_MULTIPLIER = 4;
const WHEEL_SEEK_FINE_MULTIPLIER = 0.1;
const WHEEL_LINE_PX = 100 / 3;
const WHEEL_PAGE_PX = 300;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

function wheelDeltaToSeekSeconds(
  event: Pick<WheelEvent, 'deltaX' | 'deltaY' | 'deltaMode'> & Partial<Pick<WheelEvent, 'altKey' | 'shiftKey'>>,
  sensitivity: number,
): number {
  const rawDelta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
  if (!Number.isFinite(rawDelta) || rawDelta === 0) return 0;
  const scale = event.deltaMode === DOM_DELTA_LINE
    ? WHEEL_LINE_PX
    : event.deltaMode === DOM_DELTA_PAGE
      ? WHEEL_PAGE_PX
      : 1;
  const modifierScale = event.altKey && !event.shiftKey
    ? WHEEL_SEEK_FAST_MULTIPLIER
    : event.shiftKey && !event.altKey
      ? WHEEL_SEEK_FINE_MULTIPLIER
      : 1;
  return rawDelta * scale * WHEEL_SEEK_SECS_PER_PX * sensitivity * modifierScale;
}

function clampSeekTime(targetSecs: number, durationSecs: number): number {
  if (!Number.isFinite(durationSecs) || durationSecs <= 0) return 0;
  return Math.min(durationSecs, Math.max(0, targetSecs));
}
type LoopMode = 'off' | 'current' | 'all';
const ReviewShortcutsBlocked = createContext(false);
const PLAYER_HOTKEYS = [
  { keys: 'Space', action: 'togglePaused' },
  { keys: 'k', action: 'togglePaused' },
  { keys: 'm', action: 'toggleMuted' },
  { keys: 'ArrowRight', action: 'seekStep' },
  { keys: 'ArrowLeft', action: 'seekStep' },
  { keys: 'l', action: 'seekStep' },
  { keys: 'j', action: 'seekStep' },
  { keys: 'ArrowUp', action: 'volumeStep' },
  { keys: 'ArrowDown', action: 'volumeStep' },
  { keys: '0-9', action: 'seekToPercent' },
  { keys: 'Home', action: 'seekToPercent', value: 0 },
  { keys: 'End', action: 'seekToPercent', value: 100 },
  { keys: '>', action: 'speedUp' },
  { keys: '<', action: 'speedDown' },
  { keys: 'f', action: 'toggleFullscreen' },
  { keys: 'c', action: 'toggleSubtitles' },
] satisfies HotkeyProps[];

const SEEK_BACK_KEYS = new Set(['ArrowLeft', 'j']);

function PlayerHotkeys() {
  const blocked = useContext(ReviewShortcutsBlocked);
  const seekStepSecs = useStore((s) => s.settings.seekStepSecs);
  return PLAYER_HOTKEYS.map((props) => {
    // Without a value the player seeks 10 s, which would disagree with the app's own seek keys.
    const value = props.action === 'seekStep' ? (SEEK_BACK_KEYS.has(props.keys) ? -seekStepSecs : seekStepSecs) : undefined;
    return <Hotkey key={props.keys} {...props} {...(value === undefined ? {} : { value })} target="document" disabled={blocked} />;
  });
}

function getReviewMediaWidth(viewportWidth: number, viewportHeight: number, isPlaying: boolean, clipBarExtraHeight = 0): number {
  const horizontalReserve = viewportWidth >= 1600 ? 200 : 160;
  // Reserve room for the top counter, metadata row, bottom decision dock, and optional Clips bar.
  const verticalReserve = (isPlaying ? 295 : 280) + (isPlaying ? clipBarExtraHeight : 0);
  const widthLimit = Math.max(320, viewportWidth - horizontalReserve);
  const heightLimit = Math.max(240, (viewportHeight - verticalReserve) * REVIEW_ASPECT_RATIO);
  return Math.round(Math.min(REVIEW_MAX_MEDIA_WIDTH, widthLimit, heightLimit));
}

function getViewportSize() {
  return {
    width: window.innerWidth || 1280,
    height: window.innerHeight || 800,
  };
}

interface ReviewSummary {
  keep: number;
  delete: number;
  skipped: number;
  pending: number;
  deleteSize: number;
}

interface ReviewScopeState {
  reviewVideos: ReturnType<typeof useStore.getState>['videos'];
  pendingIndexes: number[];
  decidedCount: number;
  remainingCount: number;
  progressPct: number;
  summary: ReviewSummary;
}

function buildReviewScope(videosById: Map<string, ReturnType<typeof useStore.getState>['videos'][number]>, scopeIds: string[]): ReviewScopeState {
  const reviewVideos: ReturnType<typeof useStore.getState>['videos'] = [];
  const pendingIndexes: number[] = [];
  const summary: ReviewSummary = {
    keep: 0,
    delete: 0,
    skipped: 0,
    pending: 0,
    deleteSize: 0,
  };

  for (const id of scopeIds) {
    const video = videosById.get(id);
    if (!video) continue;

    const index = reviewVideos.length;
    reviewVideos.push(video);

    if (video.status === 'keep') {
      summary.keep += 1;
      continue;
    }
    if (video.status === 'delete') {
      summary.delete += 1;
      summary.deleteSize += video.sizeBytes;
      continue;
    }
    if (video.status === 'skipped') {
      summary.skipped += 1;
      continue;
    }

    summary.pending += 1;
    pendingIndexes.push(index);
  }

  const decidedCount = reviewVideos.length - summary.pending;
  return {
    reviewVideos,
    pendingIndexes,
    decidedCount,
    remainingCount: summary.pending,
    progressPct: reviewVideos.length > 0 ? (decidedCount / reviewVideos.length) * 100 : 0,
    summary,
  };
}

// Memoized so it never re-renders due to currentTime/bookmark state updates in the parent.
// Frequent re-renders of the @videojs/react Player stack while the native decoder is active
// can trigger a 0xC0000005 access violation in Chromium's media pipeline.
const VideoPlayer = memo(({ videoUrl, videoRef, muted, loop, autoPlay = true }: {
  videoUrl: string;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  muted: boolean;
  loop: boolean;
  autoPlay?: boolean;
}) => (
  <VideoJsPlayer>
    <NeutralVideoSkin className="review-video-skin">
      <Video
        ref={videoRef}
        className="video-player"
        src={videoUrl}
        autoPlay={autoPlay}
        muted={muted}
        loop={loop}
        playsInline
        draggable
        onClick={(e: React.MouseEvent) => e.stopPropagation()}
      >
        <track kind="chapters" label="Bookmarks" default />
      </Video>
      <PlayerHotkeys />
    </NeutralVideoSkin>
  </VideoJsPlayer>
),(prev, next) => prev.videoUrl === next.videoUrl && prev.videoRef === next.videoRef);

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLTextAreaElement ||
    target.isContentEditable
  );
}

function isFocusableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement) || target === document.body) return false;
  if (target.closest('.review-video-skin')) return false;
  return Boolean(target.closest('button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])'));
}

function getReviewPhotoSrc(item: { path: string; thumbnails?: string[] } | null | undefined): string | null {
  if (!item || !isPhotoPath(item.path)) return null;
  const localUrl = `video://local/${encodeURIComponent(item.path)}`;
  if (isWebRenderablePhoto(item.path)) return localUrl;
  return item.thumbnails?.[0] ? `thumb://local/${encodeURIComponent(item.thumbnails[0])}` : localUrl;
}

const PHOTO_PRELOAD_OFFSETS = [1, 2, 3, -1] as const;
const PHOTO_MIN_ZOOM = 1;
const PHOTO_MAX_ZOOM = 8;
const PHOTO_DEFAULT_FOCUS_ZOOM = 2;
const PHOTO_DRAG_THRESHOLD_PX = 5;

interface PhotoZoomMetrics {
  fitScale: number;
  maxZoom: number;
  paintedWidth: number;
  paintedHeight: number;
}

function computePhotoZoomMetrics(
  naturalWidth: number,
  naturalHeight: number,
  frameWidth: number,
  frameHeight: number,
): PhotoZoomMetrics {
  if (naturalWidth > 0 && naturalHeight > 0 && frameWidth > 0 && frameHeight > 0) {
    const containScale = Math.min(frameWidth / naturalWidth, frameHeight / naturalHeight);
    if (Number.isFinite(containScale) && containScale > 0) {
      const fitScale = 1 / containScale;
      return {
        fitScale,
        maxZoom: Math.max(PHOTO_MAX_ZOOM, Math.ceil(fitScale * 4)),
        paintedWidth: naturalWidth * containScale,
        paintedHeight: naturalHeight * containScale,
      };
    }
  }
  return {
    fitScale: 1,
    maxZoom: PHOTO_MAX_ZOOM,
    paintedWidth: frameWidth,
    paintedHeight: frameHeight,
  };
}

function clampPhotoPan(
  x: number,
  y: number,
  zoom: number,
  frameWidth: number,
  frameHeight: number,
  paintedWidth = frameWidth,
  paintedHeight = frameHeight,
): { x: number; y: number } {
  if (zoom <= 1 || frameWidth <= 0 || frameHeight <= 0) return { x: 0, y: 0 };
  const contentWidth = paintedWidth > 0 ? paintedWidth : frameWidth;
  const contentHeight = paintedHeight > 0 ? paintedHeight : frameHeight;
  const maxX = Math.max(0, (contentWidth * zoom - frameWidth) / 2);
  const maxY = Math.max(0, (contentHeight * zoom - frameHeight) / 2);
  return {
    x: Math.max(-maxX, Math.min(maxX, x)),
    y: Math.max(-maxY, Math.min(maxY, y)),
  };
}

function getFolderHotkeySlot(e: KeyboardEvent): FolderHotkeySlot | null {
  if ((FOLDER_HOTKEY_SLOTS as readonly string[]).includes(e.key)) {
    return e.key as FolderHotkeySlot;
  }
  if (/^(?:Digit|Numpad)[0-9]$/.test(e.code)) {
    return e.code.slice(-1) as FolderHotkeySlot;
  }
  return null;
}

export default function ReviewMode({ keyboardBlocked = false }: { keyboardBlocked?: boolean }) {
  const allVideos = useStore((s) => s.videos);
  const reviewIndex = useStore((s) => s.reviewIndex);
  const reviewScopeIds = useStore((s) => s.reviewScopeIds);
  const setReviewIndex = useStore((s) => s.setReviewIndex);
  const setReviewMode = useStore((s) => s.setReviewMode);
  const setActiveReviewVideoPath = useStore((s) => s.setActiveReviewVideoPath);
  const folderFilterPath = useStore((s) => s.folderFilter?.path ?? null);
  const setVideoStatus = useStore((s) => s.setVideoStatus);
  const undo = useStore((s) => s.undo);
  const undoStack = useStore((s) => s.undoStack);
  const globalMute = useStore((s) => s.settings.globalMute);
  const skipIntroDelaySecs = useStore((s) => s.settings.skipIntroDelaySecs);
  const keepReviewControlsVisible = useStore((s) => s.settings.keepReviewControlsVisible);
  const photoSpacebarAction = useStore((s) => s.settings.photoSpacebarAction ?? 'fullscreen');
  const wheelSeek = useStore((s) => s.settings.wheelSeek);
  const wheelSeekSensitivity = useStore((s) => s.settings.wheelSeekSensitivity);
  const loopPlayback = useStore((s) => s.settings.loopPlayback);
  const keyReset = useStore((s) => s.settings.keyReset);
  const keyUndo = useStore((s) => s.settings.keyUndo);
  const keyDelete = useStore((s) => s.settings.keyDelete);
  const keyPlay = useStore((s) => s.settings.keyPlay);
  const keySkip = useStore((s) => s.settings.keySkip);
  const keyKeep = useStore((s) => s.settings.keyKeep);
  const addBookmark = useStore((s) => s.addBookmark);
  const removeBookmark = useStore((s) => s.removeBookmark);
  const setVideoRating = useStore((s) => s.setVideoRating);
  const toggleFavorite = useStore((s) => s.toggleFavorite);
  const moveVideosToHotkeyFolder = useStore((s) => s.moveVideosToHotkeyFolder);
  const folderHotkeys = useStore((s) => s.settings.folderHotkeys);
  const features = useStore((s) => s.settings.features);
  const pushToast = useStore((s) => s.pushToast);
  const isSettingsModalOpen = useStore((s) => s.isSettingsModalOpen);
  const effectiveGlobalMute = features.globalMute && globalMute;
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const shortcutsBlocked = keyboardBlocked || isSettingsModalOpen || contextMenu !== null;

  // Keep the filtered snapshot until an explicit action starts a different review scope.
  const scopeIds = useMemo(() => (
    reviewScopeIds ?? useStore.getState().filteredVideos.map((item) => item.id)
  ), [reviewScopeIds]);

  const videosById = useMemo(() => new Map(allVideos.map((item) => [item.id, item])), [allVideos]);
  const reviewScope = useMemo(() => (
    buildReviewScope(videosById, scopeIds)
  ), [videosById, scopeIds]);
  const { reviewVideos, pendingIndexes, decidedCount, remainingCount, progressPct, summary } = reviewScope;

  const scopeLabel = useMemo(() => {
    if (folderFilterPath) {
      return folderFilterPath.split(/[/\\]/).filter(Boolean).slice(-1)[0] || folderFilterPath;
    }
    return reviewVideos.length === allVideos.length ? 'session' : 'filtered selection';
  }, [allVideos.length, folderFilterPath, reviewVideos.length]);

  const video = reviewVideos[reviewIndex] ?? null;
  const total = reviewVideos.length;
  const bookmarks = video?.bookmarks ?? [];

  const lastVideoIdRef = useRef<string | null>(null);
  const pendingSeekTimeRef = useRef<number | null>(null);
  const photoPreloadCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const [isPlaying, setIsPlaying] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [audioDecodeError, setAudioDecodeError] = useState(false);
  const [viewportSize, setViewportSize] = useState(getViewportSize);
  const [photoZoom, setPhotoZoom] = useState(PHOTO_MIN_ZOOM);
  const [photoPan, setPhotoPan] = useState({ x: 0, y: 0 });
  const [isPanningPhoto, setIsPanningPhoto] = useState(false);
  const [isPhotoFullscreen, setIsPhotoFullscreen] = useState(false);
  const [isPhotoFullscreenTransitioning, setIsPhotoFullscreenTransitioning] = useState(false);
  const isPhotoFullscreenRef = useRef(false);
  const photoFullscreenSeqRef = useRef(0);
  const photoFullscreenRafRef = useRef<number | null>(null);
  const photoFrameRef = useRef<HTMLDivElement>(null);
  const photoImgRef = useRef<HTMLImageElement>(null);
  const photoDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originPanX: number;
    originPanY: number;
    moved: boolean;
  } | null>(null);
  const suppressPhotoClickRef = useRef(false);
  const [loopCurrentVideoId, setLoopCurrentVideoId] = useState<string | null>(null);
  const [loopSlot, setLoopSlot] = useState<HTMLSpanElement | null>(null);
  const [sliderClipsSlot, setSliderClipsSlot] = useState<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  const loopMode: LoopMode = loopPlayback
    ? 'all'
    : video && loopCurrentVideoId === video.id
      ? 'current'
      : 'off';
  const isLooping = loopMode !== 'off';

  const dynamicAspectRatio = useMemo(() => {
    const { cols, rows } = calcThumbGrid(video?.thumbnails?.length || 1);
    return (cols * 16) / (rows * 9);
  }, [video?.thumbnails?.length]);

  const isPhoto = useMemo(() => (
    video ? isPhotoPath(video.path) : false
  ), [video]);

  const isSupported = useMemo(() => {
    if (!video || isPhoto) return false;
    return isWebSupported(video.path);
  }, [video, isPhoto]);
  const canPlayInReview = !isPhoto && isSupported && (!features.compatibilityCheck || video?.compatible !== false);

  const thumbTimestamps = useMemo(() => {
    const count = video?.thumbnails?.length ?? 0;
    if (!video || isPhoto || count <= 1) return [0];
    return calculateThumbnailTimestamps(video.durationSecs, count, skipIntroDelaySecs);
  }, [isPhoto, skipIntroDelaySecs, video]);

  const handleThumbClick = useCallback((index: number) => {
    if (!video || isPhoto) return;
    if (!canPlayInReview) {
      if (window.electronAPI) openVideoExternally(video.path);
      return;
    }
    const targetTime = thumbTimestamps[index] ?? 0;
    pendingSeekTimeRef.current = targetTime > 0 ? targetTime : null;
    setCurrentTime(targetTime);
    setIsPlaying(true);
  }, [canPlayInReview, isPhoto, thumbTimestamps, video]);

  const getThumbTitle = useCallback((index: number) => {
    if (!video || isPhoto) return undefined;
    if (!canPlayInReview) return 'Open in external player';
    const count = video.thumbnails?.length ?? 0;
    if (count <= 1) return 'Play video';
    const targetTime = thumbTimestamps[index] ?? 0;
    return `Play from ${formatDuration(targetTime)}`;
  }, [canPlayInReview, isPhoto, thumbTimestamps, video]);

  const configuredFolderHotkeys = useMemo(() => (
    FOLDER_HOTKEY_SLOTS.flatMap((slot) => {
      const cfg = folderHotkeys?.[slot];
      if (!cfg?.folderPath) return [];
      const fallbackName = cfg.folderPath.split(/[/\\]/).filter(Boolean).slice(-1)[0] || cfg.folderPath;
      return [{
        slot,
        folderPath: cfg.folderPath,
        label: cfg.label?.trim() || fallbackName,
      }];
    })
  ), [folderHotkeys]);

  const videoUrl = useMemo(() => (
    video ? `video://local/${encodeURIComponent(video.path)}` : ''
  ), [video]);
  const activePhotoSrc = useMemo(() => getReviewPhotoSrc(video), [video]);

  // Preload and decode adjacent photos (3 ahead + 1 behind) so rapid photo culling
  // with keyboard shortcuts or folder hotkeys switches frames with zero decode flicker.
  useEffect(() => {
    const cache = photoPreloadCacheRef.current;
    const keepUrls = new Set<string>();
    if (activePhotoSrc) keepUrls.add(activePhotoSrc);

    const urlsToPreload: string[] = [];
    for (const offset of PHOTO_PRELOAD_OFFSETS) {
      const neighbor = reviewVideos[reviewIndex + offset];
      const src = getReviewPhotoSrc(neighbor);
      if (src) {
        keepUrls.add(src);
        urlsToPreload.push(src);
      }
    }

    for (const url of Array.from(cache.keys())) {
      if (!keepUrls.has(url)) cache.delete(url);
    }

    for (const url of urlsToPreload) {
      if (cache.has(url)) continue;
      const img = new Image();
      img.decoding = 'async';
      img.src = url;
      if (typeof img.decode === 'function') {
        void img.decode().catch(() => {});
      }
      cache.set(url, img);
    }
  }, [activePhotoSrc, reviewIndex, reviewVideos]);

  useEffect(() => () => {
    photoPreloadCacheRef.current.clear();
  }, []);
  const [clipBarOpen, setClipBarOpen] = useState(false);
  const [clips, setClips] = useState<ReviewClipItem[]>([]);
  // Reserve a constant 3-row height whenever the Clips bar is open so adding clips never rescales the video player.
  const clipBarExtraHeight = clipBarOpen ? 225 : 0;
  const reviewMediaWidth = useMemo(() => (
    getReviewMediaWidth(viewportSize.width, viewportSize.height, isPlaying, clipBarExtraHeight)
  ), [clipBarExtraHeight, isPlaying, viewportSize.height, viewportSize.width]);
  // The nav arrows line up with the player's edges in preview too, so they do not move on Play.
  const reviewPlayerWidth = useMemo(() => (
    getReviewMediaWidth(viewportSize.width, viewportSize.height, true)
  ), [viewportSize.height, viewportSize.width]);

  useEffect(() => {
    completeDevInteractionOnNextPaint('review.enter');
  }, [video?.id]);

  // Prioritize thumbnails/metadata for the active Review item and the next 5 items ahead
  useEffect(() => {
    if (!window.electronAPI?.prioritizeWork || reviewVideos.length === 0) return;
    const ids: string[] = [];
    for (const offset of [0, 1, 2, 3, 4, 5, -1]) {
      const item = reviewVideos[reviewIndex + offset];
      if (item?.id) ids.push(item.id);
    }
    if (ids.length > 0) window.electronAPI.prioritizeWork(ids);
  }, [reviewIndex, reviewVideos]);

  useEffect(() => {
    const onResize = () => setViewportSize(getViewportSize());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    setActiveReviewVideoPath(video?.path ?? null);
  }, [setActiveReviewVideoPath, video?.path]);

  useEffect(() => {
    return () => setActiveReviewVideoPath(null);
  }, [setActiveReviewVideoPath]);

  const hasVideo = video !== null;
  useEffect(() => {
    useStore.getState().setReviewPosition(hasVideo ? { index: reviewIndex, total } : null);
  }, [hasVideo, reviewIndex, total]);
  useEffect(() => () => useStore.getState().setReviewPosition(null), []);

  // One-shot autoplay: only the initially play-clicked video should auto-play.
  useEffect(() => {
    const currentVideoId = video?.id ?? null;
    if (lastVideoIdRef.current === currentVideoId) return;
    lastVideoIdRef.current = currentVideoId;

    const renameResume = pendingRenameResumeRef.current;
    if (renameResume && currentVideoId && renameResume.oldVideoId !== currentVideoId) {
      clipsByVideoRef.current.delete(renameResume.oldVideoId);
      if (renameResume.oldClips.length > 0) {
        clipsByVideoRef.current.set(currentVideoId, renameResume.oldClips);
      }
      setLoopCurrentVideoId((prev) => (prev === renameResume.oldVideoId ? currentVideoId : prev));
      return;
    }

    const shouldPlay = useStore.getState().reviewAutoPlay;
    pendingSeekTimeRef.current = null;
    if (shouldPlay) {
      useStore.getState().setReviewAutoPlay(false);
      setIsPlaying(!isPhotoPath(video?.path));
    } else {
      setIsPlaying(false);
    }
    setCurrentTime(0);
    setAudioDecodeError(false);
    setPhotoZoom(PHOTO_MIN_ZOOM);
    setPhotoPan({ x: 0, y: 0 });
    setIsPanningPhoto(false);
    photoDragRef.current = null;
    setLoopCurrentVideoId(null);
  }, [video?.id]);

  const resetPhotoZoom = useCallback(() => {
    setPhotoZoom(PHOTO_MIN_ZOOM);
    setPhotoPan({ x: 0, y: 0 });
    setIsPanningPhoto(false);
    photoDragRef.current = null;
  }, []);

  const setPhotoFullscreen = useCallback((next: boolean) => {
    if (isPhotoFullscreenRef.current === next) return;
    isPhotoFullscreenRef.current = next;
    const seq = ++photoFullscreenSeqRef.current;
    if (photoFullscreenRafRef.current !== null) {
      cancelAnimationFrame(photoFullscreenRafRef.current);
      photoFullscreenRafRef.current = null;
    }

    // Blur any focused button so keyboard shortcuts (ArrowLeft/ArrowRight/Space) work immediately.
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }

    // Mask the 1–2 frames while the OS window resizes to/from 4K so the image never jumps or shakes.
    setIsPhotoFullscreenTransitioning(true);
    if (next) {
      setIsPhotoFullscreen(true);
      resetPhotoZoom();
    }

    const scheduleReveal = () => {
      if (photoFullscreenSeqRef.current !== seq) return;
      photoFullscreenRafRef.current = requestAnimationFrame(() => {
        photoFullscreenRafRef.current = requestAnimationFrame(() => {
          photoFullscreenRafRef.current = null;
          if (photoFullscreenSeqRef.current !== seq) return;
          if (!next) {
            setIsPhotoFullscreen(false);
            resetPhotoZoom();
          }
          setPhotoMetricsVersion((v) => v + 1);
          setIsPhotoFullscreenTransitioning(false);
          window.focus();
        });
      });
    };

    const ipcCall = window.electronAPI?.setPhotoFullscreen?.(next);
    if (ipcCall && typeof ipcCall.then === 'function') {
      void ipcCall.then(scheduleReveal, scheduleReveal);
    } else {
      scheduleReveal();
    }
  }, [resetPhotoZoom]);

  const togglePhotoFullscreen = useCallback(() => {
    setPhotoFullscreen(!isPhotoFullscreenRef.current);
  }, [setPhotoFullscreen]);

  useEffect(() => {
    if (isPhotoFullscreen && (!video || !isPhoto)) {
      setPhotoFullscreen(false);
    }
  }, [isPhoto, isPhotoFullscreen, setPhotoFullscreen, video]);

  useEffect(() => () => {
    if (photoFullscreenRafRef.current !== null) {
      cancelAnimationFrame(photoFullscreenRafRef.current);
      photoFullscreenRafRef.current = null;
    }
    if (isPhotoFullscreenRef.current) {
      isPhotoFullscreenRef.current = false;
      void window.electronAPI?.setPhotoFullscreen?.(false);
    }
  }, []);

  const [photoMetricsVersion, setPhotoMetricsVersion] = useState(0);

  const getPhotoZoomMetrics = useCallback((frameWidthOverride?: number, frameHeightOverride?: number): PhotoZoomMetrics => {
    const img = photoImgRef.current;
    const frame = photoFrameRef.current;
    const naturalW = img?.naturalWidth || video?.width || 0;
    const naturalH = img?.naturalHeight || video?.height || 0;
    const frameW = frameWidthOverride ?? frame?.clientWidth ?? img?.clientWidth ?? 0;
    const frameH = frameHeightOverride ?? frame?.clientHeight ?? img?.clientHeight ?? 0;
    return computePhotoZoomMetrics(naturalW, naturalH, frameW, frameH);
  }, [video?.height, video?.width]);

  const photoZoomMetrics = useMemo(
    () => getPhotoZoomMetrics(),
    // Recompute when image finishes loading, zoom/fullscreen changes, photo changes, or viewport resizes
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [getPhotoZoomMetrics, photoMetricsVersion, photoZoom, isPhotoFullscreen, viewportSize.width, viewportSize.height, video?.id],
  );

  const getFocusCheckZoom = useCallback((): number => {
    const metrics = getPhotoZoomMetrics();
    if (metrics.fitScale > 1.05) {
      return Math.min(metrics.maxZoom, Math.round(metrics.fitScale * 1000) / 1000);
    }
    return PHOTO_DEFAULT_FOCUS_ZOOM;
  }, [getPhotoZoomMetrics]);

  const applyPhotoZoom = useCallback((nextZoomRaw: number, anchor?: { clientX: number; clientY: number }) => {
    const frame = photoFrameRef.current;
    const rect = frame?.getBoundingClientRect();
    const frameW = rect?.width || frame?.clientWidth || 0;
    const frameH = rect?.height || frame?.clientHeight || 0;
    const metrics = getPhotoZoomMetrics(frameW, frameH);
    const nextZoom = nextZoomRaw <= 1.02
      ? PHOTO_MIN_ZOOM
      : Math.max(PHOTO_MIN_ZOOM, Math.min(metrics.maxZoom, Math.round(nextZoomRaw * 1000) / 1000));
    if (nextZoom === PHOTO_MIN_ZOOM) {
      resetPhotoZoom();
      return;
    }
    if (!frame || !rect || !anchor) {
      setPhotoZoom(nextZoom);
      setPhotoPan((prev) => clampPhotoPan(
        (prev.x / photoZoom) * nextZoom,
        (prev.y / photoZoom) * nextZoom,
        nextZoom,
        frameW,
        frameH,
        metrics.paintedWidth,
        metrics.paintedHeight,
      ));
      return;
    }
    const mx = anchor.clientX - (rect.left + rect.width / 2);
    const my = anchor.clientY - (rect.top + rect.height / 2);
    const nextX = mx - ((mx - photoPan.x) / photoZoom) * nextZoom;
    const nextY = my - ((my - photoPan.y) / photoZoom) * nextZoom;
    setPhotoZoom(nextZoom);
    setPhotoPan(clampPhotoPan(nextX, nextY, nextZoom, frameW, frameH, metrics.paintedWidth, metrics.paintedHeight));
  }, [getPhotoZoomMetrics, photoPan.x, photoPan.y, photoZoom, resetPhotoZoom]);

  const handlePhotoClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (!isPhoto) return;
    if (suppressPhotoClickRef.current) {
      suppressPhotoClickRef.current = false;
      return;
    }
    if (photoZoom > PHOTO_MIN_ZOOM) {
      resetPhotoZoom();
    } else {
      applyPhotoZoom(getFocusCheckZoom(), { clientX: e.clientX, clientY: e.clientY });
    }
  }, [applyPhotoZoom, getFocusCheckZoom, isPhoto, photoZoom, resetPhotoZoom]);

  const handlePhotoWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (!isPhoto) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.25 : 1 / 1.25;
    applyPhotoZoom(photoZoom * factor, { clientX: e.clientX, clientY: e.clientY });
  }, [applyPhotoZoom, isPhoto, photoZoom]);

  const handlePhotoPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!isPhoto || photoZoom <= PHOTO_MIN_ZOOM || e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    photoDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originPanX: photoPan.x,
      originPanY: photoPan.y,
      moved: false,
    };
    setIsPanningPhoto(true);
  }, [isPhoto, photoPan.x, photoPan.y, photoZoom]);

  const handlePhotoPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = photoDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) >= PHOTO_DRAG_THRESHOLD_PX) {
      drag.moved = true;
    }
    if (!drag.moved) return;
    const frame = photoFrameRef.current;
    const frameW = frame?.clientWidth ?? 0;
    const frameH = frame?.clientHeight ?? 0;
    const metrics = getPhotoZoomMetrics(frameW, frameH);
    setPhotoPan(clampPhotoPan(
      drag.originPanX + dx,
      drag.originPanY + dy,
      photoZoom,
      frameW,
      frameH,
      metrics.paintedWidth,
      metrics.paintedHeight,
    ));
  }, [getPhotoZoomMetrics, photoZoom]);

  const handlePhotoPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = photoDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (drag.moved) suppressPhotoClickRef.current = true;
    photoDragRef.current = null;
    setIsPanningPhoto(false);
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  }, []);

  // Jump to the moment a clicked grid frame was taken at: at once when the player already knows the
  // length, otherwise as soon as it does. A request for another video (the user navigated away) is dropped.
  const seekRequest = useStore((s) => s.reviewSeekRequest);
  useEffect(() => {
    if (!seekRequest) return;
    if (seekRequest.videoId !== video?.id) {
      useStore.getState().clearReviewSeekRequest();
      return;
    }
    const el = videoRef.current;
    if (!isPlaying || !el) return;
    const seek = () => {
      el.currentTime = seekRequest.secs;
      useStore.getState().clearReviewSeekRequest();
    };
    if (el.readyState >= HTMLMediaElement.HAVE_METADATA) {
      seek();
      return;
    }
    el.addEventListener('loadedmetadata', seek, { once: true });
    return () => el.removeEventListener('loadedmetadata', seek);
  }, [seekRequest, video?.id, isPlaying]);

  // When playback starts: apply persisted speed, seek if started from a thumbnail frame, and sync events
  useEffect(() => {
    if (!isPlaying) return;
    const el = videoRef.current;
    if (!el) return;

    recordDevCounter('review.playbackSessionStart');
    el.playbackRate = playbackSpeed;

    const pendingSeek = pendingSeekTimeRef.current;
    pendingSeekTimeRef.current = null;
    const applyPendingSeek = () => {
      if (pendingSeek !== null && pendingSeek > 0) {
        el.currentTime = pendingSeek;
        setCurrentTime(pendingSeek);
      }
    };
    if (pendingSeek !== null && pendingSeek > 0) {
      if (el.readyState >= 1) {
        applyPendingSeek();
      } else {
        el.addEventListener('loadedmetadata', applyPendingSeek, { once: true });
      }
    }

    const onRateChange = () => setPlaybackSpeed(el.playbackRate);
    const onPlayerPlay = () => setIsPaused(false);
    const onPlayerPause = () => setIsPaused(true);
    const onTimeUpdate = () => {
      recordDevCounter('review.playerTimeUpdate');
      setCurrentTime(el.currentTime);
    };

    el.addEventListener('ratechange', onRateChange);
    el.addEventListener('timeupdate', onTimeUpdate);
    el.addEventListener('play', onPlayerPlay);
    el.addEventListener('pause', onPlayerPause);
    return () => {
      el.removeEventListener('loadedmetadata', applyPendingSeek);
      el.removeEventListener('ratechange', onRateChange);
      el.removeEventListener('timeupdate', onTimeUpdate);
      el.removeEventListener('play', onPlayerPlay);
      el.removeEventListener('pause', onPlayerPause);
      setIsPaused(false);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying]); // intentionally excludes playbackSpeed — only apply once on start

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = effectiveGlobalMute;
    }
  }, [effectiveGlobalMute]);

  useEffect(() => {
    if (!isPlaying || !wheelSeek) return;
    const el = videoRef.current;
    const skin = el?.closest<HTMLElement>('.review-video-skin');
    if (!el || !skin) return;

    let pendingTarget: number | null = null;
    let ownTarget = 0;

    const applySeek = (target: number) => {
      if (Math.abs(target - el.currentTime) < 1e-4) return;
      ownTarget = target;
      el.currentTime = target;
    };

    // A seek from anywhere else (timeline, keys, bookmark) wins over a queued wheel step.
    const onSeeking = () => {
      if (Math.abs(el.currentTime - ownTarget) > 0.01) pendingTarget = null;
    };

    const onSeeked = () => {
      if (pendingTarget === null) return;
      const next = pendingTarget;
      pendingTarget = null;
      applySeek(next);
    };

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      if (event.target instanceof Element && event.target.closest('.video-controls-content, .media-popup, [role="menu"]')) return;
      if (!Number.isFinite(el.duration) || el.duration <= 0) return;

      const deltaSecs = wheelDeltaToSeekSeconds(event, wheelSeekSensitivity);
      if (deltaSecs === 0) return;
      event.preventDefault();

      // While a seek is in flight, currentTime already reports its destination.
      const baseTime = el.seeking ? (pendingTarget ?? el.currentTime) : el.currentTime;
      const target = clampSeekTime(baseTime + deltaSecs, el.duration);
      if (el.seeking) {
        pendingTarget = target;
      } else {
        pendingTarget = null;
        applySeek(target);
      }
    };

    skin.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('seeking', onSeeking);
    el.addEventListener('seeked', onSeeked);
    return () => {
      skin.removeEventListener('wheel', onWheel);
      el.removeEventListener('seeking', onSeeking);
      el.removeEventListener('seeked', onSeeked);
    };
  }, [isPlaying, videoUrl, wheelSeek, wheelSeekSensitivity]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.loop = isLooping;
      videoRef.current.draggable = !video?.offline;
    }
  }, [isLooping, isPlaying, video?.offline, videoUrl]);

  // shortcut: depends on NeutralVideoSkin's .video-controls-start / .video-controls-play-button DOM, eject the skin if a @videojs/react update breaks it
  useEffect(() => {
    if (!isPlaying) {
      setLoopSlot(null);
      return;
    }
    const skin = videoRef.current?.closest<HTMLElement>('.review-video-skin');
    const controlsStart = skin?.querySelector<HTMLElement>('.video-controls-start');
    if (!controlsStart) {
      setLoopSlot(null);
      return;
    }
    const slot = document.createElement('span');
    slot.className = 'review-loop-slot';
    const playButton = controlsStart.querySelector('.video-controls-play-button');
    if (playButton) playButton.after(slot);
    else controlsStart.prepend(slot);
    setLoopSlot(slot);

    const timeSlider = skin?.querySelector<HTMLElement>('.media-time-slider');
    let clipsOverlay: HTMLDivElement | null = null;
    if (timeSlider) {
      clipsOverlay = document.createElement('div');
      clipsOverlay.className = 'review-slider-clips-slot';
      const thumb = timeSlider.querySelector('.media-time-slider-thumb');
      if (thumb) timeSlider.insertBefore(clipsOverlay, thumb);
      else timeSlider.append(clipsOverlay);
      setSliderClipsSlot(clipsOverlay);
    } else {
      setSliderClipsSlot(null);
    }

    return () => {
      slot.remove();
      setLoopSlot(null);
      clipsOverlay?.remove();
      setSliderClipsSlot(null);
    };
  }, [isPlaying, videoUrl]);

  const cycleLoopMode = useCallback(() => {
    if (useStore.getState().settings.loopPlayback) {
      setLoopCurrentVideoId(null);
      useStore.getState().updateSettings({ loopPlayback: false });
      void useStore.getState().saveSettings().catch((err) => {
        console.warn('[review] Failed to save loop playback setting:', err);
      });
      return;
    }
    if (video && loopCurrentVideoId !== video.id) {
      setLoopCurrentVideoId(video.id);
      return;
    }
    setLoopCurrentVideoId(null);
    useStore.getState().updateSettings({ loopPlayback: true });
    void useStore.getState().saveSettings().catch((err) => {
      console.warn('[review] Failed to save loop playback setting:', err);
    });
  }, [loopCurrentVideoId, video]);

  useEffect(() => {
    if (!isPlaying) return;
    const el = videoRef.current;
    const track = el?.querySelector<HTMLTrackElement>('track[kind="chapters"]')?.track;
    if (!el || !track) return;

    const syncBookmarks = () => {
      track.mode = 'hidden';
      for (const cue of Array.from(track.cues ?? [])) track.removeCue(cue);
      const duration = el.duration;
      if (Number.isFinite(duration) && duration > 0) {
        const times = [...new Set(video?.bookmarks ?? [])]
          .filter((time) => Number.isFinite(time) && time >= 0 && time < duration)
          .sort((a, b) => a - b);
        times.forEach((time, index) => {
          track.addCue(new VTTCue(time, times[index + 1] ?? duration, `Bookmark at ${formatDuration(time)}`));
        });
      }
      // Video.js listens to the track list, rather than individual cue edits.
      el.textTracks.dispatchEvent(new Event('change'));
    };

    syncBookmarks();
    el.addEventListener('loadedmetadata', syncBookmarks);
    el.addEventListener('durationchange', syncBookmarks);
    return () => {
      el.removeEventListener('loadedmetadata', syncBookmarks);
      el.removeEventListener('durationchange', syncBookmarks);
    };
  }, [isPlaying, videoUrl, video?.bookmarks]);

  // Hovering the seek bar shows the actual footage at that moment, as most players do: a second, muted
  // <video> of the same file is seeked to the hovered time. It lives outside the memoized player, and
  // seeks never queue up: a new position is only requested once the previous one has landed.
  useEffect(() => {
    if (!isPlaying) return;
    const el = videoRef.current;
    const skin = el?.closest<HTMLElement>('.review-video-skin');
    if (!el || !skin) return;

    const popup = document.createElement('div');
    popup.className = 'review-scrub-preview';
    popup.hidden = true;
    const preview = document.createElement('video');
    preview.muted = true;
    preview.preload = 'auto';
    preview.src = videoUrl;
    const label = document.createElement('span');
    popup.append(preview, label);
    skin.append(popup);

    let wanted: number | null = null;
    let seeking = false;
    const seekNext = () => {
      if (seeking || wanted === null) return;
      seeking = true;
      preview.currentTime = wanted;
      wanted = null;
    };
    const onSeeked = () => { seeking = false; seekNext(); };
    preview.addEventListener('seeked', onSeeked);

    const onMove = (event: PointerEvent) => {
      const slider = event.target instanceof Element ? event.target.closest<HTMLElement>('.media-time-slider') : null;
      if (!slider || !Number.isFinite(el.duration) || el.duration <= 0) {
        popup.hidden = true;
        return;
      }
      const sliderRect = slider.getBoundingClientRect();
      const skinRect = skin.getBoundingClientRect();
      const fraction = Math.min(1, Math.max(0, (event.clientX - sliderRect.left) / sliderRect.width));
      const time = fraction * el.duration;
      popup.hidden = false;
      const half = popup.offsetWidth / 2;
      const center = Math.min(skinRect.width - half, Math.max(half, event.clientX - skinRect.left));
      popup.style.left = `${center}px`;
      popup.style.bottom = `${skinRect.bottom - sliderRect.top + 10}px`;
      label.textContent = formatDuration(time);
      wanted = time;
      seekNext();
    };
    const hide = () => { popup.hidden = true; };
    skin.addEventListener('pointermove', onMove);
    skin.addEventListener('pointerleave', hide);
    return () => {
      skin.removeEventListener('pointermove', onMove);
      skin.removeEventListener('pointerleave', hide);
      preview.removeEventListener('seeked', onSeeked);
      preview.removeAttribute('src');
      preview.load();
      popup.remove();
    };
  }, [isPlaying, videoUrl]);

  // Show an overlay when Chromium can't decode the audio stream (AC3/EAC3/DTS etc.)
  // Muting doesn't prevent decoding — only an external player can handle these codecs.
  useEffect(() => {
    if (!isPlaying) return;
    const el = videoRef.current;
    if (!el) return;
    const onError = () => {
      if (el.error?.code === MediaError.MEDIA_ERR_DECODE) setAudioDecodeError(true);
    };
    el.addEventListener('error', onError);
    return () => el.removeEventListener('error', onError);
  }, [isPlaying]);

  const advance = useCallback(() => {
    if (reviewIndex < total) setReviewIndex(reviewIndex + 1);
  }, [reviewIndex, total, setReviewIndex]);

  const goBack = useCallback(() => {
    if (reviewIndex > 0) setReviewIndex(reviewIndex - 1);
  }, [reviewIndex, setReviewIndex]);

  const jumpToNextUndecided = useCallback(() => {
    if (total === 0) return;
    const nextAfterCurrent = pendingIndexes.find((index) => index > reviewIndex);
    const wrappedIndex = nextAfterCurrent
      ?? pendingIndexes.find((index) => index !== reviewIndex);

    if (wrappedIndex !== undefined) {
      setIsPlaying(false);
      setReviewIndex(wrappedIndex);
      return;
    }

    pushToast({
      title: 'No undecided videos',
      detail: 'Every other video in this review scope already has a decision.',
      kind: 'info',
      dedupeKey: 'review-next-undecided-empty',
    });
  }, [pendingIndexes, pushToast, reviewIndex, setReviewIndex, total]);

  const markKeep = useCallback(() => {
    if (!video) return;
    setVideoStatus(video.id, 'keep');
    advance();
  }, [video, advance, setVideoStatus]);

  const markDelete = useCallback(() => {
    if (!video) return;
    setVideoStatus(video.id, 'delete');
    advance();
  }, [video, advance, setVideoStatus]);

  const skip = useCallback(() => {
    if (!video) return;
    setVideoStatus(video.id, 'skipped');
    advance();
  }, [video, advance, setVideoStatus]);

  const resetStatus = useCallback(() => {
    if (!video) return;
    setVideoStatus(video.id, 'pending');
  }, [video, setVideoStatus]);

  const handleUndo = useCallback(() => { undo(); }, [undo]);

  // After an undo or redo, show the video it changed when it is in this review.
  const historyJump = useStore((s) => s.historyJump);
  const handledHistoryJumpRef = useRef(historyJump?.id ?? 0);
  useEffect(() => {
    if (!historyJump || handledHistoryJumpRef.current === historyJump.id) return;
    handledHistoryJumpRef.current = historyJump.id;
    const index = reviewVideos.findIndex((item) => historyJump.videoIds.includes(item.id));
    if (index < 0 || index === reviewIndex) return;
    setIsPlaying(false);
    setReviewIndex(index);
  }, [historyJump, reviewVideos, reviewIndex, setReviewIndex]);

  // A click on a frame of the strip plays from the moment it was taken.
  const thumbsPerVideo = useStore((s) => s.settings.thumbsPerVideo);
  const handleFrameClick = useCallback((index: number) => {
    if (!video) return;
    if (!canPlayInReview) {
      if (window.electronAPI) openVideoExternally(video.path);
      return;
    }
    const secs = thumbnailSeekSecs(video, index, skipIntroDelaySecs, thumbsPerVideo);
    if (secs) useStore.setState({ reviewSeekRequest: { requestId: Date.now(), videoId: video.id, secs } });
    setIsPlaying(true);
  }, [canPlayInReview, skipIntroDelaySecs, thumbsPerVideo, video]);

  const handlePlay = useCallback(() => {
    if (!video) return;
    if (isPhoto) {
      if (photoSpacebarAction === 'external') {
        if (window.electronAPI) openVideoExternally(video.path);
      } else {
        togglePhotoFullscreen();
      }
      return;
    }
    if (!canPlayInReview) {
      if (window.electronAPI) openVideoExternally(video.path);
      return;
    }
    if (!isPlaying) {
      setIsPlaying(true);
      return;
    }
    // Pausing keeps the player open on the current frame; Esc returns to the thumbnails.
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play().catch((err) => console.warn('[review] Could not resume playback:', err));
    } else {
      el.pause();
    }
  }, [video, isPhoto, photoSpacebarAction, togglePhotoFullscreen, canPlayInReview, isPlaying]);

  const close = useCallback(() => {
    beginDevInteraction('review.exit');
    setReviewMode(false);
  }, [setReviewMode]);

  const handleReviewContextMenu = useCallback((event: React.MouseEvent) => {
    if (!video) return;
    event.preventDefault();
    setContextMenu({ x: event.clientX, y: event.clientY });
  }, [video]);

  const handleCopyPath = useCallback(async () => {
    if (!video) return;
    try {
      await copyTextToClipboard(video.path);
      pushToast({
        title: 'Path copied',
        detail: buildCopyPathSuccessDetail(video.path),
        kind: 'success',
      });
    } catch (error) {
      console.error('Failed to copy path:', error);
      pushToast({
        title: 'Copy failed',
        detail: 'The path could not be copied to the clipboard.',
        kind: 'error',
      });
    }
  }, [pushToast, video]);

  const addBookmarkNow = useCallback(() => {
    if (!video || !videoRef.current) return;
    addBookmark(video.id, videoRef.current.currentTime);
  }, [video, addBookmark]);

  const seekTo = useCallback((time: number) => {
    if (videoRef.current) videoRef.current.currentTime = time;
  }, []);

  // ── Multi-Clip Editor state (persisted per video in current session) ──
  const clipsByVideoRef = useRef<Map<string, ReviewClipItem[]>>(new Map());
  const [pendingInSecs, setPendingInSecs] = useState<number | null>(null);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [clipPreviewMode, setClipPreviewMode] = useState<ClipPreviewMode>(null);
  const [sendClipsModalOpen, setSendClipsModalOpen] = useState(false);

  // ── Inline Click-to-Rename state ──
  const renameVideoFile = useStore((s) => s.renameVideoFile);
  const [isRenamingFilename, setIsRenamingFilename] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renamingBusy, setRenamingBusy] = useState(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const pendingRenameResumeRef = useRef<{
    oldVideoId: string;
    wasPlaying: boolean;
    wasPaused: boolean;
    resumeTime: number;
    playbackRate: number;
    oldClips: ReviewClipItem[];
    oldPendingInSecs: number | null;
    oldSelectedClipId: string | null;
  } | null>(null);

  const splitFilename = useCallback((filename: string) => {
    const dot = filename.lastIndexOf('.');
    if (dot <= 0) return { stem: filename, ext: '' };
    return { stem: filename.slice(0, dot), ext: filename.slice(dot) };
  }, []);

  const startInlineRename = useCallback(() => {
    if (!video || video.offline) return;
    const { stem } = splitFilename(video.filename);
    setRenameDraft(stem);
    setIsRenamingFilename(true);
    requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  }, [splitFilename, video]);

  const cancelInlineRename = useCallback(() => {
    setIsRenamingFilename(false);
    setRenameDraft('');
  }, []);

  const commitInlineRename = useCallback(async () => {
    if (!video || !isRenamingFilename || renamingBusy) return;
    const trimmed = renameDraft.trim();
    const { stem } = splitFilename(video.filename);
    if (!trimmed || trimmed === stem) {
      setIsRenamingFilename(false);
      return;
    }
    const el = videoRef.current;
    pendingRenameResumeRef.current = {
      oldVideoId: video.id,
      wasPlaying: isPlaying,
      wasPaused: Boolean(el?.paused),
      resumeTime: el && Number.isFinite(el.currentTime) ? el.currentTime : currentTime,
      playbackRate: el && Number.isFinite(el.playbackRate) ? el.playbackRate : playbackSpeed,
      oldClips: clips,
      oldPendingInSecs: pendingInSecs,
      oldSelectedClipId: selectedClipId,
    };
    setRenamingBusy(true);
    try {
      const res = await renameVideoFile(video.id, trimmed);
      if (res.ok) {
        setIsRenamingFilename(false);
        pushToast({
          title: 'Renamed file',
          detail: res.newFilename || trimmed,
          kind: 'success',
        });
      } else {
        pendingRenameResumeRef.current = null;
        pushToast({
          title: 'Could not rename file',
          detail: res.error || 'Rename failed.',
          kind: 'error',
        });
      }
    } catch (err) {
      pendingRenameResumeRef.current = null;
      throw err;
    } finally {
      setRenamingBusy(false);
    }
  }, [clips, currentTime, isPlaying, isRenamingFilename, pendingInSecs, playbackSpeed, pushToast, renameDraft, renameVideoFile, renamingBusy, selectedClipId, splitFilename, video]);

  useEffect(() => {
    setIsRenamingFilename(false);
    setRenameDraft('');
  }, [video?.id]);

  const activeVideoId = video?.id ?? null;
  const effectiveDurationSecs = (videoRef.current?.duration && Number.isFinite(videoRef.current.duration)
    ? videoRef.current.duration
    : video?.durationSecs) ?? 0;

  useEffect(() => {
    if (!activeVideoId) {
      setClips([]);
      setPendingInSecs(null);
      setSelectedClipId(null);
      setClipPreviewMode(null);
      setSendClipsModalOpen(false);
      return;
    }
    const renameResume = pendingRenameResumeRef.current;
    if (renameResume && renameResume.oldVideoId !== activeVideoId) {
      setClips(renameResume.oldClips);
      setPendingInSecs(renameResume.oldPendingInSecs);
      setSelectedClipId(renameResume.oldSelectedClipId);
      setClipPreviewMode(null);
      return;
    }
    const saved = clipsByVideoRef.current.get(activeVideoId) ?? [];
    setClips(saved);
    setPendingInSecs(null);
    setSelectedClipId(saved[0]?.id ?? null);
    setClipPreviewMode(null);
  }, [activeVideoId]);

  // Restore exact playback position and paused/playing state after an inline rename reloads videoUrl.
  useEffect(() => {
    const pending = pendingRenameResumeRef.current;
    if (!pending || !video || video.id === pending.oldVideoId) return;
    pendingRenameResumeRef.current = null;
    if (!isPlaying || !pending.wasPlaying) return;
    const el = videoRef.current;
    if (!el) return;

    const { resumeTime, wasPaused, playbackRate } = pending;
    let cancelled = false;
    const restore = () => {
      if (cancelled) return;
      el.playbackRate = playbackRate;
      if (resumeTime > 0) {
        const maxTime = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : resumeTime;
        el.currentTime = Math.min(resumeTime, maxTime);
        setCurrentTime(el.currentTime);
      }
      if (wasPaused) {
        el.pause();
        setIsPaused(true);
      }
    };

    if (el.readyState >= HTMLMediaElement.HAVE_METADATA) {
      restore();
      return;
    }
    el.addEventListener('loadedmetadata', restore, { once: true });
    return () => {
      cancelled = true;
      el.removeEventListener('loadedmetadata', restore);
    };
  }, [isPlaying, video, videoUrl]);

  const updateClipsForCurrent = useCallback((updater: (prev: ReviewClipItem[]) => ReviewClipItem[]) => {
    if (!activeVideoId) return;
    setClips((prev) => {
      const next = updater(prev);
      clipsByVideoRef.current.set(activeVideoId, next);
      return next;
    });
  }, [activeVideoId]);

  const clipColorCounterRef = useRef<number>(0);
  const nextClipColorIndex = useCallback(() => {
    const idx = clipColorCounterRef.current;
    clipColorCounterRef.current += 1;
    return idx;
  }, []);

  const [sceneDetectRunning, setSceneDetectRunning] = useState(false);
  const [sceneDetectPercent, setSceneDetectPercent] = useState(0);
  const sceneDetectJobIdRef = useRef<string | null>(null);

  useEffect(() => {
    const unsub = window.electronAPI?.onSceneDetectProgress?.((progress) => {
      if (sceneDetectJobIdRef.current && progress.jobId === sceneDetectJobIdRef.current) {
        setSceneDetectPercent(progress.percent);
      }
    });
    return () => {
      unsub?.();
      if (sceneDetectJobIdRef.current) {
        void window.electronAPI?.cancelVideoSceneDetect?.(sceneDetectJobIdRef.current);
        sceneDetectJobIdRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    // Cancel any in-flight scene detection if the user navigates to a different video
    if (sceneDetectJobIdRef.current) {
      void window.electronAPI?.cancelVideoSceneDetect?.(sceneDetectJobIdRef.current);
      sceneDetectJobIdRef.current = null;
      setSceneDetectRunning(false);
      setSceneDetectPercent(0);
    }
  }, [activeVideoId]);

  const handleCancelSceneDetect = useCallback(() => {
    if (sceneDetectJobIdRef.current) {
      void window.electronAPI?.cancelVideoSceneDetect?.(sceneDetectJobIdRef.current);
      sceneDetectJobIdRef.current = null;
    }
    setSceneDetectRunning(false);
    setSceneDetectPercent(0);
  }, []);

  const handleRunSceneDetect = useCallback(async (opts: SceneDetectOptions) => {
    if (!video || isPhoto || sceneDetectRunning || !window.electronAPI?.detectVideoScenes) return;
    const jobId = `sd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    sceneDetectJobIdRef.current = jobId;
    setSceneDetectRunning(true);
    setSceneDetectPercent(0);
    try {
      const res = await window.electronAPI.detectVideoScenes({
        jobId,
        sourcePath: video.path,
        durationSecs: effectiveDurationSecs,
        detectionMode: opts.detectionMode,
        minBlackDurationSecs: opts.minBlackDurationSecs,
        cutThreshold: opts.cutThreshold,
        highConfidenceSilence: opts.highConfidenceSilence,
        minClipLengthSecs: opts.minClipLengthSecs,
      });
      if (sceneDetectJobIdRef.current !== jobId) return;
      sceneDetectJobIdRef.current = null;
      setSceneDetectRunning(false);
      setSceneDetectPercent(0);

      if (res.cancelled) return;
      if (!res.ok) {
        pushToast({
          title: 'Scene detection failed',
          detail: res.error || 'FFmpeg could not scan this video.',
          kind: 'error',
        });
        return;
      }
      const isCuts = opts.detectionMode === 'cuts';
      if (!res.clips.length) {
        pushToast({
          title: 'No clips detected',
          detail: res.blackGapsCount === 0
            ? (isCuts ? 'No hard cuts matched your sensitivity threshold.' : 'No black-frame breaks matched your threshold.')
            : `Found ${res.blackGapsCount} ${isCuts ? 'cut(s)' : 'black gap(s)'}, but none spaced at least ${opts.minClipLengthSecs}s apart.`,
          kind: 'info',
        });
        return;
      }

      const detected: ReviewClipItem[] = res.clips.map((c, idx) => ({
        id: `clip-sd-${Date.now()}-${idx}`,
        startSecs: c.startSecs,
        endSecs: c.endSecs,
        label: c.label,
        colorIndex: nextClipColorIndex(),
      }));
      updateClipsForCurrent(() => detected);
      setSelectedClipId(detected[0]?.id ?? null);
      setPendingInSecs(null);
      setClipPreviewMode(null);
      const breakNoun = isCuts ? 'hard cut' : 'black-frame break';
      pushToast({
        title: `Detected ${detected.length} ${detected.length === 1 ? 'clip' : 'clips'}`,
        detail: opts.highConfidenceSilence
          ? `${res.filteredGapsCount} ${breakNoun}+silence match(es)`
          : `${res.blackGapsCount} ${breakNoun}(s) matched`,
        kind: 'success',
      });
    } catch (err) {
      if (sceneDetectJobIdRef.current === jobId) {
        sceneDetectJobIdRef.current = null;
        setSceneDetectRunning(false);
        setSceneDetectPercent(0);
      }
      pushToast({
        title: 'Scene detection failed',
        detail: err instanceof Error ? err.message : String(err),
        kind: 'error',
      });
    }
  }, [effectiveDurationSecs, isPhoto, nextClipColorIndex, pushToast, sceneDetectRunning, updateClipsForCurrent, video]);

  const handleSetClipIn = useCallback(() => {
    if (!video || isPhoto || !videoRef.current) return;
    const t = Math.round(videoRef.current.currentTime * 100) / 100;
    setClipBarOpen(true);
    setPendingInSecs(t);
  }, [isPhoto, video]);

  const handleSetClipOut = useCallback(() => {
    if (!video || isPhoto || !videoRef.current) return;
    const t = Math.round(videoRef.current.currentTime * 100) / 100;
    setClipBarOpen(true);

    if (pendingInSecs !== null) {
      if (t <= pendingInSecs + 0.1) {
        pushToast({
          title: 'Out point must be after In point',
          detail: `Current playhead (${formatDuration(t)}) is at or before In (${formatDuration(pendingInSecs)}).`,
          kind: 'warning',
        });
        return;
      }
      const newId = `clip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const colorIndex = nextClipColorIndex();
      updateClipsForCurrent((prev) => [
        ...prev,
        {
          id: newId,
          startSecs: pendingInSecs,
          endSecs: t,
          label: `Clip ${prev.length + 1}`,
          colorIndex,
        },
      ]);
      setSelectedClipId(newId);
      setPendingInSecs(null);
      return;
    }

    if (selectedClipId) {
      const target = clips.find((c) => c.id === selectedClipId);
      if (target && t > target.startSecs + 0.1) {
        updateClipsForCurrent((prev) => prev.map((c) => (c.id === selectedClipId ? { ...c, endSecs: t } : c)));
        return;
      }
    }

    pushToast({
      title: 'Set an In point first (I)',
      detail: 'Press I at the clip start, scrub forward, then press O to finish the clip.',
      kind: 'info',
    });
  }, [clips, isPhoto, nextClipColorIndex, pendingInSecs, pushToast, selectedClipId, updateClipsForCurrent, video]);

  const handleUpdateClip = useCallback((clipId: string, patch: Partial<Pick<ReviewClipItem, 'startSecs' | 'endSecs' | 'label'>>) => {
    updateClipsForCurrent((prev) => prev.map((c) => (c.id === clipId ? { ...c, ...patch } : c)));
  }, [updateClipsForCurrent]);

  const handleRemoveClip = useCallback((clipId: string) => {
    setClipPreviewMode((prev) => (prev?.type === 'single' && prev.clipId === clipId ? null : prev));
    updateClipsForCurrent((prev) => prev.filter((c) => c.id !== clipId));
    setSelectedClipId((prev) => (prev === clipId ? null : prev));
  }, [updateClipsForCurrent]);

  const handleMoveClip = useCallback((clipId: string, dir: 'up' | 'down') => {
    updateClipsForCurrent((prev) => {
      const idx = prev.findIndex((c) => c.id === clipId);
      if (idx < 0) return prev;
      const swapIdx = dir === 'up' ? idx - 1 : idx + 1;
      if (swapIdx < 0 || swapIdx >= prev.length) return prev;
      const copy = prev.slice();
      [copy[idx], copy[swapIdx]] = [copy[swapIdx]!, copy[idx]!];
      return copy;
    });
  }, [updateClipsForCurrent]);

  const handleMergeClipWithNext = useCallback((clipId: string) => {
    setClipPreviewMode(null);
    updateClipsForCurrent((prev) => {
      const idx = prev.findIndex((c) => c.id === clipId);
      if (idx < 0 || idx >= prev.length - 1) return prev;
      const cur = prev[idx]!;
      const next = prev[idx + 1]!;
      const merged: ReviewClipItem = {
        ...cur,
        startSecs: Math.min(cur.startSecs, next.startSecs),
        endSecs: Math.max(cur.endSecs, next.endSecs),
      };
      return [...prev.slice(0, idx), merged, ...prev.slice(idx + 2)];
    });
  }, [updateClipsForCurrent]);

  const handleInvertClipRanges = useCallback(() => {
    if (!effectiveDurationSecs || clips.length === 0) return;
    const sorted = clips.slice().sort((a, b) => a.startSecs - b.startSecs);
    // Merge overlapping ranges before inverting
    const merged: Array<{ start: number; end: number }> = [];
    for (const c of sorted) {
      const last = merged[merged.length - 1];
      if (!last || c.startSecs > last.end) {
        merged.push({ start: c.startSecs, end: c.endSecs });
      } else {
        last.end = Math.max(last.end, c.endSecs);
      }
    }
    const inverted: ReviewClipItem[] = [];
    let cursor = 0;
    for (const m of merged) {
      if (m.start - cursor > 0.2) {
        inverted.push({
          id: `clip-${Date.now()}-${inverted.length}`,
          startSecs: Math.round(cursor * 100) / 100,
          endSecs: Math.round(m.start * 100) / 100,
          label: `Clip ${inverted.length + 1}`,
          colorIndex: nextClipColorIndex(),
        });
      }
      cursor = Math.max(cursor, m.end);
    }
    if (effectiveDurationSecs - cursor > 0.2) {
      inverted.push({
        id: `clip-${Date.now()}-${inverted.length}`,
        startSecs: Math.round(cursor * 100) / 100,
        endSecs: Math.round(effectiveDurationSecs * 100) / 100,
        label: `Clip ${inverted.length + 1}`,
        colorIndex: nextClipColorIndex(),
      });
    }
    updateClipsForCurrent(() => inverted);
    setSelectedClipId(inverted[0]?.id ?? null);
    setClipPreviewMode(null);
  }, [clips, effectiveDurationSecs, nextClipColorIndex, updateClipsForCurrent]);

  const handleImportBookmarksAsClips = useCallback(() => {
    if (bookmarks.length < 2) return;
    const sorted = [...new Set(bookmarks)].sort((a, b) => a - b);
    const created: ReviewClipItem[] = [];
    for (let i = 0; i + 1 < sorted.length; i += 2) {
      const start = sorted[i]!;
      const end = sorted[i + 1]!;
      if (end > start + 0.1) {
        created.push({
          id: `clip-bm-${Date.now()}-${i}`,
          startSecs: Math.round(start * 100) / 100,
          endSecs: Math.round(end * 100) / 100,
          label: `Clip ${created.length + 1}`,
          colorIndex: nextClipColorIndex(),
        });
      }
    }
    if (sorted.length % 2 === 1 && effectiveDurationSecs > sorted[sorted.length - 1]! + 0.2) {
      created.push({
        id: `clip-bm-${Date.now()}-last`,
        startSecs: Math.round(sorted[sorted.length - 1]! * 100) / 100,
        endSecs: Math.round(effectiveDurationSecs * 100) / 100,
        label: `Clip ${created.length + 1}`,
        colorIndex: nextClipColorIndex(),
      });
    }
    if (created.length > 0) {
      updateClipsForCurrent(() => created);
      setSelectedClipId(created[0]!.id);
      setClipBarOpen(true);
    }
  }, [bookmarks, effectiveDurationSecs, updateClipsForCurrent]);

  const handlePlaySingleClip = useCallback((clip: ReviewClipItem) => {
    const el = videoRef.current;
    if (!el) return;
    setSelectedClipId(clip.id);
    setClipPreviewMode({ type: 'single', clipId: clip.id });
    el.currentTime = clip.startSecs;
    void el.play().catch(() => {});
  }, []);

  const handleTogglePreviewCombined = useCallback(() => {
    const el = videoRef.current;
    if (!el || clips.length === 0) return;
    if (clipPreviewMode?.type === 'combined') {
      setClipPreviewMode(null);
      el.pause();
      return;
    }
    setSelectedClipId(clips[0]!.id);
    setClipPreviewMode({ type: 'combined', clipIndex: 0 });
    el.currentTime = clips[0]!.startSecs;
    void el.play().catch(() => {});
  }, [clipPreviewMode?.type, clips]);

  // Live single-clip and combined-clips preview playback controller
  useEffect(() => {
    if (!isPlaying || !clipPreviewMode) return;
    const el = videoRef.current;
    if (!el) return;

    const onTimeUpdate = () => {
      if (clipPreviewMode.type === 'single') {
        const clip = clips.find((c) => c.id === clipPreviewMode.clipId);
        if (!clip || el.currentTime >= clip.endSecs) {
          el.pause();
          setClipPreviewMode(null);
        }
        return;
      }
      // Combined preview
      const currentClip = clips[clipPreviewMode.clipIndex];
      if (!currentClip) {
        el.pause();
        setClipPreviewMode(null);
        return;
      }
      if (el.currentTime >= currentClip.endSecs) {
        const nextIdx = clipPreviewMode.clipIndex + 1;
        const nextClip = clips[nextIdx];
        if (nextClip) {
          setSelectedClipId(nextClip.id);
          setClipPreviewMode({ type: 'combined', clipIndex: nextIdx });
          el.currentTime = nextClip.startSecs;
          if (el.paused) void el.play().catch(() => {});
        } else {
          el.pause();
          setClipPreviewMode(null);
        }
      }
    };

    el.addEventListener('timeupdate', onTimeUpdate);
    return () => el.removeEventListener('timeupdate', onTimeUpdate);
  }, [clipPreviewMode, clips, isPlaying]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (shortcutsBlocked || sendClipsModalOpen || isRenamingFilename) return;
      if (document.querySelector('.settings-overlay, .shortcuts-overlay')) return;
      if (isEditableKeyboardTarget(e.target)) return;
      // Stand down while the keybind recorder is capturing
      if (document.body.hasAttribute('data-capturing-keybind')) return;
      // This capture listener runs before an open menu's own keys: Escape there closes the menu, not Review.
      if (e.target instanceof Element && e.target.closest('[role="menu"]')) return;

      const s = useStore.getState().settings;

      // Escape is always hardcoded — not configurable
      // Skip if Shift is held (reserved for privacy screen toggle in App.tsx)
      if (e.key === 'Escape' && !e.shiftKey) {
        e.preventDefault();
        if (isPlaying) setIsPlaying(false);
        else if (isPhoto && photoZoom > PHOTO_MIN_ZOOM) resetPhotoZoom();
        else if (isPhoto && (isPhotoFullscreen || isPhotoFullscreenRef.current)) setPhotoFullscreen(false);
        else close();
        return;
      }

      if (
        video &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        const slot = getFolderHotkeySlot(e);
        if (slot && s.folderHotkeys?.[slot]?.folderPath) {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (isPlaying) setIsPlaying(false);
          void moveVideosToHotkeyFolder(slot, [video.id]);
          return;
        }
      }

      if (isFocusableKeyboardTarget(e.target)) return;

      // Playing-context shortcuts
      if (isPlaying) {
        if (matchesKeybind(e, s.keySeekBack)) {
          e.preventDefault();
          if (videoRef.current) videoRef.current.currentTime = Math.max(0, videoRef.current.currentTime - s.seekStepSecs);
          return;
        }
        if (matchesKeybind(e, s.keySeekForward)) {
          e.preventDefault();
          if (videoRef.current) videoRef.current.currentTime += s.seekStepSecs;
          return;
        }
        if (matchesKeybind(e, s.keySpeedDown)) {
          e.preventDefault();
          if (videoRef.current) {
            const speeds = [0.5, 0.75, 1, 1.25, 1.5, 2];
            const idx = speeds.indexOf(videoRef.current.playbackRate);
            if (idx > 0) videoRef.current.playbackRate = speeds[idx - 1];
          }
          return;
        }
        if (matchesKeybind(e, s.keySpeedUp)) {
          e.preventDefault();
          if (videoRef.current) {
            const speeds = [0.5, 0.75, 1, 1.25, 1.5, 2];
            const idx = speeds.indexOf(videoRef.current.playbackRate);
            if (idx < speeds.length - 1) videoRef.current.playbackRate = speeds[idx + 1];
          }
          return;
        }
        if (s.features.bookmarks && matchesKeybind(e, s.keyBookmark)) {
          e.preventDefault();
          addBookmarkNow();
          return;
        }
        if (!isPhoto && !e.metaKey && !e.ctrlKey && !e.altKey) {
          const lower = e.key.toLowerCase();
          if (!e.shiftKey && (e.key === ',' || e.key === '.')) {
            const el = videoRef.current;
            if (el) {
              e.preventDefault();
              e.stopPropagation();
              el.pause();
              const fps = video?.fps && video.fps > 0 ? video.fps : 30;
              const step = 1 / fps;
              const dur = Number.isFinite(el.duration) ? el.duration : (video?.durationSecs ?? el.currentTime + 1);
              el.currentTime = Math.max(0, Math.min(dur, el.currentTime + (e.key === '.' ? step : -step)));
            }
            return;
          }
          if (lower === 'i') {
            e.preventDefault();
            e.stopPropagation();
            handleSetClipIn();
            return;
          }
          if (lower === 'o') {
            e.preventDefault();
            e.stopPropagation();
            handleSetClipOut();
            return;
          }
        }
      } else {
        // Not-playing navigation
        if (matchesKeybind(e, s.keyPrevVideo)) { e.preventDefault(); goBack(); return; }
        if (matchesKeybind(e, s.keyNextVideo)) { e.preventDefault(); advance(); return; }
      }

      // Context-independent shortcuts
      if (e.key === 'F2' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && video && !video.offline) {
        e.preventDefault();
        startInlineRename();
        return;
      }
      if (matchesKeybind(e, s.keyExternalPlayer)) {
        e.preventDefault();
        if (window.electronAPI && video?.path) openVideoExternally(video.path);
        return;
      }
      if (s.features.nextUndecided && matchesKeybind(e, s.keyNextUndecided)) {
        if (isFocusableKeyboardTarget(e.target)) return;
        e.preventDefault();
        jumpToNextUndecided();
        return;
      }
      if (matchesKeybind(e, s.keyEnterPlay)) {
        e.preventDefault();
        if (isPlaying) setIsPlaying(false);
        else handlePlay();
        return;
      }
      // A hidden feature must not change data the person cannot see.
      if (s.features.favorites && video && matchesKeybind(e, s.keyFavorite)) { e.preventDefault(); toggleFavorite(video.id); return; }
      if (s.features.ratings && video) {
        const step = matchesKeybind(e, s.keyRatingUp) ? 1 : matchesKeybind(e, s.keyRatingDown) ? -1 : 0;
        if (step !== 0) {
          e.preventDefault();
          // Clamped, not wrapped: five stars is as high as it goes, and lowering from one clears it.
          const next = Math.min(5, Math.max(0, (video.rating ?? 0) + step)) as Parameters<typeof setVideoRating>[1];
          if (next !== (video.rating ?? 0)) setVideoRating(video.id, next);
          return;
        }
      }
      if (matchesKeybind(e, s.keyKeep))      { e.preventDefault(); markKeep(); return; }
      if (matchesKeybind(e, s.keyDelete))    { e.preventDefault(); markDelete(); return; }
      if (matchesKeybind(e, s.keySkip))      { e.preventDefault(); skip(); return; }
      if (matchesKeybind(e, s.keyReset))     { e.preventDefault(); resetStatus(); return; }
      if (matchesKeybind(e, s.keyUndo))      { e.preventDefault(); handleUndo(); return; }
      if (matchesKeybind(e, s.keyPlay))      { e.preventDefault(); handlePlay(); return; }
    };

    // Run before the embedded player so configured Review shortcuts (notably K)
    // cannot be consumed by the player's own keyboard bindings first.
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [markKeep, markDelete, skip, resetStatus, handleUndo, close, goBack, advance, handlePlay, isPlaying, isPhoto, isPhotoFullscreen, setPhotoFullscreen, photoZoom, resetPhotoZoom, video, addBookmarkNow, handleSetClipIn, handleSetClipOut, startInlineRename, jumpToNextUndecided, shortcutsBlocked, sendClipsModalOpen, isRenamingFilename, toggleFavorite, setVideoRating, moveVideosToHotkeyFolder]);

  const handleReviewDragStart = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (!video || video.offline) return;
    if (isPlaying && e.target instanceof Element && e.target.closest('.video-controls-content, .video-controls-center, .review-decode-error-overlay, button, [role="slider"]')) {
      return;
    }
    e.preventDefault();
    startVideoFileDrag([video.path], video.thumbnails[0] ?? null);
  }, [isPlaying, video]);

  if (!video) {
    return (
      <div className="review-mode review-preview">
        <div className="review-finished">
          <div className="review-finished-kicker">Review complete</div>
          <h2>{scopeLabel}</h2>
          <p>{total} {total === 1 ? 'video' : 'videos'} in this review scope.</p>
          <div className="review-summary-grid">
            <div className="review-summary-item summary-keep">
              <span>{summary.keep}</span>
              <label>Keep</label>
            </div>
            <div className="review-summary-item summary-delete">
              <span>{summary.delete}</span>
              <label>Delete</label>
            </div>
            <div className="review-summary-item summary-skip">
              <span>{summary.skipped}</span>
              <label>Skipped</label>
            </div>
            <div className="review-summary-item">
              <span>{summary.pending}</span>
              <label>Pending</label>
            </div>
          </div>
          {summary.deleteSize > 0 && (
            <div className="review-summary-delete-size">
              {formatSize(summary.deleteSize)} marked for deletion
            </div>
          )}
          <button className="btn btn-accent" onClick={close} style={{ marginTop: 18 }}>
            Back to Grid
          </button>
        </div>
      </div>
    );
  }

  const showPause = isPlaying && !isPaused;
  const revealLabel = `Reveal in ${fileManagerName()}`;
  const revealShortcut = `${modKeyName()}+E`;

  const statusClass =
    video.status === 'keep' ? 'review-keep' :
    video.status === 'delete' ? 'review-delete' :
    video.status === 'skipped' ? 'review-skip' : '';

  const contextMenuItems = buildReviewVideoMenu({
    onOpenExternal: () => {
      openVideoExternally(video.path);
    },
    onReveal: () => {
      revealInExplorer(video.path);
    },
    onRename: !video.offline ? startInlineRename : undefined,
    onCopyPath: () => {
      void handleCopyPath();
    },
    onResetEverything: () => {
      const undo = runWithUndoAction(() => useStore.getState().resetVideoDecisions([video.id]));
      pushToast({ title: 'Reset everything', detail: video.filename, kind: 'success', ...undo });
    },
  });

  return (
    <div
      className={`review-mode ${isPlaying ? 'review-playing' : 'review-preview'} ${statusClass} ${video.offline ? 'review-offline' : ''} ${isPlaying && keepReviewControlsVisible ? 'review-controls-persistent' : ''} ${isPhoto && isPhotoFullscreen ? 'is-photo-fullscreen' : ''} ${isPhoto && isPhotoFullscreenTransitioning ? 'is-photo-fullscreen-transitioning' : ''}`}
      style={{ '--review-media-width': `${reviewMediaWidth}px`, '--review-player-width': `${reviewPlayerWidth}px` } as CSSProperties}
    >
      <button className="review-close" onClick={close} title="Close (Esc)">
        <X size={20} />
      </button>

      <div
        className="review-counter review-counter-progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progressPct)}
        style={{ '--review-progress': `${progressPct}%` } as CSSProperties}
      >
        <span className="review-counter-text">{reviewIndex + 1} / {total} - {decidedCount} decided, {remainingCount} remaining</span>
      </div>

      <div className={`review-content ${isPlaying ? 'playing' : ''}`}>
        <button
          className="review-nav review-nav-left"
          onClick={goBack}
          disabled={reviewIndex === 0}
        >
          <ChevronLeft size={28} />
        </button>

        <div className="review-center" onContextMenu={handleReviewContextMenu}>
          <div
            ref={isPhoto ? photoFrameRef : undefined}
            className={`review-thumbs ${isPlaying ? 'playing' : ''} ${isPhoto ? 'review-photo-frame' : ''} ${isPhoto && photoZoom > PHOTO_MIN_ZOOM ? 'is-zoomed' : ''} ${isPanningPhoto ? 'is-panning' : ''}`}
            style={!isPlaying && !isPhoto ? { aspectRatio: `${dynamicAspectRatio}` } : undefined}
            draggable={!isPlaying && !video.offline && (!isPhoto || photoZoom <= PHOTO_MIN_ZOOM)}
            onDragStart={handleReviewDragStart}
            onClick={isPhoto ? handlePhotoClick : undefined}
            onWheel={isPhoto ? handlePhotoWheel : undefined}
            onPointerDown={isPhoto ? handlePhotoPointerDown : undefined}
            onPointerMove={isPhoto ? handlePhotoPointerMove : undefined}
            onPointerUp={isPhoto ? handlePhotoPointerUp : undefined}
            onPointerCancel={isPhoto ? handlePhotoPointerUp : undefined}
          >
            {isPhoto ? (
              <>
                <img
                  ref={photoImgRef}
                  className="review-photo-full"
                  src={activePhotoSrc ?? videoUrl}
                  style={photoZoom > PHOTO_MIN_ZOOM ? {
                    transform: `translate3d(${photoPan.x}px, ${photoPan.y}px, 0) scale(${photoZoom})`,
                  } : undefined}
                  onLoad={() => setPhotoMetricsVersion((v) => v + 1)}
                  onError={(e) => {
                    const thumbFallback = video.thumbnails?.[0]
                      ? `thumb://local/${encodeURIComponent(video.thumbnails[0])}`
                      : null;
                    if (thumbFallback && e.currentTarget.src !== thumbFallback) {
                      e.currentTarget.src = thumbFallback;
                    }
                  }}
                  alt={video.filename}
                  draggable={false}
                />
                {isPhotoFullscreen && (
                  <button
                    type="button"
                    className="review-photo-fullscreen-exit"
                    onClick={(e) => {
                      e.stopPropagation();
                      setPhotoFullscreen(false);
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    title="Exit fullscreen (Esc)"
                    aria-label="Exit fullscreen"
                  >
                    <Minimize2 size={14} />
                    <span>Exit Fullscreen</span>
                    <kbd>Esc</kbd>
                  </button>
                )}
                <div
                  className="review-photo-zoom-controls"
                  role="group"
                  aria-label="Photo zoom controls"
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    className="review-photo-zoom-btn"
                    onClick={() => applyPhotoZoom(photoZoom / 1.5)}
                    disabled={photoZoom <= PHOTO_MIN_ZOOM}
                    title="Zoom out"
                    aria-label="Zoom out"
                  >
                    <ZoomOut size={13} />
                  </button>
                  <button
                    type="button"
                    className="review-photo-zoom-label"
                    onClick={() => (photoZoom > PHOTO_MIN_ZOOM ? resetPhotoZoom() : applyPhotoZoom(getFocusCheckZoom()))}
                    title={photoZoom > PHOTO_MIN_ZOOM ? 'Reset zoom to fit (Esc)' : 'Zoom to 100% focus check'}
                  >
                    {photoZoom <= PHOTO_MIN_ZOOM ? 'Fit' : `${Math.round((photoZoom / photoZoomMetrics.fitScale) * 100)}%`}
                  </button>
                  <button
                    type="button"
                    className="review-photo-zoom-btn"
                    onClick={() => applyPhotoZoom(photoZoom <= PHOTO_MIN_ZOOM ? getFocusCheckZoom() : photoZoom * 1.5)}
                    disabled={photoZoom >= photoZoomMetrics.maxZoom}
                    title="Zoom in"
                    aria-label="Zoom in"
                  >
                    <ZoomIn size={13} />
                  </button>
                </div>
              </>
            ) : isPlaying ? (
              <>
                <ReviewShortcutsBlocked.Provider value={shortcutsBlocked || sendClipsModalOpen || isRenamingFilename}>
                  <VideoPlayer
                    videoUrl={videoUrl}
                    videoRef={videoRef}
                    muted={effectiveGlobalMute}
                    loop={isLooping}
                    autoPlay={!(pendingRenameResumeRef.current?.wasPaused && pendingRenameResumeRef.current.oldVideoId !== video.id)}
                  />
                </ReviewShortcutsBlocked.Provider>
                {sliderClipsSlot && effectiveDurationSecs > 0 && (clips.length > 0 || pendingInSecs !== null) && createPortal(
                  <>
                    {clips.map((clip, index) => {
                      const leftPct = Math.max(0, Math.min(100, (clip.startSecs / effectiveDurationSecs) * 100));
                      const widthPct = Math.max(0.4, Math.min(100 - leftPct, ((clip.endSecs - clip.startSecs) / effectiveDurationSecs) * 100));
                      const isActive = currentTime >= clip.startSecs && currentTime <= clip.endSecs;
                      const color = clipColorForItem(clip, index);
                      return (
                        <span
                          key={clip.id}
                          className={`review-slider-clip-seg${isActive ? ' is-active' : ''}`}
                          style={{
                            left: `${leftPct}%`,
                            width: `${widthPct}%`,
                            '--clip-color': color,
                          } as CSSProperties}
                        />
                      );
                    })}
                    {pendingInSecs !== null && currentTime > pendingInSecs && (
                      <span
                        className="review-slider-clip-draft"
                        style={{
                          left: `${Math.min(100, (pendingInSecs / effectiveDurationSecs) * 100)}%`,
                          width: `${Math.max(0.4, Math.min(100, ((currentTime - pendingInSecs) / effectiveDurationSecs) * 100))}%`,
                        }}
                      />
                    )}
                    {pendingInSecs !== null && (
                      <span
                        className="review-slider-clip-in"
                        style={{ left: `${Math.min(100, (pendingInSecs / effectiveDurationSecs) * 100)}%` }}
                      />
                    )}
                  </>,
                  sliderClipsSlot,
                )}
                {loopSlot && createPortal(
                  <button
                    type="button"
                    className={`media-button review-loop-button loop-${loopMode}`}
                    data-loop-mode={loopMode}
                    aria-label={
                      loopMode === 'all'
                        ? 'Loop playback: All videos'
                        : loopMode === 'current'
                          ? 'Loop playback: This video only'
                          : 'Loop playback: Off'
                    }
                    aria-pressed={isLooping}
                    title={
                      loopMode === 'all'
                        ? 'Loop: All videos (click to turn off)'
                        : loopMode === 'current'
                          ? 'Loop: This video only (click to loop all videos)'
                          : 'Loop: Off (click to loop this video)'
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      cycleLoopMode();
                    }}
                  >
                    {loopMode === 'current' ? (
                      <Repeat1 className="media-button-icon" aria-hidden="true" />
                    ) : (
                      <Repeat className="media-button-icon" aria-hidden="true" />
                    )}
                  </button>,
                  loopSlot,
                )}
                {playbackSpeed !== 1 && (
                  <div className="review-speed-badge">{playbackSpeed}x</div>
                )}
                {audioDecodeError && (
                  <div className="review-decode-error-overlay">
                    <p>Audio codec not supported by the built-in player</p>
                    <div className="review-decode-error-actions">
                      <button onClick={() => { openVideoExternally(video.path); }}>
                        Open in external player
                      </button>
                      <button onClick={() => setAudioDecodeError(false)}>Dismiss</button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <>
                <ThumbnailStrip
                  thumbnails={video.thumbnails}
                  osThumbnail={video.osThumbnail}
                  compact={true}
                  onFrameClick={handleFrameClick}
                  frameTitle={getThumbTitle}
                />
                {features.bookmarks && bookmarks.length > 0 && (
                  <div className="review-bookmark-count">
                    <Bookmark size={11} />
                    {bookmarks.length}
                  </div>
                )}
              </>
            )}
          </div>

          {/* Playback utility controls — only shown while playing */}
          {isPlaying && (
            <div className="review-bookmark-bar">
              {features.bookmarks && (
                <button
                  className="review-bookmark-btn"
                  onClick={addBookmarkNow}
                  title="Bookmark current position (B)"
                >
                  <Bookmark size={13} />
                  <span>{formatDuration(currentTime)}</span>
                </button>
              )}

              <button
                className="review-bookmark-btn"
                onClick={() => setClipBarOpen((open) => !open)}
                title="Open Multi-Clip Editor (or press I / O while playing)"
              >
                <Scissors size={13} />
                <span>{clips.length > 0 ? `Clips (${clips.length})` : 'Clips'}</span>
              </button>

              <button
                className="review-bookmark-btn"
                onClick={() => setIsPlaying(false)}
                title="Back to thumbnails (Esc)"
              >
                <LayoutGrid size={13} />
                <span>Thumbnails</span>
              </button>

              {features.bookmarks && bookmarks.length > 0 && (
                <div className="review-bookmark-chips">
                  {bookmarks.map((t) => (
                    <span key={t} className="review-bookmark-chip">
                      <button className="chip-seek" onClick={() => seekTo(t)} title="Seek here">
                        {formatDuration(t)}
                      </button>
                      <button
                        className="chip-remove"
                        onClick={() => removeBookmark(video.id, t)}
                        title="Remove bookmark"
                      >
                        <X size={12} strokeWidth={3} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {isPlaying && !isPhoto && clipBarOpen && (
            <ReviewClipBar
              clips={clips}
              pendingInSecs={pendingInSecs}
              currentTime={currentTime}
              durationSecs={effectiveDurationSecs}
              bookmarks={features.bookmarks ? bookmarks : []}
              previewMode={clipPreviewMode}
              selectedClipId={selectedClipId}
              sceneDetect={{ running: sceneDetectRunning, percent: sceneDetectPercent }}
              onSetIn={handleSetClipIn}
              onSetOut={handleSetClipOut}
              onClearPendingIn={() => setPendingInSecs(null)}
              onSelectClip={setSelectedClipId}
              onSeekTo={seekTo}
              onUpdateClip={handleUpdateClip}
              onRemoveClip={handleRemoveClip}
              onMoveClip={handleMoveClip}
              onMergeWithNext={handleMergeClipWithNext}
              onInvertRanges={handleInvertClipRanges}
              onImportBookmarks={handleImportBookmarksAsClips}
              onRunSceneDetect={handleRunSceneDetect}
              onCancelSceneDetect={handleCancelSceneDetect}
              onClearAll={() => {
                setClipPreviewMode(null);
                setPendingInSecs(null);
                setSelectedClipId(null);
                updateClipsForCurrent(() => []);
              }}
              onPlayClip={handlePlaySingleClip}
              onTogglePreviewCombined={handleTogglePreviewCombined}
              onSendToQueue={() => {
                videoRef.current?.pause();
                setClipPreviewMode(null);
                setSendClipsModalOpen(true);
              }}
              onClose={() => {
                setClipPreviewMode(null);
                setClipBarOpen(false);
              }}
            />
          )}

          <SendClipsToQueueModal
            open={sendClipsModalOpen}
            video={video}
            clips={clips}
            onClose={() => setSendClipsModalOpen(false)}
          />

          <div className="review-title-row">
            {isRenamingFilename ? (
              <div className="review-filename-edit" onClick={(e) => e.stopPropagation()}>
                <input
                  ref={renameInputRef}
                  type="text"
                  className="review-filename-input"
                  value={renameDraft}
                  disabled={renamingBusy}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.stopPropagation();
                      void commitInlineRename();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      cancelInlineRename();
                    }
                  }}
                  onBlur={() => void commitInlineRename()}
                  aria-label="Rename file"
                />
                {splitFilename(video.filename).ext && (
                  <span className="review-filename-ext">{splitFilename(video.filename).ext}</span>
                )}
              </div>
            ) : (
              <button
                type="button"
                className="review-filename review-filename-editable"
                onClick={startInlineRename}
                disabled={Boolean(video.offline)}
                title={video.offline ? video.filename : 'Click to rename file (F2)'}
              >
                <span>{video.filename}</span>
                {!video.offline && <Pencil size={12} className="review-filename-pencil" aria-hidden="true" />}
              </button>
            )}
            {features.favorites && (
              <button
                className={`review-favorite-btn ${video.favorite ? 'active' : ''}`}
                onClick={() => toggleFavorite(video.id)}
                title={video.favorite ? 'Remove from favorites' : 'Add to favorites'}
                aria-label={video.favorite ? 'Remove from favorites' : 'Add to favorites'}
              >
                <Heart size={15} fill={video.favorite ? 'currentColor' : 'none'} />
              </button>
            )}
          </div>

          <div className="review-meta-row">
            {/* In the meta row, not beside the title, so a long filename can't push it around. */}
            {video.status !== 'pending' && (
              <span className={`review-status-badge badge-${video.status}`}>
                {video.status === 'keep' && <Check size={13} />}
                {video.status === 'delete' && <Trash2 size={13} />}
                {video.status === 'skipped' && <SkipForward size={13} />}
                {video.status === 'keep' ? 'Keep' : video.status === 'delete' ? 'Delete' : 'Skipped'}
              </span>
            )}
            <span className="review-meta-item"><HardDrive size={13} />{formatSize(video.sizeBytes)}</span>
            {!isPhoto && (
              <span className="review-meta-item"><Clock size={13} />{formatDuration(video.durationSecs)}</span>
            )}
            {isPhoto && video.width && video.height && (
              <span className="review-meta-item">{video.width} × {video.height}</span>
            )}
            <span className="review-meta-item"><Calendar size={13} />{formatDate(video.metadataDate || video.date)}</span>
            {features.codecBadges && formatResolutionLabel(video.width, video.height, isPhoto) && (
              <span className="review-meta-item review-meta-badge">{formatResolutionLabel(video.width, video.height, isPhoto)}</span>
            )}
            {features.codecBadges && formatCodecLabel(video.videoCodec, video.path) && (
              <span className="review-meta-item review-meta-badge">{formatCodecLabel(video.videoCodec, video.path)}</span>
            )}
            {!isPhoto && features.codecBadges && formatFps(video.fps) && (
              <span className="review-meta-item review-meta-badge">{formatFps(video.fps)}</span>
            )}
          </div>

          {features.ratings && (
            <div className={`review-stars ${(video.rating ?? 0) > 0 ? 'has-rating' : ''}`}>
              {([1, 2, 3, 4, 5] as const).map((rating) => (
                <button
                  key={rating}
                  className={`review-star-btn ${(video.rating ?? 0) >= rating ? 'active' : ''}`}
                  onClick={() => setVideoRating(video.id, video.rating === rating ? 0 : rating)}
                  title={`Rate ${rating} star${rating > 1 ? 's' : ''}`}
                  aria-label={`Rate ${rating} star${rating > 1 ? 's' : ''}`}
                >
                  <Star size={15} fill={(video.rating ?? 0) >= rating ? 'currentColor' : 'none'} />
                </button>
              ))}
            </div>
          )}
        </div>

        <button
          className="review-nav review-nav-right"
          onClick={advance}
          disabled={reviewIndex >= total}
        >
          <ChevronRight size={28} />
        </button>
      </div>

      {configuredFolderHotkeys.length > 0 && (
        <div className="review-folder-hotkeys" aria-label="Move to folder shortcuts">
          {configuredFolderHotkeys.map(({ slot, folderPath, label }) => (
            <button
              key={slot}
              type="button"
              className="review-folder-hotkey-btn"
              onClick={() => {
                if (isPlaying) setIsPlaying(false);
                void moveVideosToHotkeyFolder(slot, [video.id]);
              }}
              title={`Move to ${folderPath} (${slot})`}
            >
              <FolderInput size={13} />
              <span>{label}</span>
              <kbd>{slot}</kbd>
            </button>
          ))}
        </div>
      )}

      <div className="review-actions">
        <button
          className="review-action-btn review-btn-reveal"
          onClick={() => { void revealInExplorer(video.path); }}
          disabled={Boolean(video.offline)}
          title={`${revealLabel} (${revealShortcut})`}
          aria-label={revealLabel}
        >
          <FolderOpen size={18} />
          <span>Reveal</span>
          <kbd>{revealShortcut}</kbd>
        </button>

        <button className="review-action-btn review-btn-reset" onClick={resetStatus} title={`Reset status (${formatKeybind(keyReset)})`}>
          <RotateCcw size={18} />
          <span>Reset status</span>
          <kbd>{formatKeybind(keyReset)}</kbd>
        </button>

        <button
          className="review-action-btn review-undo"
          onClick={handleUndo}
          disabled={undoStack.length === 0}
          title={`Undo (${formatKeybind(keyUndo)})`}
        >
          <Undo2 size={18} />
          <span>Undo</span>
          <kbd>{formatKeybind(keyUndo)}</kbd>
        </button>

        <button className="review-action-btn review-btn-delete" onClick={markDelete} title={`Delete (${formatKeybind(keyDelete)})`}>
          <Trash2 size={20} />
          <span>Delete</span>
          <kbd>{formatKeybind(keyDelete)}</kbd>
        </button>

        <button
          className="review-action-btn review-btn-play"
          onClick={handlePlay}
          title={`${isPhoto
            ? (photoSpacebarAction === 'external' ? 'Open in external viewer' : 'Fullscreen photo')
            : !canPlayInReview ? 'Open in external player' : showPause ? 'Pause' : 'Play'} (${formatKeybind(keyPlay)})`}
        >
          {isPhoto && photoSpacebarAction !== 'external'
            ? <Maximize2 size={20} />
            : showPause ? <Pause size={20} /> : <Play size={20} />}
          <span>{isPhoto
            ? (photoSpacebarAction === 'external' ? 'Open External' : 'Fullscreen')
            : !canPlayInReview ? 'Open External' : showPause ? 'Pause' : 'Play'}</span>
          <kbd>{formatKeybind(keyPlay)}</kbd>
        </button>

        <button className="review-action-btn review-btn-skip" onClick={skip} title={`Skip (${formatKeybind(keySkip)})`}>
          <SkipForward size={20} />
          <span>Skip</span>
          <kbd>{formatKeybind(keySkip)}</kbd>
        </button>

        <button className="review-action-btn review-btn-keep" onClick={markKeep} title={`Keep (${formatKeybind(keyKeep)})`}>
          <Check size={20} />
          <span>Keep</span>
          <kbd>{formatKeybind(keyKeep)}</kbd>
        </button>
      </div>
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenuItems}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  );
}

export const __test__ = {
  buildReviewScope,
  getReviewMediaWidth,
  wheelDeltaToSeekSeconds,
  clampSeekTime,
};
