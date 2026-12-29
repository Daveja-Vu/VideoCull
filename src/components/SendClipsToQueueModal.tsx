import { useEffect, useState } from 'react';
import { Scissors, FolderOpen, Play, AlertTriangle, X } from 'lucide-react';
import useStore from '../store';
import type { ProcessingDestinationMode, ProcessingEnqueueItem, Video } from '../types';
import ModalDialog from './ModalDialog';
import { formatClipTime, type ReviewClipItem } from './ReviewClipBar';
import './SendToQueueModal.css';

interface SendClipsToQueueModalProps {
  open: boolean;
  video: Video | null;
  clips: ReviewClipItem[];
  onClose: () => void;
  onSuccess?: () => void;
}

export default function SendClipsToQueueModal({
  open,
  video,
  clips,
  onClose,
  onSuccess,
}: SendClipsToQueueModalProps) {
  const profiles = useStore((s) => s.processingProfiles);
  const settings = useStore((s) => s.processingSettings);
  const refreshProcessingState = useStore((s) => s.refreshProcessingState);
  const setProcessingQueue = useStore((s) => s.setProcessingQueue);
  const setProcessingQueueMode = useStore((s) => s.setProcessingQueueMode);
  const setReviewMode = useStore((s) => s.setReviewMode);
  const directories = useStore((s) => s.directories);
  const pushToast = useStore((s) => s.pushToast);

  const [exportMode, setExportMode] = useState<'combined' | 'separate'>('combined');
  const [addClipChapters, setAddClipChapters] = useState(true);
  const [profileId, setProfileId] = useState('');
  const [destinationMode, setDestinationMode] = useState<ProcessingDestinationMode>('side_by_side');
  const [outputDir, setOutputDir] = useState('');
  const [autoStart, setAutoStart] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    void refreshProcessingState();
  }, [open, refreshProcessingState]);

  useEffect(() => {
    if (!open || !settings) return;
    setExportMode(clips.length >= 2 ? 'combined' : 'separate');
    setAddClipChapters(true);
    setProfileId((prev) => prev || settings.defaultProfileId || profiles[0]?.id || '');
    setDestinationMode(settings.destinationMode);
    setOutputDir(settings.outputDir || '');
    setAutoStart(settings.autoStartQueue);
  }, [open, settings, profiles, clips.length]);

  if (!open || !video || clips.length === 0) return null;

  const totalSecs = clips.reduce((acc, c) => acc + Math.max(0, c.endSecs - c.startSecs), 0);
  const selectedProfile = profiles.find((p) => p.id === profileId) ?? null;
  const remuxProfile = profiles.find((p) => p.processingMode === 'remux') ?? null;
  const sourceCodecLower = (video.videoCodec || '').toLowerCase();
  const isSourceModernCodec = sourceCodecLower.includes('hevc')
    || sourceCodecLower.includes('h265')
    || sourceCodecLower.includes('h.265')
    || sourceCodecLower.includes('av1');
  const showModernCodecTip = isSourceModernCodec && selectedProfile?.processingMode !== 'remux';

  const handleBrowseOutput = async () => {
    const picked = await window.electronAPI?.selectDirectory?.();
    if (picked) setOutputDir(picked);
  };

  const handleEnqueue = async (openQueueAfter: boolean) => {
    if (!window.electronAPI?.processingEnqueue || submitting) return;
    if (destinationMode === 'fixed_folder' && !outputDir.trim()) {
      pushToast({ title: 'Select an output folder first', kind: 'warning' });
      return;
    }
    setSubmitting(true);
    try {
      const rootDir = directories[0] || null;
      let items: ProcessingEnqueueItem[];

      if (exportMode === 'combined' && clips.length >= 2) {
        items = [{
          id: video.id,
          path: video.path,
          filename: video.filename,
          sizeBytes: video.sizeBytes,
          durationSecs: totalSecs,
          sourceDurationSecs: video.durationSecs,
          videoCodec: video.videoCodec,
          sourceRootDir: rootDir,
          clipLabel: 'combined',
          combinedClips: clips.map((c) => ({
            startSecs: c.startSecs,
            endSecs: c.endSecs,
            label: c.label,
          })),
          addClipChapters,
        }];
      } else {
        items = clips.map((c) => ({
          id: video.id,
          path: video.path,
          filename: video.filename,
          sizeBytes: video.sizeBytes,
          durationSecs: Math.max(0.1, c.endSecs - c.startSecs),
          sourceDurationSecs: video.durationSecs,
          videoCodec: video.videoCodec,
          sourceRootDir: rootDir,
          clipStartSecs: c.startSecs,
          clipEndSecs: c.endSecs,
          clipLabel: c.label,
          isSeparateClip: true,
        }));
      }

      const res = await window.electronAPI.processingEnqueue(items, {
        profileId: profileId || settings?.defaultProfileId,
        destinationMode,
        outputDir: destinationMode === 'fixed_folder' ? outputDir.trim() : undefined,
        autoStart,
      });
      setProcessingQueue(res.queue);
      onClose();
      onSuccess?.();
      if (openQueueAfter) {
        setReviewMode(false);
        setProcessingQueueMode(true);
      }
      pushToast({
        title: exportMode === 'combined' && clips.length >= 2
          ? `Queued ${clips.length} combined clips`
          : `Queued ${res.created.length} ${res.created.length === 1 ? 'clip' : 'clips'}`,
        detail: video.filename,
        kind: 'success',
        ...(!openQueueAfter ? {
          actionLabel: 'Open Queue',
          action: () => {
            setReviewMode(false);
            setProcessingQueueMode(true);
          },
        } : {}),
      });
    } catch (err) {
      pushToast({
        title: 'Could not queue clips',
        detail: err instanceof Error ? err.message : String(err),
        kind: 'error',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabelledBy="send-clips-modal-title"
      className="dialog-window send-queue-modal"
    >
      <div className="dialog-header">
        <h2 id="send-clips-modal-title">Send Clips to Processing Queue</h2>
        <button type="button" className="dialog-close-btn" onClick={onClose} aria-label="Close">
          <X size={16} />
        </button>
      </div>
      <div className="send-queue-body">
        <div className="send-queue-summary">
          <Scissors size={15} />
          <span>
            <strong>{clips.length}</strong> {clips.length === 1 ? 'clip' : 'clips'} from <strong>{video.filename}</strong> ({formatClipTime(totalSecs)} total)
          </span>
        </div>

        {showModernCodecTip && (
          <div className="send-queue-notice">
            <AlertTriangle size={15} />
            <div className="send-queue-notice-body">
              <span>
                This video is already encoded in <strong>{(video.videoCodec || '').toUpperCase()}</strong>. You can cut without re-encoding for instant, lossless clips.
              </span>
              {remuxProfile && (
                <div>
                  <button
                    type="button"
                    className="btn btn-outline"
                    style={{ padding: '3px 9px', fontSize: 11.5 }}
                    onClick={() => setProfileId(remuxProfile.id)}
                  >
                    Switch to {remuxProfile.name}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="send-queue-form">
          {clips.length >= 2 && (
            <label className="send-queue-field">
              <span>Export Mode</span>
              <select value={exportMode} onChange={(e) => setExportMode(e.target.value as 'combined' | 'separate')}>
                <option value="combined">Combine all {clips.length} clips into one video (stitched in order)</option>
                <option value="separate">Export as {clips.length} separate video files</option>
              </select>
            </label>
          )}

          {exportMode === 'combined' && clips.length >= 2 && (
            <label className="send-queue-checkbox">
              <input
                type="checkbox"
                checked={addClipChapters}
                onChange={(e) => setAddClipChapters(e.target.checked)}
              />
              <span>Create a chapter marker at each clip boundary</span>
            </label>
          )}

          <label className="send-queue-field">
            <span>Encoding Profile (or Lossless Cut)</span>
            <select value={profileId} onChange={(e) => setProfileId(e.target.value)}>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.toolId === 'handbrake-cli' ? 'HandBrakeCLI' : 'FFmpeg'})
                </option>
              ))}
            </select>
          </label>

          <label className="send-queue-field">
            <span>Output Location</span>
            <select
              value={destinationMode}
              onChange={(e) => setDestinationMode(e.target.value as ProcessingDestinationMode)}
            >
              <option value="side_by_side">Side-by-side with original</option>
              <option value="fixed_folder">Fixed output folder</option>
            </select>
          </label>

          {destinationMode === 'fixed_folder' && (
            <label className="send-queue-field">
              <span>Output Folder</span>
              <div className="send-queue-path-row">
                <input
                  type="text"
                  value={outputDir}
                  onChange={(e) => setOutputDir(e.target.value)}
                  placeholder="Choose output folder…"
                />
                <button type="button" className="btn btn-outline" onClick={() => void handleBrowseOutput()}>
                  <FolderOpen size={13} />
                  Browse
                </button>
              </div>
            </label>
          )}

          <label className="send-queue-checkbox">
            <input
              type="checkbox"
              checked={autoStart}
              onChange={(e) => setAutoStart(e.target.checked)}
            />
            <span>Start encoding immediately</span>
          </label>
        </div>

        <div className="send-queue-footer">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => void handleEnqueue(false)}
            disabled={submitting}
          >
            Add to Queue
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleEnqueue(true)}
            disabled={submitting}
          >
            <Play size={13} />
            {autoStart ? 'Encode & View Queue' : 'Add & View Queue'}
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}
