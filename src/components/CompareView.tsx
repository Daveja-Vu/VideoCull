import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Pause,
  Play,
  RotateCcw,
  SkipForward,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import useStore, { runWithUndoAction } from '../store';
import { findPartialClipSync } from '../compareSync';
import { isTopKeyScope, useKeyScope } from '../keyScope';
import { formatKeybind, matchesKeybind } from '../keybinds';
import { DEFAULT_KEYBINDS } from '../keybind-defaults';
import { openVideoExternally } from '../appCommands';
import AppMenu, { type AppMenuItem } from './AppMenu';
import ModalDialog from './ModalDialog';
import ThumbnailStrip from './ThumbnailStrip';
import {
  formatBitrate,
  formatCodecLabel,
  formatDate,
  formatDuration,
  formatFileType,
  formatFps,
  formatResolutionLabel,
  formatSize,
  isPhotoPath,
  isWebRenderablePhoto,
  isWebSupported,
  resolutionTier,
} from '../utils';
import type { Video, VideoStatus } from '../types';
import './CompareView.css';

type AudioSolo = 'none' | 'a' | 'b';
export type CompareWinner = 'a' | 'b' | 'tie';
export type CompareQualityWinners = Record<'resolution' | 'bitrate' | 'fps', CompareWinner>;

const PLAYBACK_RATES = [0.25, 0.5, 1, 1.5, 2] as const;
const DRIFT_THRESHOLD_SECS = 0.15;

export function resolveCompareWinners(a: Video, b: Video): CompareQualityWinners {
  const cmp = (va: number, vb: number): CompareWinner => (va === vb ? 'tie' : va > vb ? 'a' : 'b');

  const tierA = resolutionTier(a.width, a.height);
  const tierB = resolutionTier(b.width, b.height);
  const pixelsA = (a.width ?? 0) * (a.height ?? 0);
  const pixelsB = (b.width ?? 0) * (b.height ?? 0);
  const eitherPhoto = isPhotoPath(a.path) || isPhotoPath(b.path);
  const resolution: CompareWinner = eitherPhoto
    ? cmp(pixelsA, pixelsB)
    : (tierA !== tierB ? cmp(tierA, tierB) : cmp(pixelsA, pixelsB));

  const brA = a.videoBitrate ?? a.totalBitrate ?? 0;
  const brB = b.videoBitrate ?? b.totalBitrate ?? 0;

  return {
    resolution,
    bitrate: cmp(brA, brB),
    fps: cmp(a.fps ?? 0, b.fps ?? 0),
  };
}

export function computeSyncedTimeB(
  timeA: number,
  offsetBSecs: number,
  durationB: number | null,
): { targetTime: number; inRange: boolean } {
  const raw = timeA + offsetBSecs;
  const hasDuration = durationB !== null && Number.isFinite(durationB) && durationB > 0;
  const inRange = raw >= 0 && (!hasDuration || raw <= durationB);
  const targetTime = hasDuration
    ? Math.max(0, Math.min(durationB, raw))
    : Math.max(0, raw);
  return { targetTime, inRange };
}

export function shouldCorrectDrift(
  actualB: number,
  expectedB: number,
  thresholdSecs = DRIFT_THRESHOLD_SECS,
): boolean {
  return Math.abs(actualB - expectedB) > thresholdSecs;
}

function videoUrlFor(video: Video): string {
  return `video://local/${encodeURIComponent(video.path)}`;
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function formatOffsetLabel(offsetSecs: number): string {
  const rounded = roundTenth(offsetSecs);
  if (rounded === 0) return '+0.0s';
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)}s`;
}

export default function CompareView() {
  const compareSession = useStore((s) => s.compareSession);
  const openCompare = useStore((s) => s.openCompare);
  const closeCompare = useStore((s) => s.closeCompare);
  const videos = useStore((s) => s.videos);
  const videosById = useStore((s) => s.videosById);
  const setVideoStatus = useStore((s) => s.setVideoStatus);
  const applyStatusEdits = useStore((s) => s.applyStatusEdits);
  const setProcessingQueue = useStore((s) => s.setProcessingQueue);
  const replaceVideoWithEncoded = useStore((s) => s.replaceVideoWithEncoded);
  const addKeptEncodedToLibrary = useStore((s) => s.addKeptEncodedToLibrary);
  const pushToast = useStore((s) => s.pushToast);
  const globalMute = useStore((s) => s.settings.globalMute);
  const compatEnabled = useStore((s) => s.settings.features.compatibilityCheck);
  const partialClips = useStore((s) => s.partialClips);
  const duplicateGroups = useStore((s) => s.duplicateGroups);
  const keyComparePrevGroup = useStore((s) => s.settings.keyComparePrevGroup ?? DEFAULT_KEYBINDS.keyComparePrevGroup);
  const keyCompareNextGroup = useStore((s) => s.settings.keyCompareNextGroup ?? DEFAULT_KEYBINDS.keyCompareNextGroup);
  const keyCompareKeepA = useStore((s) => s.settings.keyCompareKeepA ?? DEFAULT_KEYBINDS.keyCompareKeepA);
  const keyCompareKeepBoth = useStore((s) => s.settings.keyCompareKeepBoth ?? DEFAULT_KEYBINDS.keyCompareKeepBoth);
  const keyCompareKeepB = useStore((s) => s.settings.keyCompareKeepB ?? DEFAULT_KEYBINDS.keyCompareKeepB);
  const keyKeep = useStore((s) => s.settings.keyKeep ?? DEFAULT_KEYBINDS.keyKeep);
  const keyDelete = useStore((s) => s.settings.keyDelete ?? DEFAULT_KEYBINDS.keyDelete);
  const keyReset = useStore((s) => s.settings.keyReset ?? DEFAULT_KEYBINDS.keyReset);
  const hoveredSideRef = useRef<'a' | 'b' | null>(null);

  useKeyScope('compare-view', Boolean(compareSession));

  const paneAId = compareSession?.aId ?? null;
  const paneBId = compareSession?.bId ?? null;
  const [isPlaying, setIsPlaying] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [sharedTime, setSharedTime] = useState(compareSession?.initialTimeSecs ?? 0);
  const [offsetBSecs, setOffsetBSecs] = useState(compareSession?.initialOffsetBSecs ?? 0);
  const [offsetOpen, setOffsetOpen] = useState(false);
  const [rateMenu, setRateMenu] = useState<{ x: number; y: number } | null>(null);
  const [playbackRate, setPlaybackRate] = useState<(typeof PLAYBACK_RATES)[number]>(1);
  const [audioSolo, setAudioSolo] = useState<AudioSolo>('a');
  const [volume, setVolume] = useState(0.8);
  const [loadedDurationA, setLoadedDurationA] = useState<number | null>(null);
  const [loadedDurationB, setLoadedDurationB] = useState<number | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const offsetWrapRef = useRef<HTMLDivElement>(null);
  const rateBtnRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const videoARef = useRef<HTMLVideoElement>(null);
  const videoBRef = useRef<HTMLVideoElement>(null);
  const bufferingRef = useRef<{ a: boolean; b: boolean }>({ a: false, b: false });
  const pendingSeekRef = useRef<{ a: boolean; b: boolean }>({ a: false, b: false });
  const readySidesRef = useRef<{ a: boolean; b: boolean }>({ a: false, b: false });
  const swappingRef = useRef(false);
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const isPausedRef = useRef(isPaused);
  isPausedRef.current = isPaused;
  const sharedTimeRef = useRef(sharedTime);
  sharedTimeRef.current = sharedTime;
  const offsetBSecsRef = useRef(offsetBSecs);
  offsetBSecsRef.current = offsetBSecs;
  const offsetOpenRef = useRef(offsetOpen);
  offsetOpenRef.current = offsetOpen;
  const rateMenuRef = useRef(rateMenu);
  rateMenuRef.current = rateMenu;

  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    rootRef.current?.focus({ preventScroll: true });
    return () => {
      if (previousFocusRef.current?.isConnected) {
        previousFocusRef.current.focus({ preventScroll: true });
      }
    };
  }, []);

  useEffect(() => {
    if (!offsetOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && offsetWrapRef.current?.contains(event.target)) return;
      setOffsetOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [offsetOpen]);

  useEffect(() => {
    setIsPlaying(false);
    setIsPaused(false);
    setLoadedDurationA(null);
    setLoadedDurationB(null);
    setOffsetOpen(false);
    setRateMenu(null);
    setSharedTime(compareSession?.initialTimeSecs ?? 0);
    setOffsetBSecs(compareSession?.initialOffsetBSecs ?? 0);
    setPlaybackRate(1);
    if (swappingRef.current) {
      swappingRef.current = false;
    } else {
      setAudioSolo('a');
    }
    bufferingRef.current = { a: false, b: false };
    pendingSeekRef.current = { a: false, b: false };
    readySidesRef.current = { a: false, b: false };
  }, [
    compareSession?.aId,
    compareSession?.bId,
    compareSession?.initialOffsetBSecs,
    compareSession?.initialTimeSecs,
  ]);

  const lookupVideo = useCallback((id: string | null): Video | null => {
    if (!id) return null;
    if (compareSession?.externalVideos?.[id]) return compareSession.externalVideos[id];
    if (videosById[id]) return videosById[id];
    return videos.find((v) => v.id === id) ?? null;
  }, [compareSession?.externalVideos, videos, videosById]);

  const isProcessingCompare = Boolean(compareSession?.processingJobId);
  const isSampleCompare = Boolean(compareSession?.isSampleCompare);
  const isSeparateClipCompare = Boolean(compareSession?.isSeparateClipCompare);
  const isClipWindowCompare = Boolean(compareSession?.isClipWindowCompare || compareSession?.isSampleCompare);
  const [renameToOriginalStem, setRenameToOriginalStem] = useState(true);
  const [applyingProcessingDecision, setApplyingProcessingDecision] = useState(false);
  const [permDeletePrompt, setPermDeletePrompt] = useState<{
    title: string;
    detail: string;
    resolve: (confirmed: boolean) => void;
  } | null>(null);

  const confirmPermanentDelete = useCallback((title: string, detail: string): Promise<boolean> => (
    new Promise((resolve) => {
      setPermDeletePrompt({ title, detail, resolve });
    })
  ), []);

  const answerPermanentDelete = useCallback((confirmed: boolean) => {
    setPermDeletePrompt((current) => {
      current?.resolve(confirmed);
      return null;
    });
  }, []);

  const videoA = lookupVideo(paneAId);
  const videoB = lookupVideo(paneBId);

  const candidates = useMemo(() => {
    const ids = compareSession?.candidateIds;
    if (!ids || ids.length < 3) return [];
    return ids
      .map((id) => lookupVideo(id))
      .filter((video): video is Video => Boolean(video));
  }, [compareSession?.candidateIds, lookupVideo]);

  const canPlayA = videoA ? isWebSupported(videoA.path) && (!compatEnabled || videoA.compatible !== false) : false;
  const canPlayB = videoB ? isWebSupported(videoB.path) && (!compatEnabled || videoB.compatible !== false) : false;
  const anyPlayable = canPlayA || canPlayB;
  const bothPlayable = canPlayA && canPlayB;

  const durationA = loadedDurationA ?? videoA?.durationSecs ?? null;
  const durationB = loadedDurationB ?? videoB?.durationSecs ?? null;

  const maxDuration = useMemo(() => (
    Math.max(durationA ?? 0, durationB ?? 0)
  ), [durationA, durationB]);

  const sampleStartA = isClipWindowCompare ? (compareSession?.initialTimeSecs ?? 0) : 0;
  const sampleWindowDuration = isClipWindowCompare ? (durationB ?? 10) : maxDuration;
  const scrubMin = isClipWindowCompare ? sampleStartA : 0;
  const scrubMax = isClipWindowCompare ? sampleStartA + sampleWindowDuration : (maxDuration || 1);

  const winners = useMemo(() => (
    videoA && videoB ? resolveCompareWinners(videoA, videoB) : null
  ), [videoA, videoB]);

  const syncMatch = useMemo(() => (
    paneAId && paneBId
      ? findPartialClipSync(paneAId, paneBId, partialClips, compareSession?.syncOffsetsById)
      : null
  ), [compareSession?.syncOffsetsById, paneAId, paneBId, partialClips]);

  useEffect(() => {
    const applyMediaProps = (el: HTMLVideoElement | null, side: 'a' | 'b') => {
      if (!el) return;
      el.muted = globalMute || audioSolo !== side;
      el.volume = volume;
      el.playbackRate = playbackRate;
    };
    applyMediaProps(videoARef.current, 'a');
    applyMediaProps(videoBRef.current, 'b');
  }, [audioSolo, globalMute, isPlaying, playbackRate, volume]);

  const applyTimeToSide = useCallback((
    side: 'a' | 'b',
    el: HTMLVideoElement | null,
    target: number,
    fallbackDuration: number | null,
  ) => {
    if (!el) return;
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : (fallbackDuration ?? target);
    const clamped = Math.max(0, Math.min(dur || target, target));
    const moved = Math.abs(el.currentTime - clamped) > 0.02;
    el.currentTime = clamped;
    if (moved && el.seeking) {
      pendingSeekRef.current[side] = true;
      readySidesRef.current[side] = false;
    } else {
      pendingSeekRef.current[side] = false;
      readySidesRef.current[side] = true;
    }
  }, []);

  const tryStartBothIfReady = useCallback(() => {
    if (!isPlayingRef.current || isPausedRef.current) return;
    if (bufferingRef.current.a || bufferingRef.current.b) return;
    if (
      (canPlayA && (!readySidesRef.current.a || pendingSeekRef.current.a))
      || (canPlayB && (!readySidesRef.current.b || pendingSeekRef.current.b))
    ) {
      return;
    }
    const elA = videoARef.current;
    if (canPlayA && elA && elA.paused && (durationA === null || sharedTimeRef.current < durationA - 0.05)) {
      void elA.play().catch(() => {});
    }
    const elB = videoBRef.current;
    if (canPlayB && elB) {
      const synced = computeSyncedTimeB(sharedTimeRef.current, offsetBSecsRef.current, elB.duration || durationB);
      if ((synced.inRange || !canPlayA) && elB.paused) {
        void elB.play().catch(() => {});
      }
    }
  }, [canPlayA, canPlayB, durationA, durationB]);

  const seekBoth = useCallback((
    nextTimeA: number,
    options?: { offset?: number; forcePaused?: boolean; ensureMounted?: boolean },
  ) => {
    const offset = options?.offset ?? offsetBSecsRef.current;
    const pausedAfterSeek = options?.forcePaused ?? isPausedRef.current;
    const ensureMounted = options?.ensureMounted ?? true;
    const minBound = isClipWindowCompare ? sampleStartA : 0;
    const maxBound = isClipWindowCompare ? sampleStartA + sampleWindowDuration : (maxDuration > 0 ? maxDuration : nextTimeA);
    const clampedA = Math.max(minBound, Math.min(maxBound, nextTimeA));
    sharedTimeRef.current = clampedA;
    setSharedTime(clampedA);

    if (!isPlayingRef.current) {
      if (ensureMounted && anyPlayable) {
        pendingSeekRef.current = { a: false, b: false };
        readySidesRef.current = { a: false, b: false };
        isPlayingRef.current = true;
        isPausedRef.current = true;
        setIsPlaying(true);
        setIsPaused(true);
      }
      return;
    }

    if (canPlayA) {
      const elA = videoARef.current;
      applyTimeToSide('a', elA, clampedA, durationA);
      if (elA && durationA !== null && clampedA >= durationA - 0.05) elA.pause();
    }
    if (canPlayB) {
      const elB = videoBRef.current;
      const synced = computeSyncedTimeB(clampedA, offset, elB?.duration || durationB);
      applyTimeToSide('b', elB, synced.targetTime, durationB);
      if (elB && !synced.inRange) {
        elB.pause();
      }
    }
    if (!pausedAfterSeek) {
      tryStartBothIfReady();
    }
  }, [anyPlayable, applyTimeToSide, canPlayA, canPlayB, durationA, durationB, isClipWindowCompare, maxDuration, sampleStartA, sampleWindowDuration, tryStartBothIfReady]);

  const toggleSyncPlay = useCallback(() => {
    if (!anyPlayable) return;
    if (!isPlayingRef.current) {
      if (!bothPlayable && videoA && videoB) {
        const unplayable = !canPlayA ? videoA : videoB;
        const playableLabel = !canPlayA
          ? (compareSession?.paneLabels?.b ?? 'B')
          : (compareSession?.paneLabels?.a ?? 'A');
        pushToast({
          title: `Playing ${playableLabel} only`,
          detail: `${unplayable.filename} uses an unsupported codec for built-in playback — use "Open externally" to view it.`,
          kind: 'info',
        });
      }
      pendingSeekRef.current = { a: false, b: false };
      readySidesRef.current = { a: false, b: false };
      isPlayingRef.current = true;
      isPausedRef.current = false;
      setIsPlaying(true);
      setIsPaused(false);
      return;
    }
    const elA = canPlayA ? videoARef.current : null;
    const elB = canPlayB ? videoBRef.current : null;
    if (isPausedRef.current) {
      isPausedRef.current = false;
      setIsPaused(false);
      if (isClipWindowCompare) {
        const startA = compareSession?.initialTimeSecs ?? 0;
        const winDur = (elB?.duration && Number.isFinite(elB.duration) ? elB.duration : durationB) ?? 10;
        if (sharedTimeRef.current >= startA + winDur - 0.15) {
          seekBoth(startA, { forcePaused: false, ensureMounted: false });
          return;
        }
      }
      tryStartBothIfReady();
    } else {
      isPausedRef.current = true;
      setIsPaused(true);
      elA?.pause();
      elB?.pause();
    }
  }, [anyPlayable, bothPlayable, canPlayA, canPlayB, compareSession?.initialTimeSecs, compareSession?.paneLabels?.a, compareSession?.paneLabels?.b, durationB, isClipWindowCompare, pushToast, seekBoth, tryStartBothIfReady, videoA, videoB]);

  const stepFrames = useCallback((direction: -1 | 1) => {
    if (!anyPlayable) return;
    const activeFps = (canPlayA ? videoA?.fps : videoB?.fps) || 30;
    const step = (1 / activeFps) * direction;
    isPausedRef.current = true;
    setIsPaused(true);
    videoARef.current?.pause();
    videoBRef.current?.pause();
    seekBoth(sharedTimeRef.current + step, { forcePaused: true, ensureMounted: true });
  }, [anyPlayable, canPlayA, seekBoth, videoA?.fps, videoB?.fps]);

  const adjustOffset = useCallback((nextOffset: number) => {
    const rounded = roundTenth(nextOffset);
    offsetBSecsRef.current = rounded;
    setOffsetBSecs(rounded);
    if (canPlayB && videoBRef.current) {
      const elB = videoBRef.current;
      const synced = computeSyncedTimeB(sharedTimeRef.current, rounded, elB.duration || durationB);
      applyTimeToSide('b', elB, synced.targetTime, durationB);
      if (isPlayingRef.current) {
        if (!synced.inRange) {
          elB.pause();
        } else {
          tryStartBothIfReady();
        }
      }
    }
  }, [applyTimeToSide, canPlayB, durationB, tryStartBothIfReady]);

  const handleSwapSides = useCallback(() => {
    if (!compareSession || !paneAId || !paneBId) return;
    swappingRef.current = true;
    setAudioSolo((prev) => (prev === 'a' ? 'b' : prev === 'b' ? 'a' : 'none'));
    openCompare(paneBId, paneAId, {
      candidateIds: compareSession.candidateIds,
      syncOffsetsById: compareSession.syncOffsetsById,
      suggestedKeeperId: compareSession.suggestedKeeperId,
      title: compareSession.title,
      initialOffsetBSecs: roundTenth(-offsetBSecsRef.current),
      initialTimeSecs: Math.max(0, sharedTimeRef.current + offsetBSecsRef.current),
    });
  }, [compareSession, openCompare, paneAId, paneBId]);

  const handleCandidateChange = useCallback((side: 'a' | 'b', nextId: string) => {
    if (!compareSession || !paneAId || !paneBId) return;
    if ((side === 'a' && nextId === paneBId) || (side === 'b' && nextId === paneAId)) {
      handleSwapSides();
      return;
    }
    openCompare(side === 'a' ? nextId : paneAId, side === 'b' ? nextId : paneBId, {
      candidateIds: compareSession.candidateIds,
      syncOffsetsById: compareSession.syncOffsetsById,
      suggestedKeeperId: compareSession.suggestedKeeperId,
      title: compareSession.title,
    });
  }, [compareSession, handleSwapSides, openCompare, paneAId, paneBId]);

  const handleWaiting = useCallback((side: 'a' | 'b') => {
    if (!bothPlayable || isPausedRef.current) return;
    bufferingRef.current[side] = true;
    const partner = side === 'a' ? videoBRef.current : videoARef.current;
    partner?.pause();
  }, [bothPlayable]);

  const handleCanPlay = useCallback((side: 'a' | 'b') => {
    bufferingRef.current[side] = false;
    tryStartBothIfReady();
  }, [tryStartBothIfReady]);

  const handleSeeked = useCallback((side: 'a' | 'b') => {
    pendingSeekRef.current[side] = false;
    readySidesRef.current[side] = true;
    tryStartBothIfReady();
  }, [tryStartBothIfReady]);

  const handleLoadedMetadata = useCallback((side: 'a' | 'b', el: HTMLVideoElement) => {
    el.muted = globalMute || audioSolo !== side;
    el.volume = volume;
    el.playbackRate = playbackRate;
    const metaDuration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null;
    if (side === 'a') {
      if (metaDuration !== null) setLoadedDurationA(metaDuration);
      applyTimeToSide('a', el, sharedTimeRef.current, metaDuration ?? durationA);
    } else {
      if (metaDuration !== null) setLoadedDurationB(metaDuration);
      const synced = computeSyncedTimeB(sharedTimeRef.current, offsetBSecsRef.current, metaDuration ?? durationB);
      applyTimeToSide('b', el, synced.targetTime, metaDuration ?? durationB);
      if (!synced.inRange) el.pause();
    }
    tryStartBothIfReady();
  }, [applyTimeToSide, audioSolo, durationA, durationB, globalMute, playbackRate, tryStartBothIfReady, volume]);

  const handleClockTimeUpdate = useCallback((side: 'a' | 'b', el: HTMLVideoElement) => {
    if (pendingSeekRef.current[side] || el.seeking) return;
    if (side === 'a') {
      if (!canPlayA) return;
      const tA = el.currentTime;
      sharedTimeRef.current = tA;
      setSharedTime(tA);
      if (canPlayB && videoBRef.current) {
        const elB = videoBRef.current;
        if (pendingSeekRef.current.b || elB.seeking) return;
        const synced = computeSyncedTimeB(tA, offsetBSecsRef.current, elB.duration || durationB);
        if (!synced.inRange) {
          if (!elB.paused) elB.pause();
          if (isClipWindowCompare && isPlayingRef.current && !isPausedRef.current) {
            el.pause();
            isPausedRef.current = true;
            setIsPaused(true);
            return;
          }
          if (shouldCorrectDrift(elB.currentTime, synced.targetTime, DRIFT_THRESHOLD_SECS)) {
            applyTimeToSide('b', elB, synced.targetTime, durationB);
          }
          return;
        }
        if (isPlayingRef.current && !isPausedRef.current && elB.paused && !bufferingRef.current.a && !bufferingRef.current.b) {
          applyTimeToSide('b', elB, synced.targetTime, durationB);
          if (!pendingSeekRef.current.b) void elB.play().catch(() => {});
        } else if (shouldCorrectDrift(elB.currentTime, synced.targetTime, DRIFT_THRESHOLD_SECS)) {
          applyTimeToSide('b', elB, synced.targetTime, durationB);
        }
      }
    } else {
      const aFinished = !canPlayA || Boolean(videoARef.current?.ended);
      if (!aFinished) return;
      const nextShared = Math.max(0, el.currentTime - offsetBSecsRef.current);
      sharedTimeRef.current = nextShared;
      setSharedTime(nextShared);
    }
  }, [applyTimeToSide, canPlayA, canPlayB, durationB, isClipWindowCompare]);

  const handleMasterEnded = useCallback((side: 'a' | 'b', el: HTMLVideoElement) => {
    if (isPausedRef.current) return;
    if (isClipWindowCompare && side === 'b') {
      videoARef.current?.pause();
      videoBRef.current?.pause();
      isPausedRef.current = true;
      setIsPaused(true);
      return;
    }
    if (side === 'a') {
      const elB = videoBRef.current;
      const durB = elB?.duration || durationB;
      const endSync = computeSyncedTimeB(el.duration || durationA || 0, offsetBSecsRef.current, durB);
      const bHasMore = Boolean(canPlayB && elB && !elB.ended && durB && endSync.targetTime < durB - 0.1);
      if (bHasMore) return;
    } else {
      const elA = videoARef.current;
      const aHasMore = Boolean(canPlayA && elA && !elA.ended && durationA && sharedTimeRef.current < durationA - 0.1);
      if (aHasMore) return;
    }
    seekBoth(0, { forcePaused: false, ensureMounted: false });
    if (canPlayA) void videoARef.current?.play().catch(() => {});
    if (canPlayB && videoBRef.current) {
      const synced = computeSyncedTimeB(0, offsetBSecsRef.current, videoBRef.current.duration || durationB);
      if (synced.inRange || !canPlayA) void videoBRef.current.play().catch(() => {});
    }
  }, [canPlayA, canPlayB, durationA, durationB, isClipWindowCompare, seekBoth]);

  const validDuplicateGroups = useMemo(
    () => duplicateGroups.filter((group) => group.videoIds.filter((id) => Boolean(videosById[id])).length >= 2),
    [duplicateGroups, videosById],
  );

  const currentDuplicateGroupIndex = useMemo(() => {
    if (!compareSession || validDuplicateGroups.length === 0) return -1;
    if (compareSession.duplicateGroupId) {
      const byId = validDuplicateGroups.findIndex((g) => g.id === compareSession.duplicateGroupId);
      if (byId >= 0) return byId;
    }
    return validDuplicateGroups.findIndex(
      (g) => g.videoIds.includes(compareSession.aId) && g.videoIds.includes(compareSession.bId),
    );
  }, [compareSession, validDuplicateGroups]);

  const openDuplicateGroupAt = useCallback((index: number): boolean => {
    const group = validDuplicateGroups[index];
    if (!group) return false;
    const candidateIds = group.videoIds.filter((id) => Boolean(videosById[id]));
    if (candidateIds.length < 2) return false;
    const keeperId = group.suggestedKeeperId && candidateIds.includes(group.suggestedKeeperId)
      ? group.suggestedKeeperId
      : candidateIds[0]!;
    const secondId = candidateIds.find((id) => id !== keeperId) ?? candidateIds[1]!;
    openCompare(keeperId, secondId, {
      candidateIds,
      suggestedKeeperId: group.suggestedKeeperId,
      duplicateGroupId: group.id,
      title: 'Compare duplicate group',
    });
    return true;
  }, [openCompare, validDuplicateGroups, videosById]);

  const canGoPrevGroup = currentDuplicateGroupIndex > 0;
  const canGoNextGroup = currentDuplicateGroupIndex >= 0 && currentDuplicateGroupIndex < validDuplicateGroups.length - 1;

  const isPhotoCompare = Boolean(videoA && videoB && isPhotoPath(videoA.path) && isPhotoPath(videoB.path));

  const toggleStatus = useCallback((video: Video, status: VideoStatus) => {
    setVideoStatus(video.id, video.status === status ? 'pending' : status);
  }, [setVideoStatus]);

  const handlePairDecision = useCallback((keepVideo: Video, deleteVideo: Video) => {
    const undo = runWithUndoAction(() => {
      applyStatusEdits(`Keep ${keepVideo.filename}`, [
        { videoId: keepVideo.id, status: 'keep' },
        { videoId: deleteVideo.id, status: 'delete' },
      ]);
    });
    pushToast({
      title: 'Comparison decision applied',
      detail: `Kept ${keepVideo.filename}, marked ${deleteVideo.filename} for deletion.`,
      kind: 'success',
      ...undo,
    });
    if (canGoNextGroup) {
      openDuplicateGroupAt(currentDuplicateGroupIndex + 1);
    } else {
      closeCompare();
    }
  }, [applyStatusEdits, canGoNextGroup, closeCompare, currentDuplicateGroupIndex, openDuplicateGroupAt, pushToast]);

  const handleKeepBoth = useCallback(() => {
    if (!videoA || !videoB) return;
    const undo = runWithUndoAction(() => {
      applyStatusEdits('Keep both', [
        { videoId: videoA.id, status: 'keep' },
        { videoId: videoB.id, status: 'keep' },
      ]);
    });
    pushToast({
      title: isPhotoCompare ? 'Kept both photos' : 'Kept both videos',
      detail: `${videoA.filename} and ${videoB.filename}`,
      kind: 'success',
      ...undo,
    });
    if (canGoNextGroup) {
      openDuplicateGroupAt(currentDuplicateGroupIndex + 1);
    } else {
      closeCompare();
    }
  }, [applyStatusEdits, canGoNextGroup, closeCompare, currentDuplicateGroupIndex, isPhotoCompare, openDuplicateGroupAt, pushToast, videoA, videoB]);

  const handleProcessingDecision = useCallback(async (decision: 'keep_original' | 'keep_both' | 'keep_encoded') => {
    const jobId = compareSession?.processingJobId;
    if (!jobId || !videoA || !videoB || !window.electronAPI?.processingApplyDecision || applyingProcessingDecision) return;
    setApplyingProcessingDecision(true);
    try {
      const renameOpt = decision === 'keep_encoded' ? renameToOriginalStem : false;
      let res = await window.electronAPI.processingApplyDecision(jobId, decision, {
        renameToOriginalStem: renameOpt,
      });
      if (!res.ok && res.trashUnavailable) {
        const targetLabel = decision === 'keep_original' ? videoB.filename : videoA.filename;
        const confirmed = await confirmPermanentDelete(
          'Permanently delete file?',
          `"${targetLabel}" is on a volume without Trash (such as an SMB/NAS share). Permanently delete it instead? This cannot be undone.`,
        );
        if (!confirmed) return;
        res = await window.electronAPI.processingApplyDecision(jobId, decision, {
          renameToOriginalStem: renameOpt,
          permanentDeleteIfNoTrash: true,
        });
      }
      if (res.queue) setProcessingQueue(res.queue);
      if (!res.ok) {
        pushToast({
          title: 'Could not apply decision',
          detail: res.error || 'Operation failed',
          kind: 'error',
        });
        return;
      }
      if (decision === 'keep_encoded') {
        if (res.encodedVideo) {
          replaceVideoWithEncoded(videoA.path, res.encodedVideo);
        }
        pushToast({
          title: res.permanentlyDeleted ? 'Kept encoded video · Deleted original' : 'Kept encoded video · Trashed original',
          detail: res.renamed
            ? `Renamed to ${res.encodedVideo?.filename || videoA.filename}; rating & favorites preserved (Keep cleared).`
            : (res.permanentlyDeleted
              ? 'Original permanently deleted; rating & favorites preserved (Keep cleared).'
              : 'Original moved to Trash; rating & favorites preserved (Keep cleared).'),
          kind: 'success',
        });
      } else if (decision === 'keep_original') {
        pushToast({
          title: res.permanentlyDeleted ? 'Kept original · Deleted encoded output' : 'Kept original · Trashed encoded output',
          detail: videoB.filename,
          kind: 'info',
        });
      } else {
        if (res.encodedVideo) {
          addKeptEncodedToLibrary(res.encodedVideo);
        }
        pushToast({
          title: isSeparateClipCompare ? 'Clip kept (original untouched)' : 'Kept both files',
          detail: `${videoA.filename} and ${videoB.filename}`,
          kind: 'success',
        });
      }
      closeCompare();
    } catch (err) {
      pushToast({
        title: 'Could not apply decision',
        detail: err instanceof Error ? err.message : String(err),
        kind: 'error',
      });
    } finally {
      setApplyingProcessingDecision(false);
    }
  }, [
    applyingProcessingDecision,
    closeCompare,
    compareSession?.processingJobId,
    pushToast,
    renameToOriginalStem,
    replaceVideoWithEncoded,
    setProcessingQueue,
    videoA,
    videoB,
  ]);

  useEffect(() => {
    if (!compareSession) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopKeyScope('compare-view')) return;
      if (rateMenuRef.current !== null) {
        if (event.key === 'Escape' && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          setRateMenu(null);
          rateBtnRef.current?.focus();
        }
        return;
      }
      const target = event.target;
      const isTextControl = target instanceof Element && Boolean(target.closest('input:not([type="range"]), select, textarea, [contenteditable="true"]'));
      if (event.key === 'Escape' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (offsetOpenRef.current) {
          setOffsetOpen(false);
          return;
        }
        closeCompare();
        return;
      }
      if (isTextControl) return;
      if (matchesKeybind(event, keyComparePrevGroup)) {
        if (currentDuplicateGroupIndex > 0) {
          event.preventDefault();
          event.stopPropagation();
          openDuplicateGroupAt(currentDuplicateGroupIndex - 1);
        }
        return;
      }
      if (matchesKeybind(event, keyCompareNextGroup)) {
        if (currentDuplicateGroupIndex >= 0 && currentDuplicateGroupIndex < validDuplicateGroups.length - 1) {
          event.preventDefault();
          event.stopPropagation();
          openDuplicateGroupAt(currentDuplicateGroupIndex + 1);
        }
        return;
      }
      if (videoA && videoB && !isSampleCompare) {
        if (matchesKeybind(event, keyCompareKeepA)) {
          event.preventDefault();
          event.stopPropagation();
          if (isProcessingCompare) void handleProcessingDecision('keep_original');
          else handlePairDecision(videoA, videoB);
          return;
        }
        if (matchesKeybind(event, keyCompareKeepBoth)) {
          event.preventDefault();
          event.stopPropagation();
          if (isProcessingCompare) void handleProcessingDecision('keep_both');
          else handleKeepBoth();
          return;
        }
        if (matchesKeybind(event, keyCompareKeepB)) {
          event.preventDefault();
          event.stopPropagation();
          if (isProcessingCompare) void handleProcessingDecision(isSeparateClipCompare ? 'keep_both' : 'keep_encoded');
          else handlePairDecision(videoB, videoA);
          return;
        }
        const hoveredSide = hoveredSideRef.current;
        if (hoveredSide) {
          const hoveredVideo = hoveredSide === 'a' ? videoA : videoB;
          const otherVideo = hoveredSide === 'a' ? videoB : videoA;
          if (matchesKeybind(event, keyKeep)) {
            event.preventDefault();
            event.stopPropagation();
            if (isProcessingCompare) void handleProcessingDecision(hoveredSide === 'a' ? 'keep_original' : 'keep_encoded');
            else handlePairDecision(hoveredVideo, otherVideo);
            return;
          }
          if (matchesKeybind(event, keyDelete)) {
            event.preventDefault();
            event.stopPropagation();
            handlePairDecision(otherVideo, hoveredVideo);
            return;
          }
          if (matchesKeybind(event, keyReset)) {
            event.preventDefault();
            event.stopPropagation();
            setVideoStatus(hoveredVideo.id, 'pending');
            pushToast({ title: 'Reset to Pending', detail: hoveredVideo.filename, kind: 'info' });
            return;
          }
        }
      }
      if (event.key === ' ' && !(target instanceof HTMLButtonElement)) {
        event.preventDefault();
        event.stopPropagation();
        toggleSyncPlay();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        event.stopPropagation();
        seekBoth(sharedTimeRef.current - 5);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        seekBoth(sharedTimeRef.current + 5);
      } else if (event.key === ',') {
        event.preventDefault();
        event.stopPropagation();
        stepFrames(-1);
      } else if (event.key === '.') {
        event.preventDefault();
        event.stopPropagation();
        stepFrames(1);
      } else if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === 'a' && canPlayA) {
          event.preventDefault();
          event.stopPropagation();
          setAudioSolo('a');
        } else if (key === 'b' && canPlayB) {
          event.preventDefault();
          event.stopPropagation();
          setAudioSolo('b');
        } else if (key === 'm') {
          event.preventDefault();
          event.stopPropagation();
          setAudioSolo((prev) => (prev === 'none' ? (canPlayA ? 'a' : 'b') : 'none'));
        } else if (key === 's') {
          event.preventDefault();
          event.stopPropagation();
          handleSwapSides();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    canPlayA,
    canPlayB,
    closeCompare,
    compareSession,
    currentDuplicateGroupIndex,
    handleKeepBoth,
    handlePairDecision,
    handleSwapSides,
    keyCompareKeepA,
    keyCompareKeepB,
    keyCompareKeepBoth,
    keyCompareNextGroup,
    keyComparePrevGroup,
    keyDelete,
    keyKeep,
    keyReset,
    openDuplicateGroupAt,
    seekBoth,
    setVideoStatus,
    stepFrames,
    toggleStatus,
    toggleSyncPlay,
    validDuplicateGroups.length,
    videoA,
    videoB,
  ]);

  const getThumbnailSeekTime = useCallback((video: Video, index: number): number => {
    const exact = video.thumbSeekSecs?.[index];
    if (typeof exact === 'number' && Number.isFinite(exact) && exact >= 0) {
      return exact;
    }
    const dur = video.durationSecs ?? maxDuration ?? 0;
    const count = video.thumbnails.length;
    if (dur > 0 && count > 0) {
      return Math.max(0, Math.min(dur, ((index + 0.5) / count) * dur));
    }
    return 0;
  }, [maxDuration]);

  const startSyncPlayAt = useCallback((side: 'a' | 'b', frameTimeSecs: number) => {
    if (!anyPlayable) return;
    if (isClipWindowCompare) {
      sharedTimeRef.current = sampleStartA;
      setSharedTime(sampleStartA);
      pendingSeekRef.current = { a: false, b: false };
      readySidesRef.current = { a: false, b: false };
      isPlayingRef.current = true;
      isPausedRef.current = false;
      setIsPlaying(true);
      setIsPaused(false);
      return;
    }
    const targetA = side === 'b'
      ? Math.max(0, frameTimeSecs - offsetBSecsRef.current)
      : Math.max(0, frameTimeSecs);
    const clampedA = maxDuration > 0 ? Math.min(maxDuration, targetA) : targetA;
    sharedTimeRef.current = clampedA;
    setSharedTime(clampedA);
    pendingSeekRef.current = { a: false, b: false };
    readySidesRef.current = { a: false, b: false };
    isPlayingRef.current = true;
    isPausedRef.current = false;
    setIsPlaying(true);
    setIsPaused(false);
  }, [anyPlayable, isClipWindowCompare, maxDuration, sampleStartA]);

  if (!compareSession || !videoA || !videoB || !winners) return null;

  const renderPane = (
    side: 'a' | 'b',
    video: Video,
    ref: React.RefObject<HTMLVideoElement | null>,
    playable: boolean,
  ) => {
    const isPhoto = isPhotoPath(video.path);
    const bitrate = video.videoBitrate ?? video.totalBitrate;
    const res = formatResolutionLabel(video.width, video.height, isPhoto) || '--';
    const photoDimensions = isPhoto && video.width && video.height
      ? `${video.width}×${video.height}${res !== '--' ? ` (${res})` : ''}`
      : res;
    const photoSrc = isPhoto
      ? (isWebRenderablePhoto(video.path)
        ? videoUrlFor(video)
        : (video.thumbnails[0] ? `thumb://local/${encodeURIComponent(video.thumbnails[0])}` : videoUrlFor(video)))
      : null;
    const fps = formatFps(video.fps) || '--';
    const codec = formatCodecLabel(video.videoCodec) || '--';
    const fileType = formatFileType(video);
    const dateLabel = formatDate(video.metadataDate || video.date);
    const isWinner = (key: keyof CompareQualityWinners) => winners[key] === side;
    const isSuggestedKeeper = compareSession.suggestedKeeperId === video.id;

    return (
      <section
        className={`compare-pane compare-pane-${side}`}
        aria-label={`Compare video ${side.toUpperCase()}`}
        onMouseEnter={() => { hoveredSideRef.current = side; }}
        onMouseLeave={() => { if (hoveredSideRef.current === side) hoveredSideRef.current = null; }}
      >
        <div className="compare-pane-bar">
          <span className="compare-pane-tag">{compareSession.paneLabels?.[side] ?? side.toUpperCase()}</span>
          {candidates.length >= 3 ? (
            <select
              className="compare-pane-select"
              aria-label={`Select video ${side.toUpperCase()}`}
              value={video.id}
              onChange={(event) => handleCandidateChange(side, event.target.value)}
              title={video.path}
            >
              {candidates.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.filename}
                </option>
              ))}
            </select>
          ) : (
            <span className="compare-pane-name" title={video.path}>{video.filename}</span>
          )}
          {isSuggestedKeeper && (
            <span className="compare-keeper-badge" title="Suggested keeper">Keeper</span>
          )}
          <div className="compare-pane-quick-status">
            <button
              type="button"
              className={`compare-mini-btn keep${video.status === 'keep' ? ' active' : ''}`}
              onClick={() => toggleStatus(video, 'keep')}
              title="Mark Keep"
              aria-label={`Mark ${video.filename} Keep`}
              aria-pressed={video.status === 'keep'}
            >
              <Check size={13} />
            </button>
            <button
              type="button"
              className={`compare-mini-btn delete${video.status === 'delete' ? ' active' : ''}`}
              onClick={() => toggleStatus(video, 'delete')}
              title="Mark Delete"
              aria-label={`Mark ${video.filename} Delete`}
              aria-pressed={video.status === 'delete'}
            >
              <Trash2 size={13} />
            </button>
            <button
              type="button"
              className={`compare-mini-btn skip${video.status === 'skipped' ? ' active' : ''}`}
              onClick={() => toggleStatus(video, 'skipped')}
              title="Mark Skip"
              aria-label={`Mark ${video.filename} Skip`}
              aria-pressed={video.status === 'skipped'}
            >
              <SkipForward size={13} />
            </button>
          </div>
        </div>

        <div className="compare-media-stage">
          {isPhoto && photoSrc ? (
            <img
              key={`${side}:${video.id}`}
              className="compare-video"
              src={photoSrc}
              alt={video.filename}
              draggable={false}
            />
          ) : isPlaying && playable ? (
            <video
              key={`${side}:${video.id}`}
              ref={ref}
              className="compare-video"
              src={videoUrlFor(video)}
              muted={globalMute || audioSolo !== side}
              playsInline
              onLoadedMetadata={(event) => handleLoadedMetadata(side, event.currentTarget)}
              onSeeked={() => handleSeeked(side)}
              onTimeUpdate={(event) => handleClockTimeUpdate(side, event.currentTarget)}
              onWaiting={() => handleWaiting(side)}
              onCanPlay={() => handleCanPlay(side)}
              onEnded={(event) => handleMasterEnded(side, event.currentTarget)}
            />
          ) : !isPlaying && playable && (isClipWindowCompare || (video.thumbnails.length === 0 && !video.osThumbnail)) ? (
            <video
              key={`${side}:preview:${video.id}`}
              className="compare-video"
              src={videoUrlFor(video)}
              preload="metadata"
              muted
              playsInline
              style={{ cursor: 'pointer' }}
              title={isClipWindowCompare ? 'Click to play clip in sync' : 'Click to start synced playback'}
              onLoadedMetadata={isClipWindowCompare && side === 'a' && sampleStartA > 0
                ? (event) => { event.currentTarget.currentTime = sampleStartA; }
                : undefined}
              onClick={() => startSyncPlayAt(side, 0)}
            />
          ) : (
            <>
              <ThumbnailStrip
                thumbnails={video.thumbnails}
                osThumbnail={video.osThumbnail}
                compact
                onFrameClick={anyPlayable ? (index) => startSyncPlayAt(side, getThumbnailSeekTime(video, index)) : undefined}
                frameTitle={anyPlayable ? (index) => (isSampleCompare ? 'Play 10s sample' : `Play both from ${formatDuration(getThumbnailSeekTime(video, index))}`) : undefined}
              />
              {!playable && (
                <div className="compare-unsupported-overlay">
                  <span>Unsupported codec for built-in playback</span>
                  {window.electronAPI && (
                    <button
                      type="button"
                      className="btn btn-outline compare-external-btn"
                      onClick={() => openVideoExternally(video.path)}
                    >
                      <ExternalLink size={13} />
                      Open externally
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="compare-spec-strip">
          <div className="compare-spec-items">
            {isPhoto ? (
              <>
                <span className={`compare-spec${isWinner('resolution') ? ' winner' : ''}`}>{photoDimensions}</span>
                <span className="compare-spec-dot" aria-hidden="true">·</span>
                <span className="compare-spec">{formatSize(video.sizeBytes)}</span>
                <span className="compare-spec-dot" aria-hidden="true">·</span>
                <span className="compare-spec">{fileType}</span>
                {dateLabel && (
                  <>
                    <span className="compare-spec-dot" aria-hidden="true">·</span>
                    <span className="compare-spec">{dateLabel}</span>
                  </>
                )}
              </>
            ) : (
              <>
                <span className={`compare-spec${isWinner('resolution') ? ' winner' : ''}`}>{res}</span>
                <span className="compare-spec-dot" aria-hidden="true">·</span>
                <span className={`compare-spec${isWinner('bitrate') ? ' winner' : ''}`}>{formatBitrate(bitrate)}</span>
                <span className="compare-spec-dot" aria-hidden="true">·</span>
                <span className={`compare-spec${isWinner('fps') ? ' winner' : ''}`}>{fps}</span>
                <span className="compare-spec-dot" aria-hidden="true">·</span>
                <span className="compare-spec">{formatDuration(video.durationSecs)}</span>
                <span className="compare-spec-dot" aria-hidden="true">·</span>
                <span className="compare-spec">{formatSize(video.sizeBytes)}</span>
                <span className="compare-spec-dot" aria-hidden="true">·</span>
                <span className="compare-spec">{codec}{video.audioCodec ? ` / ${video.audioCodec}` : ' (no audio)'}</span>
              </>
            )}
          </div>
          <span className="compare-pane-path" title={video.path}>{video.path}</span>
        </div>
      </section>
    );
  };

  const hasOffset = roundTenth(offsetBSecs) !== 0;

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="compare-view"
      role="region"
      aria-label={compareSession.title ?? 'Side-by-side comparison'}
    >
      <header className="compare-header">
        <div className="compare-header-left">
          <h2>{compareSession.title ?? 'Compare'}</h2>
          {candidates.length >= 3 && (
            <span className="compare-subtitle">Comparing 2 of {candidates.length} videos side by side</span>
          )}
        </div>
        <div className="compare-header-actions">
          {currentDuplicateGroupIndex >= 0 && validDuplicateGroups.length > 1 && (
            <div className="compare-group-nav" role="group" aria-label="Duplicate group navigation" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <button
                type="button"
                className="compare-ghost-btn"
                disabled={!canGoPrevGroup}
                onClick={() => openDuplicateGroupAt(currentDuplicateGroupIndex - 1)}
                title={`Previous duplicate group (${formatKeybind(keyComparePrevGroup)})`}
                aria-label="Previous duplicate group"
              >
                <ChevronLeft size={14} />
              </button>
              <span className="compare-subtitle" style={{ fontVariantNumeric: 'tabular-nums', padding: '0 4px' }}>
                Group {currentDuplicateGroupIndex + 1} / {validDuplicateGroups.length}
              </span>
              <button
                type="button"
                className="compare-ghost-btn"
                disabled={!canGoNextGroup}
                onClick={() => openDuplicateGroupAt(currentDuplicateGroupIndex + 1)}
                title={`Next duplicate group (${formatKeybind(keyCompareNextGroup)})`}
                aria-label="Next duplicate group"
              >
                <ChevronRight size={14} />
              </button>
            </div>
          )}
          <button type="button" className="compare-ghost-btn" onClick={handleSwapSides} title="Swap left and right items (S)">
            <ArrowLeftRight size={14} />
            Swap sides
          </button>
          <button type="button" className="compare-close-btn" onClick={closeCompare} title="Close (Esc)" aria-label="Close comparison">
            <X size={16} />
          </button>
        </div>
      </header>

      <div className="compare-panes">
        {renderPane('a', videoA, videoARef, canPlayA)}
        {renderPane('b', videoB, videoBRef, canPlayB)}
      </div>

      <footer className="compare-footer">
        {!isPhotoCompare && (
          <div className="compare-scrub-row">
            <span className="compare-time-label">{formatDuration(Math.max(0, sharedTime - scrubMin))}</span>
            <input
              type="range"
              className="compare-scrub-slider"
              aria-label="Synchronized seek"
              min={scrubMin}
              max={scrubMax}
              step={0.1}
              value={Math.max(scrubMin, Math.min(sharedTime, scrubMax))}
              disabled={!anyPlayable || sampleWindowDuration <= 0}
              onChange={(event) => seekBoth(Number(event.target.value))}
            />
            <span className="compare-time-label">{formatDuration(sampleWindowDuration)}</span>
          </div>
        )}

        <div className="compare-control-bar" style={isPhotoCompare ? { justifyContent: 'center' } : undefined}>
          {!isPhotoCompare && (
            <div className="compare-transport-left">
            <button
              type="button"
              className="compare-play-btn"
              disabled={!anyPlayable}
              onClick={toggleSyncPlay}
              title={anyPlayable ? 'Play or pause synchronized playback (Space)' : 'Built-in playback unavailable for both files'}
            >
              {isPlaying && !isPaused ? <Pause size={14} /> : <Play size={14} />}
              <span>
                {isPlaying && !isPaused
                  ? (bothPlayable ? 'Pause both' : 'Pause')
                  : (bothPlayable ? 'Sync play' : `Play ${canPlayA ? (compareSession.paneLabels?.a ?? 'A') : (compareSession.paneLabels?.b ?? 'B')} only`)}
              </span>
            </button>

            <button
              type="button"
              className="compare-tool-btn"
              disabled={!anyPlayable}
              onClick={() => stepFrames(-1)}
              title="Step back 1 frame (,)"
              aria-label="Step back 1 frame"
            >
              <ChevronLeft size={14} />
              <span>1f</span>
            </button>
            <button
              type="button"
              className="compare-tool-btn"
              disabled={!anyPlayable}
              onClick={() => stepFrames(1)}
              title="Step forward 1 frame (.)"
              aria-label="Step forward 1 frame"
            >
              <span>1f</span>
              <ChevronRight size={14} />
            </button>

            <button
              ref={rateBtnRef}
              type="button"
              className={`compare-tool-btn compare-rate-btn${rateMenu ? ' active' : ''}`}
              onClick={() => {
                const rect = rateBtnRef.current?.getBoundingClientRect();
                setRateMenu((open) => (open || !rect ? null : { x: rect.left, y: Math.max(8, rect.top - 168) }));
              }}
              aria-label="Playback speed"
              aria-haspopup="menu"
              aria-expanded={rateMenu !== null}
              title="Playback speed"
            >
              <span>{playbackRate}x</span>
              <ChevronDown size={14} aria-hidden="true" />
            </button>

            <div className="compare-offset-anchor" ref={offsetWrapRef}>
              <button
                type="button"
                className={`compare-tool-btn compare-offset-trigger${offsetOpen || hasOffset ? ' active' : ''}`}
                onClick={() => setOffsetOpen((open) => !open)}
                aria-label="Video B sync offset"
                aria-expanded={offsetOpen}
                title="Adjust Video B sync offset"
              >
                <Clock size={14} />
                <span>Offset</span>
                <span className="compare-offset-badge" data-testid="compare-offset-value">{formatOffsetLabel(offsetBSecs)}</span>
              </button>

              {offsetOpen && (
                <div className="compare-offset-popover" role="dialog" aria-label="Video B offset adjustment">
                  <button type="button" onClick={() => adjustOffset(offsetBSecs - 1)} title="Shift B 1s earlier">-1s</button>
                  <button type="button" onClick={() => adjustOffset(offsetBSecs - 0.1)} title="Shift B 0.1s earlier">-0.1s</button>
                  <span className="compare-offset-popover-readout">{formatOffsetLabel(offsetBSecs)}</span>
                  <button type="button" onClick={() => adjustOffset(offsetBSecs + 0.1)} title="Shift B 0.1s later">+0.1s</button>
                  <button type="button" onClick={() => adjustOffset(offsetBSecs + 1)} title="Shift B 1s later">+1s</button>
                  {syncMatch && (
                    <button
                      type="button"
                      className="compare-offset-autosync"
                      onClick={() => {
                        adjustOffset(syncMatch.initialOffsetBSecs);
                        seekBoth(syncMatch.initialTimeSecs, { offset: syncMatch.initialOffsetBSecs });
                      }}
                      title="Align and jump to detected matching moment"
                    >
                      Auto-sync
                    </button>
                  )}
                  {hasOffset && (
                    <button
                      type="button"
                      className="compare-offset-reset"
                      onClick={() => adjustOffset(0)}
                      title="Reset offset"
                      aria-label="Reset B offset"
                    >
                      <RotateCcw size={14} />
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
          )}

          <div className="compare-decisions">
            {isSampleCompare ? (
              <button
                type="button"
                className="compare-decision-btn keep-both"
                onClick={closeCompare}
                title="Close 10-second sample preview (Esc)"
              >
                Close Sample Preview
              </button>
            ) : isProcessingCompare && isSeparateClipCompare ? (
              <>
                <button
                  type="button"
                  className="compare-decision-btn keep-a"
                  disabled={applyingProcessingDecision}
                  onClick={() => void handleProcessingDecision('keep_original')}
                  title={`Discard this clip and leave original untouched (${formatKeybind(keyCompareKeepA)})`}
                >
                  Discard Clip
                </button>
                <button
                  type="button"
                  className="compare-decision-btn keep-b"
                  disabled={applyingProcessingDecision}
                  onClick={() => void handleProcessingDecision('keep_both')}
                  title={`Keep this clip with its clip name and leave original untouched (${formatKeybind(keyCompareKeepB)})`}
                >
                  <Check size={14} />
                  Keep Clip (Keep Original)
                </button>
              </>
            ) : isProcessingCompare ? (
              <>
                <button
                  type="button"
                  className="compare-decision-btn keep-a"
                  disabled={applyingProcessingDecision}
                  onClick={() => void handleProcessingDecision('keep_original')}
                  title={`Keep Original · Trash Encoded (${formatKeybind(keyCompareKeepA)})`}
                >
                  Keep Original · Trash Encoded
                </button>
                <button
                  type="button"
                  className="compare-decision-btn keep-both"
                  disabled={applyingProcessingDecision}
                  onClick={() => void handleProcessingDecision('keep_both')}
                  title={`Keep Both (${formatKeybind(keyCompareKeepBoth)})`}
                >
                  Keep Both
                </button>
                <button
                  type="button"
                  className="compare-decision-btn keep-b"
                  disabled={applyingProcessingDecision}
                  onClick={() => void handleProcessingDecision('keep_encoded')}
                  title={`Keep Encoded · Trash Original (${formatKeybind(keyCompareKeepB)})`}
                >
                  <Check size={14} />
                  Keep Encoded · Trash Original
                </button>
                <label
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--text-secondary)', marginLeft: 4, cursor: 'pointer', whiteSpace: 'nowrap' }}
                  title="Rename the encoded file to match the original filename (keeping the new extension) when trashing the original"
                >
                  <input
                    type="checkbox"
                    checked={renameToOriginalStem}
                    onChange={(e) => setRenameToOriginalStem(e.target.checked)}
                  />
                  <span>Rename to original</span>
                </label>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="compare-decision-btn keep-a"
                  onClick={() => handlePairDecision(videoA, videoB)}
                  title={`Keep A · Delete B (${formatKeybind(keyCompareKeepA)})`}
                >
                  {compareSession.suggestedKeeperId === videoA.id && <Check size={14} />}
                  Keep A · Delete B
                </button>
                <button
                  type="button"
                  className="compare-decision-btn keep-both"
                  onClick={handleKeepBoth}
                  title={`Keep Both (${formatKeybind(keyCompareKeepBoth)})`}
                >
                  Keep Both
                </button>
                <button
                  type="button"
                  className="compare-decision-btn keep-b"
                  onClick={() => handlePairDecision(videoB, videoA)}
                  title={`Keep B · Delete A (${formatKeybind(keyCompareKeepB)})`}
                >
                  {compareSession.suggestedKeeperId === videoB.id && <Check size={14} />}
                  Keep B · Delete A
                </button>
              </>
            )}
          </div>

          {!isPhotoCompare && (
            <div className="compare-transport-right">
            <div className="compare-audio-switch" role="group" aria-label="Audio source">
              <button
                type="button"
                className={!globalMute && audioSolo === 'a' ? 'active' : ''}
                onClick={() => setAudioSolo('a')}
                disabled={!canPlayA}
                aria-label="Audio A"
                title="Listen to video A (A)"
              >
                <Volume2 size={14} />
                <span>A</span>
              </button>
              <button
                type="button"
                className={!globalMute && audioSolo === 'b' ? 'active' : ''}
                onClick={() => setAudioSolo('b')}
                disabled={!canPlayB}
                aria-label="Audio B"
                title="Listen to video B (B)"
              >
                <Volume2 size={14} />
                <span>B</span>
              </button>
              <button
                type="button"
                className={globalMute || audioSolo === 'none' ? 'active' : ''}
                onClick={() => setAudioSolo('none')}
                aria-label="Mute both"
                title="Mute both (M)"
              >
                <VolumeX size={14} />
              </button>
            </div>

            <input
              type="range"
              className="compare-volume-slider"
              aria-label="Comparison volume"
              min={0}
              max={1}
              step={0.05}
              value={globalMute ? 0 : volume}
              onChange={(event) => {
                const next = Number(event.target.value);
                setVolume(next);
                if (next > 0 && audioSolo === 'none') setAudioSolo('a');
              }}
              title={`Volume ${Math.round((globalMute ? 0 : volume) * 100)}%`}
            />
          </div>
          )}
        </div>
      </footer>

      {rateMenu && (
        <AppMenu
          className="compare-rate-menu"
          label="Playback speed"
          selection
          x={rateMenu.x}
          y={rateMenu.y}
          items={PLAYBACK_RATES.map((rate): AppMenuItem => ({
            key: String(rate),
            label: `${rate}x`,
            checked: playbackRate === rate,
            onSelect: () => setPlaybackRate(rate),
          }))}
          keepOpenWithin=".compare-rate-btn"
          onClose={(refocus) => {
            setRateMenu(null);
            if (refocus) rateBtnRef.current?.focus();
          }}
        />
      )}
      <ModalDialog
        open={Boolean(permDeletePrompt)}
        onClose={() => answerPermanentDelete(false)}
        role="alertdialog"
        ariaLabelledBy="compare-perm-delete-title"
        className="dialog-window proc-bulk-modal"
      >
        <div className="dialog-header">
          <h2 id="compare-perm-delete-title">{permDeletePrompt?.title || 'Permanently delete?'}</h2>
          <button
            type="button"
            className="dialog-close-btn"
            onClick={() => answerPermanentDelete(false)}
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>
        <div className="proc-bulk-body">
          <div className="proc-bulk-summary">
            <div>{permDeletePrompt?.detail}</div>
          </div>
          <div className="proc-bulk-footer">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => answerPermanentDelete(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => answerPermanentDelete(true)}
            >
              <Trash2 size={14} />
              Permanently Delete
            </button>
          </div>
        </div>
      </ModalDialog>
    </div>
  );
}
