import { useEffect, useMemo, useRef, useState } from 'react';
import useStore from '../store';
import { formatDate, isWebRenderablePhoto } from '../utils';
import { matchesKeybind } from '../keybinds';
import type { ShootGroup, Video } from '../types';
import {
  ArrowLeft, Check, CheckSquare, Download, FolderInput, Layers, Merge, Pencil, Play, Plus, RefreshCw, Scissors, Sparkles, Square, Trash2, X,
} from 'lucide-react';
import BatchRenameModal from './BatchRenameModal';
import './ShootGroupsView.css';

interface ShootGroupsViewProps {
  onRunShootGrouping: (options?: { useAiModel?: boolean; modelId?: string; preserveManual?: boolean }) => void;
  onDownloadAndRunAi: (modelId?: string) => void;
  onSelectModel?: (modelId: string) => void;
  onRecluster: (tightness: number, preserveManual?: boolean) => void;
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
  const createShootGroup = useStore((s) => s.createShootGroup);
  const mergeShootGroups = useStore((s) => s.mergeShootGroups);
  const removePhotoFromShootGroup = useStore((s) => s.removePhotoFromShootGroup);
  const removePhotosFromShootGroups = useStore((s) => s.removePhotosFromShootGroups);
  const movePhotoToShootGroup = useStore((s) => s.movePhotoToShootGroup);
  const movePhotosToShootGroup = useStore((s) => s.movePhotosToShootGroup);
  const reviewShootGroup = useStore((s) => s.reviewShootGroup);
  const moveShootGroupToSubdirectory = useStore((s) => s.moveShootGroupToSubdirectory);
  const setVideoStatusesBatch = useStore((s) => s.setVideoStatusesBatch);
  const pushToast = useStore((s) => s.pushToast);
  const undo = useStore((s) => s.undo);

  const [movingGroupId, setMovingGroupId] = useState<string | null>(null);
  const [batchRenameShoot, setBatchRenameShoot] = useState<{ videos: Video[]; shootName: string } | null>(null);
  const [subfolderDraft, setSubfolderDraft] = useState('');
  const [busyMoveGroupId, setBusyMoveGroupId] = useState<string | null>(null);
  const [showUngrouped, setShowUngrouped] = useState(true);
  const [expandedGroupIds, setExpandedGroupIds] = useState<Record<string, boolean>>({});
  const [preserveManualOnRescan, setPreserveManualOnRescan] = useState(true);
  const [selectedPhotoIds, setSelectedPhotoIds] = useState<Set<string>>(() => new Set());
  const lastSelectedRef = useRef<{ groupId: string; photoId: string } | null>(null);
  const [dragPhotoIds, setDragPhotoIds] = useState<string[] | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null);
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

  const hasManualEdits = useMemo(
    () => resolvedGroups.some((g) => Boolean(g.isManual)),
    [resolvedGroups],
  );

  // Drop any selected IDs whose photos were deleted or removed from the session.
  useEffect(() => {
    setSelectedPhotoIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (videosById.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [videosById]);

  useEffect(() => {
    if (selectedPhotoIds.size === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
      const state = useStore.getState();
      if (state.reviewMode || state.isSettingsModalOpen || document.body.hasAttribute('data-capturing-keybind')) return;
      if (document.querySelector('.settings-overlay, .shortcuts-overlay, .drop-modal-backdrop, .command-palette-backdrop')) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        setSelectedPhotoIds(new Set());
        lastSelectedRef.current = null;
        return;
      }

      const s = state.settings;
      const ids = Array.from(selectedPhotoIds);
      const applySelectedStatus = (status: 'keep' | 'delete' | 'skipped' | 'pending', label: string) => {
        e.preventDefault();
        setVideoStatusesBatch(ids, status);
        setSelectedPhotoIds(new Set());
        lastSelectedRef.current = null;
        pushToast({
          title: `Marked ${ids.length} ${ids.length === 1 ? 'photo' : 'photos'} as ${label}`,
          kind: 'info',
          actionLabel: 'Undo',
          action: () => undo(),
        });
      };

      if (matchesKeybind(e, s.keyDelete)) { applySelectedStatus('delete', 'Delete'); return; }
      if (matchesKeybind(e, s.keyKeep)) { applySelectedStatus('keep', 'Keep'); return; }
      if (matchesKeybind(e, s.keySkip)) { applySelectedStatus('skipped', 'Skipped'); return; }
      if (matchesKeybind(e, s.keyReset)) { applySelectedStatus('pending', 'Pending'); return; }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pushToast, selectedPhotoIds, setVideoStatusesBatch, undo]);

  const togglePhotoSelection = (groupId: string, photoId: string, orderedIds: string[], shiftKey: boolean) => {
    const anchor = lastSelectedRef.current;
    setSelectedPhotoIds((prev) => {
      const next = new Set(prev);
      if (shiftKey && anchor && anchor.groupId === groupId) {
        const startIdx = orderedIds.indexOf(anchor.photoId);
        const endIdx = orderedIds.indexOf(photoId);
        if (startIdx >= 0 && endIdx >= 0) {
          const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
          for (let i = lo; i <= hi; i += 1) {
            const id = orderedIds[i];
            if (id) next.add(id);
          }
          return next;
        }
      }
      if (next.has(photoId)) next.delete(photoId);
      else next.add(photoId);
      return next;
    });
    if (!shiftKey || !anchor || anchor.groupId !== groupId) {
      lastSelectedRef.current = { groupId, photoId };
    }
  };

  const clearSelection = () => {
    setSelectedPhotoIds(new Set());
    lastSelectedRef.current = null;
  };

  const handlePhotoDragStart = (e: React.DragEvent, photoId: string) => {
    const ids = selectedPhotoIds.has(photoId) ? Array.from(selectedPhotoIds) : [photoId];
    setDragPhotoIds(ids);
    e.dataTransfer.effectAllowed = 'move';
    try {
      e.dataTransfer.setData('application/x-videocull-photos', JSON.stringify(ids));
      e.dataTransfer.setData('text/plain', ids.join(','));
    } catch {
      // ignore synthetic drag events without full dataTransfer
    }
  };

  const handlePhotoDragEnd = () => {
    setDragPhotoIds(null);
    setDragOverTarget(null);
  };

  const extractDraggedIds = (e: React.DragEvent): string[] => {
    if (dragPhotoIds && dragPhotoIds.length > 0) return dragPhotoIds;
    try {
      const raw = e.dataTransfer.getData('application/x-videocull-photos');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.filter((id): id is string => typeof id === 'string');
      }
    } catch {
      // ignore parse failure
    }
    return [];
  };

  const handleDropOnTarget = (e: React.DragEvent, targetId: string) => {
    e.preventDefault();
    e.stopPropagation();
    const ids = extractDraggedIds(e);
    setDragPhotoIds(null);
    setDragOverTarget(null);
    if (ids.length === 0) return;

    if (targetId === '__new__') {
      const defaultName = `Shoot ${resolvedGroups.length + 1}`;
      const createdId = createShootGroup(defaultName, ids);
      if (createdId) {
        clearSelection();
        pushToast({
          title: `Created "${defaultName}"`,
          detail: `Moved ${ids.length} ${ids.length === 1 ? 'photo' : 'photos'} into a new shoot set.`,
          kind: 'success',
        });
      }
      return;
    }

    if (targetId === '__ungrouped__') {
      removePhotosFromShootGroups(ids);
      clearSelection();
      return;
    }

    movePhotosToShootGroup(ids, targetId);
    clearSelection();
  };

  const handleSplitSelectedToNewShoot = () => {
    const ids = Array.from(selectedPhotoIds);
    if (ids.length === 0) return;
    const defaultName = `Shoot ${resolvedGroups.length + 1}`;
    const createdId = createShootGroup(defaultName, ids);
    if (createdId) {
      clearSelection();
      pushToast({
        title: `Created "${defaultName}"`,
        detail: `Split ${ids.length} ${ids.length === 1 ? 'photo' : 'photos'} into a new shoot set.`,
        kind: 'success',
      });
    }
  };

  const handleMoveSelectedToShoot = (targetGroupId: string) => {
    const ids = Array.from(selectedPhotoIds);
    if (ids.length === 0 || !targetGroupId) return;
    movePhotosToShootGroup(ids, targetGroupId);
    clearSelection();
  };

  const handleUngroupSelected = () => {
    const ids = Array.from(selectedPhotoIds);
    if (ids.length === 0) return;
    removePhotosFromShootGroups(ids);
    clearSelection();
  };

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
          <label className="shoot-tightness-control" title="Adjust grouping strictness without re-analyzing photos">
            <span className="shoot-tightness-label">Broad</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={Math.round(tightness * 100)}
              disabled={isGrouping}
              onChange={(e) => onRecluster(Number(e.target.value) / 100, preserveManualOnRescan)}
              aria-label="Shoot grouping strictness"
            />
            <span className="shoot-tightness-label">Strict</span>
            <span className="shoot-tightness-value">{Math.round(tightness * 100)}%</span>
          </label>
          {hasManualEdits && (
            <label
              className="shoot-preserve-manual-toggle"
              title="When checked, Re-scan and Strictness keep your manually created or edited shoots intact. Uncheck to re-cluster everything from scratch."
            >
              <input
                type="checkbox"
                checked={preserveManualOnRescan}
                onChange={(e) => setPreserveManualOnRescan(e.target.checked)}
              />
              <span>Keep manual edits</span>
            </label>
          )}
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={isGrouping}
            onClick={() => onRunShootGrouping({ preserveManual: preserveManualOnRescan })}
            title={hasManualEdits && !preserveManualOnRescan
              ? 'Re-analyze all photos from scratch (overwrites manual shoot edits)'
              : 'Re-analyze photos and refresh shoot sets'}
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
        {dragPhotoIds && dragPhotoIds.length > 0 && (
          <div
            className={`shoot-new-dropzone ${dragOverTarget === '__new__' ? 'is-drag-over' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (dragOverTarget !== '__new__') setDragOverTarget('__new__');
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragOverTarget((cur) => (cur === '__new__' ? null : cur));
              }
            }}
            onDrop={(e) => handleDropOnTarget(e, '__new__')}
          >
            <Plus size={15} />
            <span>
              Drop {dragPhotoIds.length === 1 ? 'photo' : `${dragPhotoIds.length} photos`} here to create a new shoot set
            </span>
          </div>
        )}

        {!isGrouping && resolvedGroups.length === 0 && (
          shootGroups.length === 0 && shootUngroupedIds.length === 0 ? (
            <div className="shoot-groups-empty">
              <Layers size={32} />
              <p><strong>Group photos into shoots</strong></p>
              <p className="shoot-groups-empty-hint">
                Cluster photos from the same shoot or event using offline AI visual similarity and optional EXIF timestamps.
              </p>
              <button
                type="button"
                className="btn btn-primary"
                style={{ marginTop: 8 }}
                onClick={() => onRunShootGrouping()}
              >
                <Layers size={14} />
                Group into Shoots
              </button>
            </div>
          ) : (
            <div className="shoot-groups-empty">
              <Layers size={28} />
              <p>No multi-photo shoot sets matched at the current strictness.</p>
              <p className="shoot-groups-empty-hint">
                Try sliding <strong>Strictness</strong> toward <strong>Broad</strong>, or download an offline AI Vision model for stronger visual matching.
              </p>
            </div>
          )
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
            <section
              key={group.id}
              className={`shoot-group-card ${dragOverTarget === group.id ? 'is-drag-over' : ''}`}
              onDragOver={(e) => {
                if (!dragPhotoIds) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOverTarget !== group.id) setDragOverTarget(group.id);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDragOverTarget((cur) => (cur === group.id ? null : cur));
                }
              }}
              onDrop={(e) => handleDropOnTarget(e, group.id)}
            >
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
                  <span className="shoot-meta-pill">{group.photos.length} {group.photos.length === 1 ? 'photo' : 'photos'}</span>
                  {group.isManual ? (
                    <span className="shoot-meta-pill shoot-meta-pill-manual" title="Manually created or edited shoot">Manual</span>
                  ) : (
                    <span className="shoot-meta-pill">{group.avgSimilarity}% match</span>
                  )}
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
                    className="btn btn-outline btn-sm"
                    onClick={() => {
                      const online = group.photos.filter((p) => !p.offline);
                      if (online.length > 0) {
                        setBatchRenameShoot({
                          videos: online,
                          shootName: group.name.trim() || `Shoot ${groupIndex + 1}`,
                        });
                      }
                    }}
                    title="Batch rename all photos in this shoot"
                  >
                    <Pencil size={13} />
                    Rename Files…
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
                {(() => {
                  const visiblePhotos = expandedGroupIds[group.id] ? group.photos : group.photos.slice(0, INITIAL_VISIBLE_PHOTOS);
                  const orderedIds = group.photos.map((p) => p.id);
                  return visiblePhotos.map((photo) => {
                    const thumbSrc = getPhotoThumbSrc(photo);
                    const isSelected = selectedPhotoIds.has(photo.id);
                    return (
                      <div
                        key={photo.id}
                        className={`shoot-photo-tile status-${photo.status} ${isSelected ? 'is-selected' : ''} ${selectedPhotoIds.size > 0 ? 'selection-active' : ''}`}
                        draggable
                        onDragStart={(e) => handlePhotoDragStart(e, photo.id)}
                        onDragEnd={handlePhotoDragEnd}
                      >
                        <button
                          type="button"
                          className="shoot-photo-thumb-btn"
                          onClick={(e) => {
                            if (e.shiftKey) {
                              togglePhotoSelection(group.id, photo.id, orderedIds, true);
                              return;
                            }
                            reviewShootGroup(group.id, photo.id);
                          }}
                          title={`Review ${photo.filename} (drag to move, Shift+click or checkbox to select)`}
                        >
                          {thumbSrc ? (
                            <img src={thumbSrc} alt={photo.filename} loading="lazy" draggable={false} />
                          ) : (
                            <span className="shoot-photo-placeholder">No preview</span>
                          )}
                        </button>
                        <button
                          type="button"
                          className={`shoot-photo-select-btn ${isSelected ? 'is-selected' : ''}`}
                          title={isSelected ? `Deselect ${photo.filename}` : `Select ${photo.filename} (Shift+click for range)`}
                          aria-label={isSelected ? `Deselect ${photo.filename}` : `Select ${photo.filename}`}
                          aria-pressed={isSelected}
                          onClick={(e) => {
                            e.stopPropagation();
                            togglePhotoSelection(group.id, photo.id, orderedIds, e.shiftKey);
                          }}
                        >
                          {isSelected ? <CheckSquare size={14} /> : <Square size={14} />}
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
                  });
                })()}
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

        {(ungroupedPhotos.length > 0 || (dragPhotoIds && dragPhotoIds.length > 0)) && (
          <section
            className={`shoot-group-card shoot-ungrouped-card ${dragOverTarget === '__ungrouped__' ? 'is-drag-over' : ''}`}
            onDragOver={(e) => {
              if (!dragPhotoIds) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (dragOverTarget !== '__ungrouped__') setDragOverTarget('__ungrouped__');
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragOverTarget((cur) => (cur === '__ungrouped__' ? null : cur));
              }
            }}
            onDrop={(e) => handleDropOnTarget(e, '__ungrouped__')}
          >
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
                {ungroupedPhotos.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={() => reviewShootGroup('__ungrouped__')}
                  >
                    <Play size={13} />
                    Review Ungrouped
                  </button>
                )}
              </div>
            </div>
            {showUngrouped && ungroupedPhotos.length > 0 && (
              <div className="shoot-photo-strip">
                {(() => {
                  const orderedIds = ungroupedPhotos.map((p) => p.id);
                  return ungroupedPhotos.map((photo) => {
                    const thumbSrc = getPhotoThumbSrc(photo);
                    const isSelected = selectedPhotoIds.has(photo.id);
                    return (
                      <div
                        key={photo.id}
                        className={`shoot-photo-tile status-${photo.status} ${isSelected ? 'is-selected' : ''} ${selectedPhotoIds.size > 0 ? 'selection-active' : ''}`}
                        draggable
                        onDragStart={(e) => handlePhotoDragStart(e, photo.id)}
                        onDragEnd={handlePhotoDragEnd}
                      >
                        <button
                          type="button"
                          className="shoot-photo-thumb-btn"
                          onClick={(e) => {
                            if (e.shiftKey) {
                              togglePhotoSelection('__ungrouped__', photo.id, orderedIds, true);
                              return;
                            }
                            reviewShootGroup('__ungrouped__', photo.id);
                          }}
                          title={`Review ${photo.filename} (drag into a shoot, Shift+click or checkbox to select)`}
                        >
                          {thumbSrc ? (
                            <img src={thumbSrc} alt={photo.filename} loading="lazy" draggable={false} />
                          ) : (
                            <span className="shoot-photo-placeholder">No preview</span>
                          )}
                        </button>
                        <button
                          type="button"
                          className={`shoot-photo-select-btn ${isSelected ? 'is-selected' : ''}`}
                          title={isSelected ? `Deselect ${photo.filename}` : `Select ${photo.filename} (Shift+click for range)`}
                          aria-label={isSelected ? `Deselect ${photo.filename}` : `Select ${photo.filename}`}
                          aria-pressed={isSelected}
                          onClick={(e) => {
                            e.stopPropagation();
                            togglePhotoSelection('__ungrouped__', photo.id, orderedIds, e.shiftKey);
                          }}
                        >
                          {isSelected ? <CheckSquare size={14} /> : <Square size={14} />}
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
                  });
                })()}
              </div>
            )}
          </section>
        )}
      </div>

      {selectedPhotoIds.size > 0 && (
        <div className="shoot-selection-bar" role="region" aria-label="Selected shoot photos actions">
          <span className="shoot-selection-count">
            {selectedPhotoIds.size} {selectedPhotoIds.size === 1 ? 'photo' : 'photos'} selected
          </span>
          <div className="shoot-selection-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handleSplitSelectedToNewShoot}
              title="Create a new shoot set containing the selected photos"
            >
              <Scissors size={13} />
              Split into New Shoot
            </button>
            {resolvedGroups.length > 0 && (
              <select
                className="shoot-merge-select"
                value=""
                aria-label="Move selected photos to an existing shoot"
                onChange={(e) => {
                  if (e.target.value) handleMoveSelectedToShoot(e.target.value);
                }}
              >
                <option value="">Move to shoot...</option>
                {resolvedGroups.map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.name} ({group.photos.length})
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              className="btn btn-outline btn-danger-outline btn-sm"
              onClick={() => {
                const ids = Array.from(selectedPhotoIds);
                setVideoStatusesBatch(ids, 'delete');
                clearSelection();
                pushToast({
                  title: `Marked ${ids.length} ${ids.length === 1 ? 'photo' : 'photos'} as Delete`,
                  kind: 'info',
                  actionLabel: 'Undo',
                  action: () => undo(),
                });
              }}
              title="Mark selected photos for deletion (D)"
            >
              <Trash2 size={13} />
              Delete
            </button>
            <button
              type="button"
              className="btn btn-outline btn-sm"
              onClick={handleUngroupSelected}
              title="Remove selected photos from their shoot sets"
            >
              Ungroup
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={clearSelection}
              title="Clear selection (Esc)"
            >
              Clear
            </button>
          </div>
        </div>
      )}
      {batchRenameShoot && (
        <BatchRenameModal
          videos={batchRenameShoot.videos}
          shootName={batchRenameShoot.shootName}
          onClose={() => setBatchRenameShoot(null)}
        />
      )}
    </div>
  );
}
