import { useMemo, useState } from 'react';
import useStore from '../store';
import { formatDate, isWebRenderablePhoto } from '../utils';
import type { ShootGroup, Video } from '../types';
import {
  ArrowLeft, Check, Download, FolderInput, Layers, Merge, Play, RefreshCw, Sparkles, Trash2, X,
} from 'lucide-react';
import './ShootGroupsView.css';

interface ShootGroupsViewProps {
  onRunShootGrouping: (options?: { useAiModel?: boolean; modelId?: string }) => void;
  onDownloadAndRunAi: (modelId?: string) => void;
  onSelectModel?: (modelId: string) => void;
  onRecluster: (tightness: number) => void;
  onCancelShootGrouping: () => void;
}

function getPhotoThumbSrc(photo: Video): string {
  if (photo.thumbnails?.[0]) {
    return `thumb://local/${encodeURIComponent(photo.thumbnails[0])}`;
  }
  if (isWebRenderablePhoto(photo.path)) {
    return `video://local/${encodeURIComponent(photo.path)}`;
  }
  return '';
}

function getParentFolder(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx > 0 ? filePath.slice(0, idx) : '';
}

function formatDateSpan(range: ShootGroup['dateRange']): string | null {
  if (!range) return null;
  const startLabel = formatDate(range.start);
  const endLabel = formatDate(range.end);
  return startLabel === endLabel ? startLabel : `${startLabel} – ${endLabel}`;
}

export default function ShootGroupsView({
  onRunShootGrouping,
  onDownloadAndRunAi,
  onSelectModel,
  onRecluster,
  onCancelShootGrouping,
}: ShootGroupsViewProps) {
  const videos = useStore((s) => s.videos);
  const shootGroups = useStore((s) => s.shootGroups);
  const shootUngroupedIds = useStore((s) => s.shootUngroupedIds);
  const tightness = useStore((s) => s.shootGroupingTightness);
  const usedAiModel = useStore((s) => s.shootGroupingUsedAiModel);
  const activeModelId = useStore((s) => s.shootActiveModelId);
  const modelAvailable = useStore((s) => s.shootModelAvailable);
  const shootModels = useStore((s) => s.shootModels);
  const useGpuAcceleration = useStore((s) => Boolean(s.settings.shootGrouping?.useGpuAcceleration));
  const isGrouping = useStore((s) => s.isGroupingShoots);
  const progress = useStore((s) => s.shootGroupingProgress);
  const setShootGroupsMode = useStore((s) => s.setShootGroupsMode);
  const renameShootGroup = useStore((s) => s.renameShootGroup);
  const mergeShootGroups = useStore((s) => s.mergeShootGroups);
  const removePhotoFromShootGroup = useStore((s) => s.removePhotoFromShootGroup);
  const movePhotoToShootGroup = useStore((s) => s.movePhotoToShootGroup);
  const reviewShootGroup = useStore((s) => s.reviewShootGroup);
  const moveShootGroupToSubdirectory = useStore((s) => s.moveShootGroupToSubdirectory);
  const setVideoStatusesBatch = useStore((s) => s.setVideoStatusesBatch);
  const pushToast = useStore((s) => s.pushToast);
  const undo = useStore((s) => s.undo);

  const [movingGroupId, setMovingGroupId] = useState<string | null>(null);
  const [subfolderDraft, setSubfolderDraft] = useState('');
  const [busyMoveGroupId, setBusyMoveGroupId] = useState<string | null>(null);
  const [showUngrouped, setShowUngrouped] = useState(true);
  const [expandedGroupIds, setExpandedGroupIds] = useState<Record<string, boolean>>({});
  const INITIAL_VISIBLE_PHOTOS = 12;

  const videosById = useMemo(() => new Map(videos.map((v) => [v.id, v])), [videos]);

  const resolvedGroups = useMemo(
    () => shootGroups
      .map((group) => ({
        ...group,
        photos: group.photoIds
          .map((id) => videosById.get(id))
          .filter((v): v is Video => Boolean(v)),
      }))
      .filter((group) => group.photos.length > 0),
    [shootGroups, videosById],
  );

  const ungroupedPhotos = useMemo(
    () => shootUngroupedIds
      .map((id) => videosById.get(id))
      .filter((v): v is Video => Boolean(v)),
    [shootUngroupedIds, videosById],
  );

  const groupedPhotoCount = useMemo(
    () => resolvedGroups.reduce((sum, g) => sum + g.photos.length, 0),
    [resolvedGroups],
  );

  const openMovePrompt = (group: ShootGroup) => {
    setMovingGroupId(group.id);
    setSubfolderDraft(group.suggestedFolderName || group.name);
  };

  const confirmMoveGroup = async (groupId: string) => {
    const trimmed = subfolderDraft.trim();
    if (!trimmed) return;
    setBusyMoveGroupId(groupId);
    try {
      const ok = await moveShootGroupToSubdirectory(groupId, trimmed);
      if (ok) {
        setMovingGroupId(null);
        setSubfolderDraft('');
      }
    } finally {
      setBusyMoveGroupId(null);
    }
  };

  const progressPct = progress
    ? (typeof progress.percent === 'number'
      ? progress.percent
      : progress.total > 0 ? Math.round((progress.current / progress.total) * 100) : 0)
    : 0;

  return (
    <div className="shoot-groups-view">
      <header className="shoot-groups-header">
        <div className="shoot-groups-header-left">
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={() => setShootGroupsMode(false)}
          >
            <ArrowLeft size={14} />
            Back to Grid
          </button>
          <div className="shoot-groups-title-wrap">
            <h2 className="shoot-groups-title">
              <Layers size={16} />
              Photo Shoot Sets
            </h2>
            <span className="shoot-groups-summary">
              {resolvedGroups.length} {resolvedGroups.length === 1 ? 'set' : 'sets'} · {groupedPhotoCount} grouped · {ungroupedPhotos.length} ungrouped
            </span>
          </div>
          {shootModels.length > 0 && onSelectModel ? (
            <label className="shoot-model-picker-wrap" title="Choose vision model (models download on demand and cache embeddings separately)">
              <Sparkles size={12} className={(usedAiModel || (isGrouping && activeModelId !== 'color-exif-v1')) ? 'shoot-model-icon-ai' : ''} />
              <select
                className="shoot-model-picker"
                aria-label="Shoot grouping vision model"
                value={shootModels.some((m) => m.modelId === activeModelId) ? activeModelId : 'color-exif-v1'}
                disabled={isGrouping}
                onChange={(e) => onSelectModel(e.target.value)}
              >
                {shootModels.map((model) => (
                  <option key={model.modelId} value={model.modelId}>
                    {model.label || model.modelId}{' '}
                    {model.available
                      ? (useGpuAcceleration ? '✓ FP16 GPU' : '✓')
                      : `(~${model.expectedSizeMb} MB${useGpuAcceleration ? ' FP16' : ''})`}
                  </option>
                ))}
                <option value="color-exif-v1">Color &amp; EXIF only (No AI)</option>
              </select>
            </label>
          ) : (
            <span className={`shoot-engine-badge ${usedAiModel ? 'is-ai' : ''}`}>
              <Sparkles size={12} />
              {usedAiModel ? (useGpuAcceleration ? 'AI Vision (GPU · FP16)' : 'AI Vision (CPU · INT8)') : 'Color & EXIF'}
            </span>
          )}
        </div>

        <div className="shoot-groups-header-right">
          <label className="shoot-tightness-control" title="Adjust grouping sensitivity without re-analyzing photos">
            <span className="shoot-tightness-label">Loose</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={Math.round(tightness * 100)}
              disabled={isGrouping}
              onChange={(e) => onRecluster(Number(e.target.value) / 100)}
              aria-label="Shoot grouping tightness"
            />
            <span className="shoot-tightness-label">Strict</span>
          </label>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={isGrouping}
            onClick={() => onRunShootGrouping()}
            title="Re-analyze photos and refresh shoot sets"
          >
            <RefreshCw size={13} />
            Re-scan
          </button>
        </div>
      </header>

      {!modelAvailable && !isGrouping && (
        <div className="shoot-model-banner">
          <div className="shoot-model-banner-text">
            <Sparkles size={15} />
            <span>
              <strong>Upgrade to AI Vision grouping:</strong> Download the offline DINOv2 model (~22 MB) for significantly better shoot clustering when photos have no EXIF metadata.
            </span>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => onDownloadAndRunAi('siglip2-base-384-q8')}
          >
            <Download size={13} />
            Download SigLIP 2 Base (~91 MB)
          </button>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={() => onDownloadAndRunAi('dinov2-small-q8')}
          >
            <Download size={13} />
            Fast DINOv2 Small (~22 MB)
          </button>
        </div>
      )}

      {isGrouping && (
        <div className="shoot-progress-banner">
          <div className="shoot-progress-info">
            <span>{progress?.message || 'Grouping photos into shoots...'}</span>
            {progress && progress.total > 0 && (
              <span className="shoot-progress-count">
                {progress.phase === 'downloading' ? `${progressPct}%` : `${progress.current} / ${progress.total}`}
              </span>
            )}
          </div>
          <div className="shoot-progress-bar-row">
            <div className="shoot-progress-track">
              <div className="shoot-progress-fill" style={{ width: `${Math.max(4, progressPct)}%` }} />
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onCancelShootGrouping}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="shoot-groups-body">
        {!isGrouping && resolvedGroups.length === 0 && (
          <div className="shoot-groups-empty">
            <Layers size={28} />
            <p>No multi-photo shoot sets matched at the current tightness.</p>
            <p className="shoot-groups-empty-hint">
              Try sliding <strong>Tightness</strong> toward <strong>Loose</strong>, or download the offline AI Vision model for stronger visual matching.
            </p>
          </div>
        )}

        {resolvedGroups.map((group, groupIndex) => {
          const keepCount = group.photos.filter((p) => p.status === 'keep').length;
          const deleteCount = group.photos.filter((p) => p.status === 'delete').length;
          const allMarkedDelete = group.photos.length > 0 && deleteCount === group.photos.length;
          const dateSpan = formatDateSpan(group.dateRange);
          const parentDir = group.photos[0] ? getParentFolder(group.photos[0].path) : '';
          const isMoving = movingGroupId === group.id;
          const isBusyMoving = busyMoveGroupId === group.id;

          return (
            <section key={group.id} className="shoot-group-card">
              <div className="shoot-group-card-header">
                <div className="shoot-group-meta">
                  <input
                    type="text"
                    className="shoot-group-name-input"
                    value={group.name}
                    onChange={(e) => renameShootGroup(group.id, e.target.value)}
                    onBlur={(e) => {
                      const trimmed = e.target.value.trim();
                      renameShootGroup(group.id, trimmed || `Shoot ${groupIndex + 1}`);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.currentTarget.blur();
                    }}
                    aria-label={`Shoot set name for ${group.name || `Shoot ${groupIndex + 1}`}`}
                  />
                  <span className="shoot-meta-pill">{group.photos.length} photos</span>
                  <span className="shoot-meta-pill">{group.avgSimilarity}% match</span>
                  {dateSpan && <span className="shoot-meta-pill">{dateSpan}</span>}
                  {(keepCount > 0 || deleteCount > 0) && (
                    <span className="shoot-meta-pill">
                      {keepCount > 0 ? `${keepCount} keep` : ''}{keepCount > 0 && deleteCount > 0 ? ' · ' : ''}{deleteCount > 0 ? `${deleteCount} delete` : ''}
                    </span>
                  )}
                </div>

                <div className="shoot-group-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => reviewShootGroup(group.id)}
                  >
                    <Play size={13} />
                    Review Set
                  </button>
                  {resolvedGroups.length > 1 && (
                    <select
                      className="shoot-merge-select"
                      value=""
                      aria-label={`Merge ${group.name} into another set`}
                      onChange={(e) => {
                        if (e.target.value) mergeShootGroups(group.id, e.target.value);
                      }}
                    >
                      <option value="">Merge into...</option>
                      {resolvedGroups
                        .filter((other) => other.id !== group.id)
                        .map((other) => (
                          <option key={other.id} value={other.id}>
                            {other.name} ({other.photos.length})
                          </option>
                        ))}
                    </select>
                  )}
                  <button
                    type="button"
                    className={`btn btn-outline btn-sm ${isMoving ? 'btn-toggle-active' : ''}`}
                    onClick={() => (isMoving ? setMovingGroupId(null) : openMovePrompt(group))}
                    title="Move all photos in this shoot into a new subdirectory"
                  >
                    <FolderInput size={13} />
                    Move to Subfolder
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${allMarkedDelete ? 'btn-outline btn-toggle-active' : 'btn-danger-outline btn-outline'}`}
                    onClick={() => {
                      const ids = group.photos.map((p) => p.id);
                      const nextStatus = allMarkedDelete ? 'pending' : 'delete';
                      setVideoStatusesBatch(ids, nextStatus);
                      pushToast({
                        title: allMarkedDelete
                          ? `Cleared Delete mark on ${ids.length} photos`
                          : `Marked ${ids.length} photos in "${group.name.trim() || `Shoot ${groupIndex + 1}`}" for deletion`,
                        detail: allMarkedDelete ? 'Status returned to Pending.' : 'Files are not deleted until you confirm Delete Marked.',
                        kind: 'info',
                        actionLabel: 'Undo',
                        action: () => undo(),
                      });
                    }}
                    title={allMarkedDelete ? 'Clear Delete mark on all photos in this shoot' : 'Mark all photos in this shoot for deletion (can be undone)'}
                  >
                    <Trash2 size={13} />
                    {allMarkedDelete ? 'Unmark Delete' : 'Mark Delete'}
                  </button>
                </div>
              </div>

              {isMoving && (
                <div className="shoot-move-bar">
                  <div className="shoot-move-bar-fields">
                    <label className="shoot-move-label">
                      Subfolder name:
                      <input
                        type="text"
                        className="shoot-move-input"
                        value={subfolderDraft}
                        onChange={(e) => setSubfolderDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void confirmMoveGroup(group.id);
                          if (e.key === 'Escape') setMovingGroupId(null);
                        }}
                        placeholder="e.g. Shoot_01"
                        autoFocus
                      />
                    </label>
                    {parentDir && subfolderDraft.trim() && (
                      <span className="shoot-move-preview" title={`${parentDir}/${subfolderDraft.trim()}`}>
                        Destination: {parentDir.split(/[/\\]/).slice(-1)[0]}/{subfolderDraft.trim()}
                      </span>
                    )}
                  </div>
                  <div className="shoot-move-bar-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={!subfolderDraft.trim() || isBusyMoving}
                      onClick={() => void confirmMoveGroup(group.id)}
                    >
                      <Check size={13} />
                      {isBusyMoving ? 'Moving...' : `Move ${group.photos.length} Photos`}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={isBusyMoving}
                      onClick={() => setMovingGroupId(null)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              <div className="shoot-photo-strip">
                {(expandedGroupIds[group.id] ? group.photos : group.photos.slice(0, INITIAL_VISIBLE_PHOTOS)).map((photo) => {
                  const thumbSrc = getPhotoThumbSrc(photo);
                  return (
                    <div key={photo.id} className={`shoot-photo-tile status-${photo.status}`}>
                      <button
                        type="button"
                        className="shoot-photo-thumb-btn"
                        onClick={() => reviewShootGroup(group.id, photo.id)}
                        title={`Review ${photo.filename}`}
                      >
                        {thumbSrc ? (
                          <img src={thumbSrc} alt={photo.filename} loading="lazy" />
                        ) : (
                          <span className="shoot-photo-placeholder">No preview</span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="shoot-photo-remove-btn"
                        title="Remove photo from this shoot set"
                        aria-label={`Remove ${photo.filename} from ${group.name}`}
                        onClick={() => removePhotoFromShootGroup(group.id, photo.id)}
                      >
                        <X size={11} />
                      </button>
                      <div className="shoot-photo-caption" title={photo.filename}>
                        <span className="shoot-photo-name">{photo.filename}</span>
                        {resolvedGroups.length > 1 && (
                          <select
                            className="shoot-photo-reassign"
                            value=""
                            aria-label={`Move ${photo.filename} to another set`}
                            onChange={(e) => {
                              if (e.target.value) movePhotoToShootGroup(photo.id, e.target.value);
                            }}
                          >
                            <option value="">Move...</option>
                            {resolvedGroups
                              .filter((other) => other.id !== group.id)
                              .map((other) => (
                                <option key={other.id} value={other.id}>{other.name}</option>
                              ))}
                          </select>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {group.photos.length > INITIAL_VISIBLE_PHOTOS && (
                <div className="shoot-group-more-row">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setExpandedGroupIds((prev) => ({ ...prev, [group.id]: !prev[group.id] }))}
                  >
                    {expandedGroupIds[group.id]
                      ? 'Show fewer'
                      : `Show all ${group.photos.length} photos (+${group.photos.length - INITIAL_VISIBLE_PHOTOS} more)`}
                  </button>
                </div>
              )}
            </section>
          );
        })}

        {ungroupedPhotos.length > 0 && (
          <section className="shoot-group-card shoot-ungrouped-card">
            <div className="shoot-group-card-header">
              <div className="shoot-group-meta">
                <button
                  type="button"
                  className="shoot-ungrouped-toggle"
                  onClick={() => setShowUngrouped((v) => !v)}
                >
                  <Merge size={14} />
                  <span>Ungrouped / Singles</span>
                  <span className="shoot-meta-pill">{ungroupedPhotos.length} photos</span>
                </button>
              </div>
              <div className="shoot-group-actions">
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={() => reviewShootGroup('__ungrouped__')}
                >
                  <Play size={13} />
                  Review Ungrouped
                </button>
              </div>
            </div>
            {showUngrouped && (
              <div className="shoot-photo-strip">
                {ungroupedPhotos.map((photo) => {
                  const thumbSrc = getPhotoThumbSrc(photo);
                  return (
                    <div key={photo.id} className={`shoot-photo-tile status-${photo.status}`}>
                      <button
                        type="button"
                        className="shoot-photo-thumb-btn"
                        onClick={() => reviewShootGroup('__ungrouped__', photo.id)}
                        title={`Review ${photo.filename}`}
                      >
                        {thumbSrc ? (
                          <img src={thumbSrc} alt={photo.filename} loading="lazy" />
                        ) : (
                          <span className="shoot-photo-placeholder">No preview</span>
                        )}
                      </button>
                      <div className="shoot-photo-caption" title={photo.filename}>
                        <span className="shoot-photo-name">{photo.filename}</span>
                        {resolvedGroups.length > 0 && (
                          <select
                            className="shoot-photo-reassign"
                            value=""
                            aria-label={`Assign ${photo.filename} to a shoot set`}
                            onChange={(e) => {
                              if (e.target.value) movePhotoToShootGroup(photo.id, e.target.value);
                            }}
                          >
                            <option value="">Add to...</option>
                            {resolvedGroups.map((group) => (
                              <option key={group.id} value={group.id}>{group.name}</option>
                            ))}
                          </select>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
