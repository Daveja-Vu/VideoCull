import { useEffect, useMemo, useState } from 'react';
import { Film, FolderOpen, AlertTriangle, Info, Play, Settings as SettingsIcon, X, FlaskConical } from 'lucide-react';
import useStore from '../store';
import type { ProcessingDestinationMode, ProcessingJob } from '../types';
import { isPhotoPath, formatSize } from '../utils';
import ModalDialog from './ModalDialog';
import './SendToQueueModal.css';

interface SendToQueueModalProps {
  onOpenProcessingSettings: () => void;
}

export function normalizeQueuePath(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Returns normalized source paths of full-video jobs that are currently active
 * (queued, running, paused) or completed without having been discarded.
 * Clip jobs, 10s sample jobs, failed/cancelled jobs, and discarded outputs are excluded.
 */
export function getQueuedSourcePaths(jobs: ProcessingJob[] | null | undefined): Set<string> {
  const paths = new Set<string>();
  if (!Array.isArray(jobs)) return paths;
  for (const job of jobs) {
    if (!job?.sourcePath) continue;
    const isClipOrSample = job.clipEndSecs != null
      || (Array.isArray(job.combinedClips) && job.combinedClips.length > 0)
      || job.sampleDurationSec != null;
    if (isClipOrSample) continue;
    const isActiveOrKept = job.status === 'queued'
      || job.status === 'running'
      || job.status === 'paused'
      || (job.status === 'completed' && job.resolution !== 'discarded_encoded');
    if (isActiveOrKept) {
      paths.add(normalizeQueuePath(job.sourcePath));
    }
  }
  return paths;
}

function isModernCodec(codec: string | null | undefined): boolean {
  if (!codec) return false;
  const c = codec.toLowerCase();
  return c.includes('hevc') || c.includes('h265') || c.includes('h.265') || c.includes('av1');
}

export default function SendToQueueModal({ onOpenProcessingSettings }: SendToQueueModalProps) {
  const sendToQueueVideos = useStore((s) => s.sendToQueueVideos);
  const closeModal = useStore((s) => s.closeSendToQueueModal);
  const profiles = useStore((s) => s.processingProfiles);
  const settings = useStore((s) => s.processingSettings);
  const processingQueue = useStore((s) => s.processingQueue);
  const refreshProcessingState = useStore((s) => s.refreshProcessingState);
  const setProcessingQueue = useStore((s) => s.setProcessingQueue);
  const setProcessingQueueMode = useStore((s) => s.setProcessingQueueMode);
  const openCompare = useStore((s) => s.openCompare);
  const directories = useStore((s) => s.directories);
  const pushToast = useStore((s) => s.pushToast);

  const [profileId, setProfileId] = useState<string>('');
  const [destinationMode, setDestinationMode] = useState<ProcessingDestinationMode>('side_by_side');
  const [outputDir, setOutputDir] = useState<string>('');
  const [skipAlreadyQueued, setSkipAlreadyQueued] = useState<boolean>(true);
  const [skipModernCodec, setSkipModernCodec] = useState<boolean>(false);
  const [autoStart, setAutoStart] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [runningSample, setRunningSample] = useState<boolean>(false);

  const isOpen = Boolean(sendToQueueVideos && sendToQueueVideos.length > 0);

  useEffect(() => {
    if (!isOpen) return;
    void refreshProcessingState();
  }, [isOpen, refreshProcessingState]);

  useEffect(() => {
    if (!isOpen || !settings) return;
    setProfileId((prev) => prev || settings.defaultProfileId || profiles[0]?.id || '');
    setDestinationMode(settings.destinationMode);
    setOutputDir(settings.outputDir || '');
    setAutoStart(settings.autoStartQueue);
    setSkipAlreadyQueued(true);
    setSkipModernCodec(false);
  }, [isOpen, settings, profiles]);

  const queuedSourcePaths = useMemo(
    () => getQueuedSourcePaths(processingQueue?.jobs),
    [processingQueue?.jobs],
  );

  const { videoItems, skippedPhotoCount, alreadyQueuedCount } = useMemo(() => {
    const all = sendToQueueVideos || [];
    const videosOnly = all.filter((v) => !isPhotoPath(v.path));
    const alreadyQueued = videosOnly.filter((v) => queuedSourcePaths.has(normalizeQueuePath(v.path))).length;
    return {
      videoItems: videosOnly,
      skippedPhotoCount: all.length - videosOnly.length,
      alreadyQueuedCount: alreadyQueued,
    };
  }, [sendToQueueVideos, queuedSourcePaths]);

  const afterQueueFilter = useMemo(
    () => (skipAlreadyQueued
      ? videoItems.filter((v) => !queuedSourcePaths.has(normalizeQueuePath(v.path)))
      : videoItems),
    [videoItems, skipAlreadyQueued, queuedSourcePaths],
  );

  const modernCodecCount = useMemo(
    () => afterQueueFilter.filter((v) => isModernCodec(v.videoCodec)).length,
    [afterQueueFilter],
  );

  const effectiveVideos = useMemo(
    () => (skipModernCodec ? afterQueueFilter.filter((v) => !isModernCodec(v.videoCodec)) : afterQueueFilter),
    [afterQueueFilter, skipModernCodec],
  );

  const totalInputBytes = useMemo(
    () => effectiveVideos.reduce((acc, v) => acc + (v.sizeBytes || 0), 0),
    [effectiveVideos],
  );

  if (!isOpen) return null;

  const handleBrowseOutput = async () => {
    const picked = await window.electronAPI?.selectDirectory?.();
    if (picked) setOutputDir(picked);
  };

  const handleTestSample = async () => {
    const sampleSource = effectiveVideos[0];
    if (!sampleSource || !window.electronAPI?.processingRunSample || runningSample) return;
    setRunningSample(true);
    try {
      const res = await window.electronAPI.processingRunSample({
        sourcePath: sampleSource.path,
        durationSecs: sampleSource.durationSecs,
        profileId: profileId || settings?.defaultProfileId,
      });
      if (!res.ok || !res.sampleVideo) {
        pushToast({
          title: '10s sample failed',
          detail: res.error || 'Could not encode sample.',
          kind: 'error',
        });
        return;
      }
      const startSec = res.sampleStartSec ?? 0;
      const sampleVideo = res.sampleVideo;
      closeModal();
      openCompare(sampleSource.id, sampleVideo.id, {
        externalVideos: {
          [sampleSource.id]: sampleSource,
          [sampleVideo.id]: sampleVideo,
        },
        isSampleCompare: true,
        initialTimeSecs: startSec,
        initialOffsetBSecs: -startSec,
        paneLabels: { a: 'Original', b: '10s Sample' },
        title: `10s Sample Preview: ${sampleSource.filename}`,
      });
    } catch (err) {
      pushToast({
        title: '10s sample failed',
        detail: err instanceof Error ? err.message : String(err),
        kind: 'error',
      });
    } finally {
      setRunningSample(false);
    }
  };

  const handleEnqueue = async (openQueueAfter: boolean) => {
    if (!window.electronAPI?.processingEnqueue || effectiveVideos.length === 0) return;
    if (destinationMode === 'fixed_folder' && !outputDir.trim()) {
      pushToast({ title: 'Select an output folder first', kind: 'warning' });
      return;
    }
    setSubmitting(true);
    try {
      const rootDir = directories[0] || null;
      const items = effectiveVideos.map((v) => ({
        id: v.id,
        path: v.path,
        filename: v.filename,
        sizeBytes: v.sizeBytes,
        durationSecs: v.durationSecs,
        videoCodec: v.videoCodec,
        sourceRootDir: rootDir,
      }));
      const res = await window.electronAPI.processingEnqueue(items, {
        profileId: profileId || settings?.defaultProfileId,
        destinationMode,
        outputDir: destinationMode === 'fixed_folder' ? outputDir.trim() : undefined,
        autoStart,
      });
      setProcessingQueue(res.queue);
      closeModal();
      if (openQueueAfter) {
        setProcessingQueueMode(true);
      }
      pushToast({
        title: `Queued ${res.created.length} ${res.created.length === 1 ? 'video' : 'videos'} for encoding`,
        detail: autoStart ? 'Encoding started.' : 'Open Queue to review or start encoding.',
        kind: 'success',
        ...(!openQueueAfter ? { actionLabel: 'Open Queue', action: () => setProcessingQueueMode(true) } : {}),
      });
    } catch (err) {
      pushToast({
        title: 'Could not queue videos',
        detail: err instanceof Error ? err.message : String(err),
        kind: 'error',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalDialog
      open={isOpen}
      onClose={closeModal}
      ariaLabelledBy="send-queue-modal-title"
      className="dialog-window send-queue-modal"
    >
      <div className="dialog-header">
        <h2 id="send-queue-modal-title">Send to Processing Queue</h2>
        <button type="button" className="dialog-close-btn" onClick={closeModal} aria-label="Close">
          <X size={16} />
        </button>
      </div>
      <div className="send-queue-body">
        <div className="send-queue-summary">
          <Film size={16} />
          <span>
            <strong>{effectiveVideos.length}</strong> {effectiveVideos.length === 1 ? 'video' : 'videos'} selected
            {totalInputBytes > 0 ? ` (${formatSize(totalInputBytes)})` : ''}
          </span>
          {skippedPhotoCount > 0 && (
            <span className="send-queue-muted">
              ({skippedPhotoCount} {skippedPhotoCount === 1 ? 'photo' : 'photos'} skipped)
            </span>
          )}
        </div>

        {alreadyQueuedCount > 0 && (
          <div className="send-queue-notice">
            <Info size={15} />
            <div className="send-queue-notice-body">
              <span>
                {alreadyQueuedCount === videoItems.length
                  ? `All ${alreadyQueuedCount} ${alreadyQueuedCount === 1 ? 'video is' : 'videos are'} already in the queue (queued, running, or completed).`
                  : `${alreadyQueuedCount} of ${videoItems.length} videos are already in the queue (queued, running, or completed).`}
              </span>
              <label className="send-queue-checkbox">
                <input
                  type="checkbox"
                  checked={skipAlreadyQueued}
                  onChange={(e) => setSkipAlreadyQueued(e.target.checked)}
                />
                <span>Skip already in queue ({alreadyQueuedCount})</span>
              </label>
            </div>
          </div>
        )}

        {modernCodecCount > 0 && (
          <div className="send-queue-notice">
            <AlertTriangle size={15} />
            <div className="send-queue-notice-body">
              <span>
                {modernCodecCount} {modernCodecCount === 1 ? 'video is' : 'videos are'} already encoded in HEVC or AV1.
              </span>
              <label className="send-queue-checkbox">
                <input
                  type="checkbox"
                  checked={skipModernCodec}
                  onChange={(e) => setSkipModernCodec(e.target.checked)}
                />
                <span>Skip already-HEVC/AV1 ({modernCodecCount})</span>
              </label>
            </div>
          </div>
        )}

        <div className="send-queue-form">
          <label className="send-queue-field">
            <div className="send-queue-label-row">
              <span>Encoding Profile</span>
              <button
                type="button"
                className="btn btn-ghost send-queue-link-btn"
                onClick={() => {
                  closeModal();
                  onOpenProcessingSettings();
                }}
              >
                <SettingsIcon size={12} />
                Manage Profiles
              </button>
            </div>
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
          <button
            type="button"
            className="btn btn-outline"
            style={{ marginRight: 'auto' }}
            onClick={() => void handleTestSample()}
            disabled={submitting || runningSample || effectiveVideos.length === 0}
            title={effectiveVideos[0] ? `Encode a 10-second sample from ${effectiveVideos[0].filename} and compare side by side` : 'Select a video to test'}
          >
            <FlaskConical size={13} />
            {runningSample ? 'Encoding 10s…' : 'Test 10s Sample'}
          </button>
          <button type="button" className="btn btn-ghost" onClick={closeModal} disabled={submitting || runningSample}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => void handleEnqueue(false)}
            disabled={submitting || runningSample || effectiveVideos.length === 0}
          >
            Add to Queue
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleEnqueue(true)}
            disabled={submitting || runningSample || effectiveVideos.length === 0}
          >
            <Play size={13} />
            {autoStart ? 'Encode & View Queue' : 'Add & View Queue'}
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}
