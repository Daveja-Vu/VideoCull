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
  X,
} from 'lucide-react';
import './ReviewClipBar.css';

export interface ReviewClipItem {
  id: string;
  startSecs: number;
  endSecs: number;
  label: string;
}

export type ClipPreviewMode =
  | null
  | { type: 'single'; clipId: string }
  | { type: 'combined'; clipIndex: number };

interface ReviewClipBarProps {
  clips: ReviewClipItem[];
  pendingInSecs: number | null;
  currentTime: number;
  durationSecs: number;
  bookmarks: number[];
  previewMode: ClipPreviewMode;
  selectedClipId: string | null;
  onSetIn: () => void;
  onSetOut: () => void;
  onClearPendingIn: () => void;
  onSelectClip: (clipId: string) => void;
  onSeekTo: (secs: number) => void;
  onUpdateClip: (clipId: string, patch: Partial<Pick<ReviewClipItem, 'startSecs' | 'endSecs' | 'label'>>) => void;
  onRemoveClip: (clipId: string) => void;
  onMoveClip: (clipId: string, dir: 'up' | 'down') => void;
  onInvertRanges: () => void;
  onImportBookmarks: () => void;
  onClearAll: () => void;
  onPlayClip: (clip: ReviewClipItem) => void;
  onTogglePreviewCombined: () => void;
  onSendToQueue: () => void;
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

const CLIP_PALETTE = [
  '#2dd4bf', // teal
  '#fbbf24', // amber
  '#f472b6', // pink
  '#38bdf8', // sky
  '#fb923c', // orange
  '#34d399', // emerald
  '#f87171', // coral
  '#a78bfa', // violet
] as const;

function clipColorForIndex(index: number): string {
  return CLIP_PALETTE[index % CLIP_PALETTE.length]!;
}

export default function ReviewClipBar({
  clips,
  pendingInSecs,
  currentTime,
  durationSecs,
  bookmarks,
  previewMode,
  selectedClipId,
  onSetIn,
  onSetOut,
  onClearPendingIn,
  onSelectClip,
  onSeekTo,
  onUpdateClip,
  onRemoveClip,
  onMoveClip,
  onInvertRanges,
  onImportBookmarks,
  onClearAll,
  onPlayClip,
  onTogglePreviewCombined,
  onSendToQueue,
  onClose,
}: ReviewClipBarProps) {
  const safeDur = durationSecs > 0 ? durationSecs : 1;
  const totalClipSecs = clips.reduce((acc, c) => acc + Math.max(0, c.endSecs - c.startSecs), 0);
  const isCombinedPreview = previewMode?.type === 'combined';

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
            className={`review-clip-btn ${pendingInSecs !== null ? 'is-active' : ''}`}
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
          const color = clipColorForIndex(index);
          return (
            <div
              key={clip.id}
              className={`review-clip-segment${isSelected ? ' is-selected' : ''}${isPlayingThis ? ' is-playing' : ''}`}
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

        {pendingInSecs !== null && (
          <div
            className="review-clip-in-marker"
            style={{ left: `${Math.min(100, (pendingInSecs / safeDur) * 100)}%` }}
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
          Press <kbd>I</kbd> to set an In point, scrub forward, and press <kbd>O</kbd> to add a clip range.
        </div>
      ) : (
        <div className="review-clip-list">
          {clips.map((clip, idx) => {
            const isSelected = clip.id === selectedClipId;
            const isPlayingThis = (previewMode?.type === 'single' && previewMode.clipId === clip.id)
              || (previewMode?.type === 'combined' && previewMode.clipIndex === idx);
            return (
              <div
                key={clip.id}
                className={`review-clip-row${isSelected ? ' is-selected' : ''}${isPlayingThis ? ' is-playing' : ''}`}
                onClick={() => onSelectClip(clip.id)}
              >
                <span
                  className="review-clip-index"
                  style={{ '--clip-color': clipColorForIndex(idx) } as React.CSSProperties}
                >
                  <span className="review-clip-color-dot" />
                  {idx + 1}
                </span>
                <input
                  type="text"
                  className="review-clip-label-input"
                  value={clip.label}
                  onChange={(e) => onUpdateClip(clip.id, { label: e.target.value })}
                  onClick={(e) => e.stopPropagation()}
                  aria-label={`Clip ${idx + 1} label`}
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
