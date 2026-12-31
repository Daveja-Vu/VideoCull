import { useEffect, useRef, useState } from 'react';
import {
  Scissors,
  Play,
  Square,
  Trash2,
  ArrowUp,
  ArrowDown,
  Bookmark,
  FlipHorizontal2,
  ListVideo,
  Link2,
  Wand2,
  X,
} from 'lucide-react';
import './ReviewClipBar.css';

export interface ReviewClipItem {
  id: string;
  startSecs: number;
  endSecs: number;
  label: string;
  colorIndex?: number;
}

export type ClipPreviewMode =
  | null
  | { type: 'single'; clipId: string }
  | { type: 'combined'; clipIndex: number };

export interface SceneDetectOptions {
  detectionMode: 'black' | 'cuts';
  minBlackDurationSecs: number;
  cutThreshold: number;
  highConfidenceSilence: boolean;
  minClipLengthSecs: number;
}

export interface SceneDetectState {
  running: boolean;
  percent: number;
}

interface ReviewClipBarProps {
  clips: ReviewClipItem[];
  pendingInSecs: number | null;
  currentTime: number;
  durationSecs: number;
  bookmarks: number[];
  previewMode: ClipPreviewMode;
  selectedClipId: string | null;
  sceneDetect: SceneDetectState;
  onSetIn: () => void;
  onSetOut: () => void;
  onClearPendingIn: () => void;
  onSelectClip: (clipId: string) => void;
  onSeekTo: (secs: number) => void;
  onUpdateClip: (clipId: string, patch: Partial<Pick<ReviewClipItem, 'startSecs' | 'endSecs' | 'label'>>) => void;
  onRemoveClip: (clipId: string) => void;
  onMoveClip: (clipId: string, dir: 'up' | 'down') => void;
  onMergeWithNext: (clipId: string) => void;
  onInvertRanges: () => void;
  onImportBookmarks: () => void;
  onClearAll: () => void;
  onPlayClip: (clip: ReviewClipItem) => void;
  onTogglePreviewCombined: () => void;
  onSendToQueue: () => void;
  onRunSceneDetect: (options: SceneDetectOptions) => void;
  onCancelSceneDetect: () => void;
  onClose: () => void;
}

export function formatClipTime(secs: number): string {
  const safe = Math.max(0, Number.isFinite(secs) ? secs : 0);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const sStr = s.toFixed(1).padStart(4, '0');
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${sStr}`;
  return `${m}:${sStr}`;
}

// Orange (#f97316) is reserved exclusively for the active pending In/Out draft.
const CLIP_PALETTE = [
  '#2dd4bf', // teal
  '#38bdf8', // sky
  '#f472b6', // pink
  '#34d399', // emerald
  '#a78bfa', // violet
  '#fbbf24', // yellow
  '#60a5fa', // blue
  '#f87171', // coral
] as const;

const BLACK_DURATION_PRESETS = [0.25, 0.5, 1.0, 2.0] as const;

const CUT_SENSITIVITY_PRESETS = [
  { label: 'Low', threshold: 20, title: 'Major scene changes only (fewest false positives)' },
  { label: 'Medium', threshold: 14, title: 'Balanced sensitivity for hard-cut compilations' },
  { label: 'High', threshold: 10, title: 'Catches subtler visual cuts (may over-split)' },
] as const;

const SCENE_DETECT_PREFS_KEY = 'videocull.sceneDetectPrefs.v1';

interface SavedSceneDetectPrefs {
  detectionMode: 'black' | 'cuts';
  minBlackDurationSecs: number;
  cutThreshold: number;
  highConfidenceSilence: boolean;
  minClipLengthSecs: number;
}

function loadSceneDetectPrefs(): SavedSceneDetectPrefs {
  const defaults: SavedSceneDetectPrefs = {
    detectionMode: 'black',
    minBlackDurationSecs: 0.5,
    cutThreshold: 14,
    highConfidenceSilence: false,
    minClipLengthSecs: 30,
  };
  try {
    const raw = window.localStorage.getItem(SCENE_DETECT_PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<SavedSceneDetectPrefs>;
    return {
      detectionMode: parsed.detectionMode === 'cuts' ? 'cuts' : 'black',
      minBlackDurationSecs: BLACK_DURATION_PRESETS.includes(parsed.minBlackDurationSecs as typeof BLACK_DURATION_PRESETS[number])
        ? parsed.minBlackDurationSecs!
        : defaults.minBlackDurationSecs,
      cutThreshold: CUT_SENSITIVITY_PRESETS.some((p) => p.threshold === parsed.cutThreshold)
        ? parsed.cutThreshold!
        : defaults.cutThreshold,
      highConfidenceSilence: typeof parsed.highConfidenceSilence === 'boolean'
        ? parsed.highConfidenceSilence
        : defaults.highConfidenceSilence,
      minClipLengthSecs: typeof parsed.minClipLengthSecs === 'number' && parsed.minClipLengthSecs >= 5 && parsed.minClipLengthSecs <= 300
        ? Math.round(parsed.minClipLengthSecs / 5) * 5
        : defaults.minClipLengthSecs,
    };
  } catch {
    return defaults;
  }
}

export function clipColorForItem(clip: ReviewClipItem, fallbackIndex: number): string {
  const idx = typeof clip.colorIndex === 'number' && clip.colorIndex >= 0 ? clip.colorIndex : fallbackIndex;
  return CLIP_PALETTE[idx % CLIP_PALETTE.length]!;
}

/**
 * Debounced clip label input so typing while the video plays never causes parent re-render stutter.
 */
function ClipLabelInput({
  value,
  ariaLabel,
  onCommit,
}: {
  value: string;
  ariaLabel: string;
  onCommit: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const timerRef = useRef<number | null>(null);
  const lastCommittedRef = useRef(value);

  useEffect(() => {
    if (value !== lastCommittedRef.current) {
      lastCommittedRef.current = value;
      setDraft(value);
    }
  }, [value]);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const flush = (next: string) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (next !== lastCommittedRef.current) {
      lastCommittedRef.current = next;
      onCommit(next);
    }
  };

  return (
    <input
      type="text"
      className="review-clip-label-input"
      value={draft}
      onChange={(e) => {
        const next = e.target.value;
        setDraft(next);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => flush(next), 350);
      }}
      onBlur={() => flush(draft)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          flush(draft);
          (e.target as HTMLInputElement).blur();
        }
      }}
      onClick={(e) => e.stopPropagation()}
      aria-label={ariaLabel}
    />
  );
}

export default function ReviewClipBar({
  clips,
  pendingInSecs,
  currentTime,
  durationSecs,
  bookmarks,
  previewMode,
  selectedClipId,
  sceneDetect,
  onSetIn,
  onSetOut,
  onClearPendingIn,
  onSelectClip,
  onSeekTo,
  onUpdateClip,
  onRemoveClip,
  onMoveClip,
  onMergeWithNext,
  onInvertRanges,
  onImportBookmarks,
  onClearAll,
  onPlayClip,
  onTogglePreviewCombined,
  onSendToQueue,
  onRunSceneDetect,
  onCancelSceneDetect,
  onClose,
}: ReviewClipBarProps) {
  const safeDur = durationSecs > 0 ? durationSecs : 1;
  const totalClipSecs = clips.reduce((acc, c) => acc + Math.max(0, c.endSecs - c.startSecs), 0);
  const isCombinedPreview = previewMode?.type === 'combined';

  const [detectMenuOpen, setDetectMenuOpen] = useState(false);
  const [initialPrefs] = useState<SavedSceneDetectPrefs>(() => loadSceneDetectPrefs());
  const [detectionMode, setDetectionMode] = useState<'black' | 'cuts'>(initialPrefs.detectionMode);
  const [minBlackDurationSecs, setMinBlackDurationSecs] = useState<number>(initialPrefs.minBlackDurationSecs);
  const [cutThreshold, setCutThreshold] = useState<number>(initialPrefs.cutThreshold);
  const [highConfidenceSilence, setHighConfidenceSilence] = useState<boolean>(initialPrefs.highConfidenceSilence);
  const [minClipLengthSecs, setMinClipLengthSecs] = useState<number>(initialPrefs.minClipLengthSecs);
  const detectWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    try {
      const prefs: SavedSceneDetectPrefs = {
        detectionMode,
        minBlackDurationSecs,
        cutThreshold,
        highConfidenceSilence,
        minClipLengthSecs,
      };
      window.localStorage.setItem(SCENE_DETECT_PREFS_KEY, JSON.stringify(prefs));
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  }, [cutThreshold, detectionMode, highConfidenceSilence, minBlackDurationSecs, minClipLengthSecs]);

  useEffect(() => {
    if (!detectMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (detectWrapRef.current && !detectWrapRef.current.contains(e.target as Node)) {
        setDetectMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setDetectMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [detectMenuOpen]);

  const nudge = (clip: ReviewClipItem, edge: 'startSecs' | 'endSecs', delta: number) => {
    if (edge === 'startSecs') {
      const next = Math.max(0, Math.min(clip.endSecs - 0.1, Math.round((clip.startSecs + delta) * 10) / 10));
      onUpdateClip(clip.id, { startSecs: next });
      onSeekTo(next);
    } else {
      const next = Math.max(clip.startSecs + 0.1, Math.min(safeDur, Math.round((clip.endSecs + delta) * 10) / 10));
      onUpdateClip(clip.id, { endSecs: next });
      onSeekTo(next);
    }
  };

  const pendingDraftLeftPct = pendingInSecs !== null ? Math.min(100, (pendingInSecs / safeDur) * 100) : 0;
  const pendingDraftWidthPct = pendingInSecs !== null && currentTime > pendingInSecs
    ? Math.max(0.4, Math.min(100 - pendingDraftLeftPct, ((currentTime - pendingInSecs) / safeDur) * 100))
    : 0;

  return (
    <div className="review-clip-bar" onClick={(e) => e.stopPropagation()}>
      {/* Toolbar */}
      <div className="review-clip-toolbar">
        <div className="review-clip-toolbar-left">
          <span className="review-clip-title">
            <Scissors size={13} />
            Clips
          </span>

          <button
            type="button"
            className={`review-clip-btn ${pendingInSecs !== null ? 'is-draft' : ''}`}
            onClick={onSetIn}
            title="Set In point at current playhead (I)"
          >
            Set In <kbd>I</kbd>
          </button>

          <button
            type="button"
            className="review-clip-btn"
            onClick={onSetOut}
            title="Set Out point at current playhead (O)"
          >
            Set Out <kbd>O</kbd>
          </button>

          {pendingInSecs !== null && (
            <span className="review-clip-pending-pill">
              In: {formatClipTime(pendingInSecs)}
              <button type="button" onClick={onClearPendingIn} title="Cancel pending In point">
                <X size={11} />
              </button>
            </span>
          )}
        </div>

        <div className="review-clip-toolbar-right">
          {/* Auto-Detect scenes */}
          <div className="review-clip-detect-wrap" ref={detectWrapRef}>
            {sceneDetect.running ? (
              <div className="review-clip-detect-progress" title="Scanning for black frames…">
                <div className="review-clip-detect-progress-bar">
                  <div
                    className="review-clip-detect-progress-fill"
                    style={{ width: `${Math.max(4, sceneDetect.percent)}%` }}
                  />
                </div>
                <span className="review-clip-detect-progress-label">
                  Detecting… {sceneDetect.percent}%
                </span>
                <button
                  type="button"
                  className="review-clip-btn"
                  onClick={onCancelSceneDetect}
                  title="Cancel scene detection"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <>
                <button
                  type="button"
                  className={`review-clip-btn ${detectMenuOpen ? 'is-active' : ''}`}
                  onClick={() => setDetectMenuOpen((open) => !open)}
                  title="Automatically split clips at black frames (+ optional audio silence)"
                >
                  <Wand2 size={12} />
                  Auto-Detect
                </button>

                {detectMenuOpen && (
                  <div className="review-clip-detect-popover" onClick={(e) => e.stopPropagation()}>
                    <div className="review-clip-detect-heading">Auto-Detect Scene Breaks</div>

                    <div className="review-clip-detect-field">
                      <span className="review-clip-detect-label">Detection method</span>
                      <div className="review-clip-detect-pills review-clip-detect-pills-2">
                        <button
                          type="button"
                          className={`review-clip-detect-pill${detectionMode === 'black' ? ' is-selected' : ''}`}
                          onClick={() => setDetectionMode('black')}
                          title="Split on black frames / fades to black and strip black padding"
                        >
                          Black Frames
                        </button>
                        <button
                          type="button"
                          className={`review-clip-detect-pill${detectionMode === 'cuts' ? ' is-selected' : ''}`}
                          onClick={() => setDetectionMode('cuts')}
                          title="Split on visual hard cuts (scdet) — best for compilations without black fades"
                        >
                          Hard Cuts
                        </button>
                      </div>
                    </div>

                    {detectionMode === 'black' ? (
                      <div className="review-clip-detect-field">
                        <span className="review-clip-detect-label">Minimum black duration</span>
                        <div className="review-clip-detect-pills">
                          {BLACK_DURATION_PRESETS.map((dur) => (
                            <button
                              key={dur}
                              type="button"
                              className={`review-clip-detect-pill${minBlackDurationSecs === dur ? ' is-selected' : ''}`}
                              onClick={() => setMinBlackDurationSecs(dur)}
                            >
                              ≥ {dur}s
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="review-clip-detect-field">
                        <span className="review-clip-detect-label">Cut sensitivity</span>
                        <div className="review-clip-detect-pills review-clip-detect-pills-3">
                          {CUT_SENSITIVITY_PRESETS.map((preset) => (
                            <button
                              key={preset.label}
                              type="button"
                              className={`review-clip-detect-pill${cutThreshold === preset.threshold ? ' is-selected' : ''}`}
                              onClick={() => setCutThreshold(preset.threshold)}
                              title={preset.title}
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                        <span className="review-clip-detect-hint">
                          Best for hard-cut compilations without black fades.
                        </span>
                      </div>
                    )}

                    <label className="review-clip-detect-check">
                      <input
                        type="checkbox"
                        checked={highConfidenceSilence}
                        onChange={(e) => setHighConfidenceSilence(e.target.checked)}
                      />
                      <span>
                        High-confidence mode (require audio silence ±0.5s)
                      </span>
                    </label>

                    <div className="review-clip-detect-field">
                      <div className="review-clip-detect-label-row">
                        <span className="review-clip-detect-label">Min clip length</span>
                        <span className="review-clip-detect-value">{minClipLengthSecs}s</span>
                      </div>
                      <input
                        type="range"
                        min={5}
                        max={300}
                        step={5}
                        value={minClipLengthSecs}
                        onChange={(e) => setMinClipLengthSecs(Number(e.target.value))}
                      />
                    </div>

                    <div className="review-clip-detect-actions">
                      <button
                        type="button"
                        className="review-clip-btn"
                        onClick={() => setDetectMenuOpen(false)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="review-clip-btn is-primary"
                        onClick={() => {
                          setDetectMenuOpen(false);
                          onRunSceneDetect({
                            detectionMode,
                            minBlackDurationSecs,
                            cutThreshold,
                            highConfidenceSilence,
                            minClipLengthSecs,
                          });
                        }}
                      >
                        <Wand2 size={12} />
                        Detect Clips
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {clips.length > 0 && (
            <>
              <button
                type="button"
                className={`review-clip-btn ${isCombinedPreview ? 'is-active' : ''}`}
                onClick={onTogglePreviewCombined}
                title={isCombinedPreview ? 'Stop combined preview' : 'Preview all clips back-to-back'}
              >
                {isCombinedPreview ? <Square size={11} /> : <Play size={11} />}
                {isCombinedPreview ? 'Stop Preview' : `Preview (${formatClipTime(totalClipSecs)})`}
              </button>

              <button
                type="button"
                className="review-clip-btn"
                onClick={onInvertRanges}
                title="Invert ranges: keep everything outside the marked clips (useful for cutting out unwanted sections)"
              >
                <FlipHorizontal2 size={12} />
                Invert
              </button>
            </>
          )}

          {bookmarks.length >= 2 && (
            <button
              type="button"
              className="review-clip-btn"
              onClick={onImportBookmarks}
              title="Convert consecutive bookmark pairs into clip ranges"
            >
              <Bookmark size={12} />
              From Bookmarks
            </button>
          )}

          {clips.length > 0 && (
            <>
              <button
                type="button"
                className="review-clip-btn"
                onClick={onClearAll}
                title="Clear all marked clips"
              >
                Clear
              </button>
              <button
                type="button"
                className="review-clip-btn is-primary"
                onClick={onSendToQueue}
                title="Send clips to the Processing Queue (separate or combined)"
              >
                <ListVideo size={12} />
                Queue {clips.length} {clips.length === 1 ? 'Clip' : 'Clips'}…
              </button>
            </>
          )}

          <button type="button" className="review-clip-icon-btn" onClick={onClose} title="Hide Clips bar">
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Visual Range Track */}
      <div
        className="review-clip-track"
        title="Click anywhere on the track to seek"
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          onSeekTo(pct * safeDur);
        }}
      >
        {clips.map((clip, index) => {
          const leftPct = (clip.startSecs / safeDur) * 100;
          const widthPct = Math.max(0.6, ((clip.endSecs - clip.startSecs) / safeDur) * 100);
          const isSelected = clip.id === selectedClipId;
          const isPlayingThis = (previewMode?.type === 'single' && previewMode.clipId === clip.id)
            || (previewMode?.type === 'combined' && previewMode.clipIndex === index);
          const isPlayheadInside = currentTime >= clip.startSecs && currentTime <= clip.endSecs;
          const color = clipColorForItem(clip, index);
          return (
            <div
              key={clip.id}
              className={`review-clip-segment${isSelected ? ' is-selected' : ''}${isPlayheadInside ? ' is-playhead-inside' : ''}${isPlayingThis ? ' is-playing' : ''}`}
              style={{
                left: `${leftPct}%`,
                width: `${widthPct}%`,
                '--clip-color': color,
              } as React.CSSProperties}
              title={`${clip.label}: ${formatClipTime(clip.startSecs)} → ${formatClipTime(clip.endSecs)}`}
              onClick={(e) => {
                e.stopPropagation();
                onSelectClip(clip.id);
                onSeekTo(clip.startSecs);
              }}
            >
              {widthPct >= 3 && <span className="review-clip-segment-num">{index + 1}</span>}
            </div>
          );
        })}

        {/* Orange active draft range (reserved exclusively for pending In/Out) */}
        {pendingInSecs !== null && pendingDraftWidthPct > 0 && (
          <div
            className="review-clip-draft-range"
            style={{ left: `${pendingDraftLeftPct}%`, width: `${pendingDraftWidthPct}%` }}
          />
        )}

        {pendingInSecs !== null && (
          <div
            className="review-clip-in-marker"
            style={{ left: `${pendingDraftLeftPct}%` }}
            title={`Pending In: ${formatClipTime(pendingInSecs)}`}
          />
        )}

        <div
          className="review-clip-playhead"
          style={{ left: `${Math.min(100, (currentTime / safeDur) * 100)}%` }}
        />
      </div>

      {/* Clip List */}
      {clips.length === 0 ? (
        <div className="review-clip-empty">
          Press <kbd>I</kbd> to set In and <kbd>O</kbd> to set Out, or click <strong>Auto-Detect</strong> to split on black frames.
        </div>
      ) : (
        <div className="review-clip-list">
          {clips.map((clip, idx) => {
            const isSelected = clip.id === selectedClipId;
            const isPlayingThis = (previewMode?.type === 'single' && previewMode.clipId === clip.id)
              || (previewMode?.type === 'combined' && previewMode.clipIndex === idx);
            const isPlayheadInside = currentTime >= clip.startSecs && currentTime <= clip.endSecs;
            const color = clipColorForItem(clip, idx);
            return (
              <div
                key={clip.id}
                className={`review-clip-row${isSelected ? ' is-selected' : ''}${isPlayheadInside ? ' is-playhead-inside' : ''}${isPlayingThis ? ' is-playing' : ''}`}
                style={{ '--clip-color': color } as React.CSSProperties}
                onClick={() => onSelectClip(clip.id)}
              >
                <span className="review-clip-index">
                  {isPlayheadInside ? (
                    <Play size={9} fill="currentColor" className="review-clip-live-icon" />
                  ) : (
                    <span className="review-clip-color-dot" />
                  )}
                  {idx + 1}
                </span>

                <ClipLabelInput
                  value={clip.label}
                  ariaLabel={`Clip ${idx + 1} label`}
                  onCommit={(label) => onUpdateClip(clip.id, { label })}
                />

                <div className="review-clip-time-group">
                  <button type="button" className="review-clip-nudge" onClick={(e) => { e.stopPropagation(); nudge(clip, 'startSecs', -0.5); }} title="In −0.5s">−</button>
                  <button type="button" className="review-clip-time" onClick={(e) => { e.stopPropagation(); onSeekTo(clip.startSecs); }} title="Seek to In">
                    {formatClipTime(clip.startSecs)}
                  </button>
                  <button type="button" className="review-clip-nudge" onClick={(e) => { e.stopPropagation(); nudge(clip, 'startSecs', 0.5); }} title="In +0.5s">+</button>
                </div>

                <span className="review-clip-arrow">→</span>

                <div className="review-clip-time-group">
                  <button type="button" className="review-clip-nudge" onClick={(e) => { e.stopPropagation(); nudge(clip, 'endSecs', -0.5); }} title="Out −0.5s">−</button>
                  <button type="button" className="review-clip-time" onClick={(e) => { e.stopPropagation(); onSeekTo(clip.endSecs); }} title="Seek to Out">
                    {formatClipTime(clip.endSecs)}
                  </button>
                  <button type="button" className="review-clip-nudge" onClick={(e) => { e.stopPropagation(); nudge(clip, 'endSecs', 0.5); }} title="Out +0.5s">+</button>
                </div>

                <span className="review-clip-dur">{formatClipTime(clip.endSecs - clip.startSecs)}</span>

                <div className="review-clip-row-actions">
                  <button
                    type="button"
                    className="review-clip-icon-btn"
                    title="Play this clip"
                    onClick={(e) => { e.stopPropagation(); onPlayClip(clip); }}
                  >
                    <Play size={12} />
                  </button>
                  <button
                    type="button"
                    className="review-clip-icon-btn"
                    disabled={idx === clips.length - 1}
                    title="Merge with next clip"
                    onClick={(e) => { e.stopPropagation(); onMergeWithNext(clip.id); }}
                  >
                    <Link2 size={12} />
                  </button>
                  <button
                    type="button"
                    className="review-clip-icon-btn"
                    disabled={idx === 0}
                    title="Move clip earlier"
                    onClick={(e) => { e.stopPropagation(); onMoveClip(clip.id, 'up'); }}
                  >
                    <ArrowUp size={12} />
                  </button>
                  <button
                    type="button"
                    className="review-clip-icon-btn"
                    disabled={idx === clips.length - 1}
                    title="Move clip later"
                    onClick={(e) => { e.stopPropagation(); onMoveClip(clip.id, 'down'); }}
                  >
                    <ArrowDown size={12} />
                  </button>
                  <button
                    type="button"
                    className="review-clip-icon-btn is-danger"
                    title="Remove clip"
                    onClick={(e) => { e.stopPropagation(); onRemoveClip(clip.id); }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
