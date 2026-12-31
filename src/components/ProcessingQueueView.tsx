import { useEffect, useMemo, useState } from 'react';
import {
  Play,
  Pause,
  Square,
  RotateCcw,
  Trash2,
  ArrowUp,
  ArrowDown,
  ArrowUpToLine,
  Terminal,
  FolderOpen,
  Settings as SettingsIcon,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Clock,
  GripVertical,
  ListVideo,
  ArrowLeftRight,
  Check,
  CheckCheck,
  X,
} from 'lucide-react';
import useStore from '../store';
import type { ProcessingJob, Video } from '../types';
import { formatSize } from '../utils';
import ModalDialog from './ModalDialog';
import './ProcessingQueueView.css';

interface ProcessingQueueViewProps {
  onOpenProcessingSettings: () => void;
}

function formatEta(etaSeconds: number | null | undefined): string {
  if (etaSeconds == null || !Number.isFinite(etaSeconds) || etaSeconds < 0) return '--:--';
  const total = Math.round(etaSeconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export default function ProcessingQueueView({ onOpenProcessingSettings }: ProcessingQueueViewProps) {
  const queue = useStore((s) => s.processingQueue);
  const settings = useStore((s) => s.processingSettings);
  const setProcessingQueue = useStore((s) => s.setProcessingQueue);
  const setProcessingSettings = useStore((s) => s.setProcessingSettings);
  const refreshProcessingState = useStore((s) => s.refreshProcessingState);
  const openCompare = useStore((s) => s.openCompare);
  const replaceVideoWithEncoded = useStore((s) => s.replaceVideoWithEncoded);
  const addKeptEncodedToLibrary = useStore((s) => s.addKeptEncodedToLibrary);
  const pushToast = useStore((s) => s.pushToast);

  const [logModalJob, setLogModalJob] = useState<ProcessingJob | null>(null);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [dragJobId, setDragJobId] = useState<string | null>(null);
  const [dragOverJobId, setDragOverJobId] = useState<string | null>(null);

  // Bulk apply modal state
  const [bulkModalOpen, setBulkModalOpen] = useState(false);
  const [bulkCriteria, setBulkCriteria] = useState<'unflagged' | 'smaller' | 'all'>('unflagged');
  const [bulkRename, setBulkRename] = useState(true);
  const [bulkDiscardSkipped, setBulkDiscardSkipped] = useState(false);
  const [bulkApplying, setBulkApplying] = useState(false);

  // Explicit "Trash Original Movie" confirmation for separate-clip splits
  const [trashOriginalTarget, setTrashOriginalTarget] = useState<{ sourcePath: string; sourceFilename: string; keptClipCount: number } | null>(null);
  const [trashingOriginal, setTrashingOriginal] = useState(false);
  const [permDeletePrompt, setPermDeletePrompt] = useState<{
    title: string;
    detail: string;
    resolve: (confirmed: boolean) => void;
  } | null>(null);

  const confirmPermanentDelete = (title: string, detail: string): Promise<boolean> => (
    new Promise((resolve) => {
      setPermDeletePrompt({ title, detail, resolve });
    })
  );

  const answerPermanentDelete = (confirmed: boolean) => {
    const current = permDeletePrompt;
    setPermDeletePrompt(null);
    current?.resolve(confirmed);
  };

  useEffect(() => {
    void refreshProcessingState();
  }, [refreshProcessingState]);

  const jobs = queue?.jobs ?? [];
  const summary = queue?.summary ?? {
    totalCount: 0,
    queuedCount: 0,
    runningCount: 0,
    completedCount: 0,
    failedCount: 0,
    cancelledCount: 0,
    flaggedCount: 0,
    remainingCount: 0,
    overallProgress: 0,
    totalInputBytes: 0,
    totalOutputBytes: 0,
    netSavedBytes: 0,
  };
  const isRunning = Boolean(queue?.isRunning);
  const isPaused = Boolean(queue?.isPaused);
  const queuedIds = jobs.filter((j) => j.status === 'queued').map((j) => j.id);

  const handleToggleAutoStart = async (checked: boolean) => {
    if (!window.electronAPI?.processingUpdateSettings) return;
    const updated = await window.electronAPI.processingUpdateSettings({ autoStartQueue: checked });
    setProcessingSettings(updated);
  };

  const handleStartOrResume = async () => {
    const api = window.electronAPI;
    if (!api) return;
    const snap = isPaused ? await api.processingResumeQueue() : await api.processingStartQueue();
    setProcessingQueue(snap);
  };

  const handlePause = async () => {
    if (!window.electronAPI?.processingPauseQueue) return;
    setProcessingQueue(await window.electronAPI.processingPauseQueue());
  };

  const handleCancelJob = async (jobId: string) => {
    if (!window.electronAPI?.processingCancelJob) return;
    setProcessingQueue(await window.electronAPI.processingCancelJob(jobId));
  };

  const handleRetryJob = async (jobId: string) => {
    if (!window.electronAPI?.processingRetryJob) return;
    setProcessingQueue(await window.electronAPI.processingRetryJob(jobId));
  };

  const handleRemoveJob = async (jobId: string) => {
    if (!window.electronAPI?.processingRemoveJob) return;
    setProcessingQueue(await window.electronAPI.processingRemoveJob(jobId));
  };

  const handleMoveJob = async (jobId: string, dir: 'up' | 'down' | 'top') => {
    if (!window.electronAPI?.processingMoveJob) return;
    setProcessingQueue(await window.electronAPI.processingMoveJob(jobId, dir));
  };

  const handleClearFinished = async () => {
    if (!window.electronAPI?.processingClearFinished) return;
    setProcessingQueue(await window.electronAPI.processingClearFinished());
  };

  const handleClearAll = async () => {
    if (!window.electronAPI?.processingClearAll) return;
    setProcessingQueue(await window.electronAPI.processingClearAll());
  };

  const handleRevealOutput = async (outputPath: string) => {
    const ok = await window.electronAPI?.openInExplorer?.(outputPath);
    if (!ok) {
      pushToast({ title: 'Could not reveal output file', detail: outputPath, kind: 'warning' });
    }
  };

  const handleCompareJob = async (job: ProcessingJob) => {
    if (!window.electronAPI?.processingProbeOutput || busyJobId) return;
    setBusyJobId(job.id);
    try {
      const res = await window.electronAPI.processingProbeOutput(job.id);
      if (!res.ok || !res.encodedVideo) {
        pushToast({
          title: 'Could not open comparison',
          detail: res.error || 'Encoded output file is unavailable.',
          kind: 'error',
        });
        return;
      }
      const state = useStore.getState();
      const loadedOriginal = (job.mediaId ? state.videosById[job.mediaId] : undefined)
        ?? state.videos.find((v) => v.path === job.sourcePath);

      const originalVideo: Video = loadedOriginal ?? {
        id: `source::${job.id}`,
        filename: job.sourceFilename,
        path: job.sourcePath,
        sizeBytes: job.inputBytes,
        date: job.createdAt,
        durationSecs: job.durationSecs,
        duplicateHash: null,
        status: 'pending',
        thumbnails: [],
        rating: 0,
        favorite: false,
        compatible: true,
        videoCodec: job.sourceVideoCodec,
        audioCodec: null,
        containerFormat: job.sourceFilename.split('.').pop()?.toLowerCase() ?? null,
        width: null,
        height: null,
        fps: null,
      };

      const encodedVideo = res.encodedVideo;
      const isSingleClipTrim = job.clipStartSecs != null && job.clipEndSecs != null && !job.combinedClips;
      openCompare(originalVideo.id, encodedVideo.id, {
        externalVideos: {
          [originalVideo.id]: originalVideo,
          [encodedVideo.id]: encodedVideo,
        },
        processingJobId: job.id,
        isSeparateClipCompare: Boolean(job.isSeparateClip),
        isClipWindowCompare: isSingleClipTrim,
        ...(isSingleClipTrim ? {
          initialTimeSecs: job.clipStartSecs!,
          initialOffsetBSecs: -job.clipStartSecs!,
        } : {}),
        paneLabels: { a: 'Original', b: job.clipLabel || 'Encoded' },
        title: `Compare: ${job.sourceFilename}${job.clipLabel ? ` (${job.clipLabel})` : ''}`,
      });
    } catch (err) {
      pushToast({
        title: 'Could not open comparison',
        detail: err instanceof Error ? err.message : String(err),
        kind: 'error',
      });
    } finally {
      setBusyJobId(null);
    }
  };

  const handleQuickDecision = async (job: ProcessingJob, decision: 'keep_encoded' | 'keep_original' | 'keep_both') => {
    if (!window.electronAPI?.processingApplyDecision || busyJobId) return;
    setBusyJobId(job.id);
    try {
      const renameOpt = decision === 'keep_encoded' && !job.isSeparateClip;
      let res = await window.electronAPI.processingApplyDecision(job.id, decision, {
        renameToOriginalStem: renameOpt,
      });
      if (!res.ok && res.trashUnavailable) {
        const targetLabel = decision === 'keep_original'
          ? (job.outputPath?.split(/[/\\]/).pop() || job.sourceFilename)
          : job.sourceFilename;
        const confirmed = await confirmPermanentDelete(
          'Permanently delete file?',
          `"${targetLabel}" is on a volume without Trash (such as an SMB/NAS share). Permanently delete it instead? This cannot be undone.`,
        );
        if (!confirmed) return;
        res = await window.electronAPI.processingApplyDecision(job.id, decision, {
          renameToOriginalStem: renameOpt,
          permanentDeleteIfNoTrash: true,
        });
      }
      if (res.queue) setProcessingQueue(res.queue);
      if (!res.ok) {
        pushToast({ title: 'Action failed', detail: res.error, kind: 'error' });
        return;
      }
      if (decision === 'keep_encoded') {
        if (res.encodedVideo) replaceVideoWithEncoded(job.sourcePath, res.encodedVideo);
        pushToast({
          title: res.permanentlyDeleted ? 'Kept encoded · Deleted original' : 'Kept encoded · Trashed original',
          detail: res.renamed ? `Renamed to ${res.encodedVideo?.filename || job.sourceFilename}` : job.sourceFilename,
          kind: 'success',
        });
      } else if (decision === 'keep_both') {
        if (res.encodedVideo) addKeptEncodedToLibrary(res.encodedVideo);
        pushToast({
          title: job.isSeparateClip ? 'Clip kept (original untouched)' : 'Kept both files',
          detail: job.clipLabel ? `${job.clipLabel} — ${job.sourceFilename}` : job.sourceFilename,
          kind: 'success',
        });
      } else {
        pushToast({
          title: job.isSeparateClip ? 'Discarded clip' : 'Discarded encoded output',
          detail: res.permanentlyDeleted ? 'Permanently deleted encoded file.' : 'Moved encoded file to Trash.',
          kind: 'info',
        });
      }
    } finally {
      setBusyJobId(null);
    }
  };

  const handleConfirmTrashOriginal = async () => {
    if (!trashOriginalTarget || trashingOriginal || !window.electronAPI?.batchDelete) return;
    setTrashingOriginal(true);
    try {
      let res = await window.electronAPI.batchDelete([trashOriginalTarget.sourcePath]);
      let first = res?.[0];
      let permanentlyDeleted = false;
      if (!first?.success && first?.reason === 'trash-unavailable' && window.electronAPI?.permanentlyDelete) {
        const confirmed = await confirmPermanentDelete(
          'Permanently delete original?',
          `"${trashOriginalTarget.sourceFilename}" is on a volume without Trash (such as an SMB/NAS share). Permanently delete it instead? This cannot be undone.`,
        );
        if (!confirmed) {
          setTrashOriginalTarget(null);
          return;
        }
        res = await window.electronAPI.permanentlyDelete([trashOriginalTarget.sourcePath]);
        first = res?.[0];
        permanentlyDeleted = true;
      }
      if (first?.success) {
        // Remove the trashed original from the loaded Library if present
        const state = useStore.getState();
        const origVideo = state.videos.find((v) => v.path === trashOriginalTarget.sourcePath);
        if (origVideo) {
          state.removeDeletedVideos([origVideo.id]);
        }
        pushToast({
          title: permanentlyDeleted ? 'Original permanently deleted' : 'Original moved to Trash',
          detail: `${trashOriginalTarget.sourceFilename} ${permanentlyDeleted ? 'deleted' : 'trashed'}; your ${trashOriginalTarget.keptClipCount} clips remain untouched.`,
          kind: 'success',
        });
        setTrashOriginalTarget(null);
      } else {
        pushToast({
          title: 'Could not delete original',
          detail: first?.error || 'File may already have been moved or deleted.',
          kind: 'warning',
        });
        setTrashOriginalTarget(null);
      }
    } finally {
      setTrashingOriginal(false);
    }
  };

  const handleDropOnJob = async (targetJobId: string) => {
    if (!dragJobId || dragJobId === targetJobId || !window.electronAPI?.processingReorderQueue) {
      setDragJobId(null);
      setDragOverJobId(null);
      return;
    }
    const nextOrder = [...queuedIds];
    const fromIdx = nextOrder.indexOf(dragJobId);
    const toIdx = nextOrder.indexOf(targetJobId);
    if (fromIdx >= 0 && toIdx >= 0) {
      nextOrder.splice(fromIdx, 1);
      nextOrder.splice(toIdx, 0, dragJobId);
      setProcessingQueue(await window.electronAPI.processingReorderQueue(nextOrder));
    }
    setDragJobId(null);
    setDragOverJobId(null);
  };

  const hasFinished = summary.completedCount + summary.failedCount + summary.cancelledCount > 0;
  // Separate-clip jobs are excluded from Bulk Keep Encoded so keeping Clip 1 never accidentally trashes the full original.
  const unresolvedCompleted = jobs.filter((j) => j.status === 'completed' && !j.resolution && !j.isSeparateClip);
  const unresolvedSeparateClips = jobs.filter((j) => j.status === 'completed' && !j.resolution && j.isSeparateClip);
  const bulkMatchedJobs = unresolvedCompleted.filter((j) => {
    if (bulkCriteria === 'all') return true;
    if (bulkCriteria === 'smaller') return j.sizeDelta ? !j.sizeDelta.isLarger : true;
    // 'unflagged'
    return !j.sizeDelta?.flagged;
  });
  const bulkSkippedJobs = unresolvedCompleted.filter((j) => !bulkMatchedJobs.includes(j));
  const bulkFreedBytes = bulkMatchedJobs.reduce((acc, j) => {
    const saved = (j.sizeDelta?.inputBytes ?? j.inputBytes ?? 0) - (j.sizeDelta?.outputBytes ?? j.outputBytes ?? 0);
    return acc + saved;
  }, 0);

  const handleBulkApply = async () => {
    if (!window.electronAPI?.processingApplyDecision || bulkApplying) return;
    if (bulkMatchedJobs.length === 0 && !(bulkDiscardSkipped && bulkSkippedJobs.length > 0)) return;
    setBulkApplying(true);
    let keptCount = 0;
    let discardedCount = 0;
    let failedCount = 0;
    let allowPermanentDelete: boolean | null = null;
    const replacedVideos: Video[] = [];

    const runWithTrashPrompt = async (
      jobId: string,
      decision: 'keep_encoded' | 'keep_original',
      renameToOriginalStem: boolean,
    ) => {
      let res = await window.electronAPI!.processingApplyDecision(jobId, decision, {
        renameToOriginalStem,
        permanentDeleteIfNoTrash: allowPermanentDelete === true,
      });
      if (!res.ok && res.trashUnavailable && allowPermanentDelete === null) {
        allowPermanentDelete = await confirmPermanentDelete(
          'Volume has no Trash',
          'This volume has no Trash (such as an SMB/NAS share). Permanently delete the replaced/discarded files in this batch instead? This cannot be undone.',
        );
        if (allowPermanentDelete) {
          res = await window.electronAPI!.processingApplyDecision(jobId, decision, {
            renameToOriginalStem,
            permanentDeleteIfNoTrash: true,
          });
        }
      }
      return res;
    };

    try {
      for (const job of bulkMatchedJobs) {
        const res = await runWithTrashPrompt(job.id, 'keep_encoded', bulkRename);
        if (res.queue) setProcessingQueue(res.queue);
        if (res.ok) {
          keptCount += 1;
          if (res.encodedVideo) {
            const merged = replaceVideoWithEncoded(job.sourcePath, res.encodedVideo, { skipThumbnailGen: true });
            if (merged) replacedVideos.push(merged);
          }
        } else {
          failedCount += 1;
        }
      }
      // Generate thumbnails in ONE batched call after all bulk replacements so earlier jobs aren't cancelled
      if (replacedVideos.length > 0 && window.electronAPI?.generateThumbnails) {
        const rootDir = useStore.getState().directory;
        if (rootDir) {
          void window.electronAPI.generateThumbnails(replacedVideos, rootDir, { force: true }).catch(() => {});
        }
      }
      if (bulkDiscardSkipped) {
        for (const job of bulkSkippedJobs) {
          const res = await runWithTrashPrompt(job.id, 'keep_original', false);
          if (res.queue) setProcessingQueue(res.queue);
          if (res.ok) discardedCount += 1;
          else failedCount += 1;
        }
      }
      setBulkModalOpen(false);
      const parts: string[] = [];
      if (keptCount > 0) parts.push(`Kept ${keptCount} encoded (originals trashed)`);
      if (discardedCount > 0) parts.push(`discarded ${discardedCount} flagged`);
      if (failedCount > 0) parts.push(`${failedCount} failed`);
      pushToast({
        title: 'Bulk processing decision complete',
        detail: parts.join(' · ') || 'No changes applied.',
        kind: failedCount > 0 ? 'warning' : 'success',
      });
    } finally {
      setBulkApplying(false);
    }
  };

  const handleKeepAllClips = async () => {
    if (!window.electronAPI?.processingApplyDecision || bulkApplying || unresolvedSeparateClips.length === 0) return;
    setBulkApplying(true);
    let keptCount = 0;
    const addedVideos: Video[] = [];
    try {
      for (const job of unresolvedSeparateClips) {
        const res = await window.electronAPI.processingApplyDecision(job.id, 'keep_both');
        if (res.queue) setProcessingQueue(res.queue);
        if (res.ok) {
          keptCount += 1;
          if (res.encodedVideo) {
            const added = addKeptEncodedToLibrary(res.encodedVideo, { skipThumbnailGen: true });
            if (added) addedVideos.push(added);
          }
        }
      }
      if (addedVideos.length > 0 && window.electronAPI?.generateThumbnails) {
        const rootDir = useStore.getState().directory;
        if (rootDir) {
          void window.electronAPI.generateThumbnails(addedVideos, rootDir, { force: true }).catch(() => {});
        }
      }
      pushToast({
        title: `Kept ${keptCount} ${keptCount === 1 ? 'clip' : 'clips'}`,
        detail: addedVideos.length > 0
          ? 'Added clips to Library with filenames intact (original files untouched).'
          : 'All clips kept with their filenames intact (original files untouched).',
        kind: 'success',
      });
    } finally {
      setBulkApplying(false);
    }
  };

  const savingsBreakdown = useMemo(() => {
    let smallerCount = 0;
    let smallerInputBytes = 0;
    let smallerSavedBytes = 0;
    let largerCount = 0;
    let largerInputBytes = 0;
    let largerGainedBytes = 0;

    for (const j of jobs) {
      if (j.status !== 'completed' || j.resolution === 'discarded_encoded' || !j.sizeDelta) continue;
      const inBytes = j.sizeDelta.inputBytes || j.inputBytes || 0;
      const outBytes = j.sizeDelta.outputBytes || j.outputBytes || 0;
      if (inBytes <= 0) continue;
      const diff = inBytes - outBytes;
      if (diff >= 0) {
        smallerCount += 1;
        smallerInputBytes += inBytes;
        smallerSavedBytes += diff;
      } else {
        largerCount += 1;
        largerInputBytes += inBytes;
        largerGainedBytes += Math.abs(diff);
      }
    }

    const totalInputBytes = smallerInputBytes + largerInputBytes;
    const totalOutputBytes = totalInputBytes - smallerSavedBytes + largerGainedBytes;
    const netSavedBytes = smallerSavedBytes - largerGainedBytes;
    return {
      smallerCount,
      smallerInputBytes,
      smallerSavedBytes,
      largerCount,
      largerInputBytes,
      largerGainedBytes,
      totalInputBytes,
      totalOutputBytes,
      netSavedBytes,
    };
  }, [jobs]);

  return (
    <div className="proc-queue-view">
      {/* Header & Toolbar */}
      <header className="proc-queue-header">
        <div className="proc-queue-title-block">
          <div className="proc-queue-title-row">
            <ListVideo size={18} />
            <h2>Processing Queue</h2>
            <span className="proc-queue-pill">
              {summary.remainingCount} pending · {summary.completedCount} done
              {summary.flaggedCount > 0 ? ` · ${summary.flaggedCount} flagged` : ''}
            </span>
          </div>
          {savingsBreakdown.totalInputBytes > 0 && (
            <div className="proc-queue-savings-line">
              {savingsBreakdown.smallerCount > 0 && savingsBreakdown.largerCount > 0 ? (
                <>
                  <span className="proc-delta-good">
                    {savingsBreakdown.smallerCount} smaller: −{formatSize(savingsBreakdown.smallerSavedBytes)} saved ({Math.round((savingsBreakdown.smallerSavedBytes / savingsBreakdown.smallerInputBytes) * 100)}%)
                  </span>
                  <span>·</span>
                  <span className="proc-delta-bad">
                    {savingsBreakdown.largerCount} larger: +{formatSize(savingsBreakdown.largerGainedBytes)}
                  </span>
                  <span>·</span>
                  <span>
                    Net {savingsBreakdown.netSavedBytes >= 0
                      ? `−${formatSize(savingsBreakdown.netSavedBytes)}`
                      : `+${formatSize(Math.abs(savingsBreakdown.netSavedBytes))}`}
                  </span>
                </>
              ) : (
                <>
                  <span>
                    {formatSize(savingsBreakdown.totalInputBytes)} → {formatSize(savingsBreakdown.totalOutputBytes)}
                  </span>
                  <span className={savingsBreakdown.netSavedBytes >= 0 ? 'proc-delta-good' : 'proc-delta-bad'}>
                    {savingsBreakdown.netSavedBytes >= 0
                      ? `−${formatSize(savingsBreakdown.netSavedBytes)} saved (${Math.round((savingsBreakdown.netSavedBytes / savingsBreakdown.totalInputBytes) * 100)}%)`
                      : `+${formatSize(Math.abs(savingsBreakdown.netSavedBytes))} larger`}
                  </span>
                </>
              )}
            </div>
          )}
        </div>

        <div className="proc-queue-toolbar">
          <label className="proc-autostart-toggle" title="Automatically start encoding when new items are added">
            <input
              type="checkbox"
              checked={Boolean(settings?.autoStartQueue)}
              onChange={(e) => void handleToggleAutoStart(e.target.checked)}
            />
            <span>Auto-Start</span>
          </label>

          {isRunning && !isPaused ? (
            <button type="button" className="btn btn-outline proc-toolbar-btn" onClick={() => void handlePause()}>
              <Pause size={14} />
              Pause
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary proc-toolbar-btn"
              onClick={() => void handleStartOrResume()}
              disabled={summary.remainingCount === 0}
            >
              <Play size={14} />
              {isPaused ? 'Resume Queue' : 'Start Queue'}
            </button>
          )}

          {unresolvedSeparateClips.length > 0 && (
            <button
              type="button"
              className="btn btn-outline proc-toolbar-btn"
              disabled={bulkApplying}
              onClick={() => void handleKeepAllClips()}
              title="Mark all completed clips as kept (preserves clip filenames and leaves original movies untouched)"
            >
              <CheckCheck size={14} />
              Keep All Clips ({unresolvedSeparateClips.length})
            </button>
          )}

          {unresolvedCompleted.length > 0 && (
            <button
              type="button"
              className="btn btn-outline proc-toolbar-btn"
              onClick={() => {
                setBulkCriteria('unflagged');
                setBulkDiscardSkipped(false);
                setBulkModalOpen(true);
              }}
              title="Bulk Keep Encoded · Trash Original with selection criteria"
            >
              <CheckCheck size={14} />
              Keep Encoded ({unresolvedCompleted.length})
            </button>
          )}

          <button
            type="button"
            className="btn btn-outline proc-toolbar-btn"
            onClick={() => void handleClearFinished()}
            disabled={!hasFinished}
          >
            Clear Finished
          </button>

          <button
            type="button"
            className="btn btn-ghost proc-toolbar-btn"
            onClick={() => void handleClearAll()}
            disabled={jobs.length === 0}
            title="Clear all jobs (cancels active encode)"
          >
            Clear All
          </button>

          <button
            type="button"
            className="btn btn-ghost proc-toolbar-btn"
            onClick={onOpenProcessingSettings}
            title="Encoding tools, profiles & output settings"
          >
            <SettingsIcon size={14} />
          </button>
        </div>
      </header>

      {/* Batch Progress Bar */}
      {summary.totalCount > 1 && (summary.runningCount > 0 || summary.completedCount > 0) && (
        <div className="proc-batch-progress">
          <div className="proc-batch-progress-label">
            <span>
              Batch Progress: {summary.completedCount} / {summary.completedCount + summary.remainingCount}
            </span>
            <span>{Math.round(summary.overallProgress * 100)}%</span>
          </div>
          <div className="proc-progress-track">
            <div
              className="proc-progress-fill"
              style={{ width: `${Math.round(summary.overallProgress * 100)}%` }}
            />
          </div>
        </div>
      )}

      {/* Empty State or Job List */}
      {jobs.length === 0 ? (
        <div className="proc-queue-empty">
          <ListVideo size={40} strokeWidth={1.5} />
          <h3>No items in the processing queue</h3>
          <p>
            Mark videos as <strong>Keep</strong> and click <strong>Encode</strong> on the sidebar Keep card, or select videos in the Library and send them to the queue.
          </p>
          <button type="button" className="btn btn-outline" onClick={onOpenProcessingSettings}>
            <SettingsIcon size={14} />
            Configure Encoding Profiles &amp; Tools
          </button>
        </div>
      ) : (
        <div className="proc-queue-list">
          {jobs.map((job) => {
            const isQueued = job.status === 'queued';
            const isActive = job.status === 'running' || job.status === 'paused';
            const queuedIdx = isQueued ? queuedIds.indexOf(job.id) : -1;
            const isFlagged = Boolean(job.sizeDelta?.flagged);
            const pct = Math.round((job.progress || 0) * 100);

            return (
              <div
                key={job.id}
                className={`proc-job-row status-${job.status}${isFlagged ? ' is-flagged' : ''}${dragOverJobId === job.id ? ' is-drag-over' : ''}`}
                draggable={isQueued}
                onDragStart={() => isQueued && setDragJobId(job.id)}
                onDragOver={(e) => {
                  if (isQueued && dragJobId && dragJobId !== job.id) {
                    e.preventDefault();
                    setDragOverJobId(job.id);
                  }
                }}
                onDragLeave={() => {
                  if (dragOverJobId === job.id) setDragOverJobId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  void handleDropOnJob(job.id);
                }}
                onDragEnd={() => {
                  setDragJobId(null);
                  setDragOverJobId(null);
                }}
              >
                <div className="proc-job-main">
                  <div className="proc-job-top">
                    {isQueued ? (
                      <span className="proc-drag-handle" title="Drag to reorder">
                        <GripVertical size={14} />
                      </span>
                    ) : (
                      <span className="proc-status-icon">
                        {job.status === 'completed' && !isFlagged && <CheckCircle2 size={15} className="proc-icon-ok" />}
                        {job.status === 'completed' && isFlagged && <AlertTriangle size={15} className="proc-icon-warn" />}
                        {job.status === 'failed' && <XCircle size={15} className="proc-icon-err" />}
                        {(job.status === 'running' || job.status === 'paused') && <Play size={14} className="proc-icon-run" />}
                        {job.status === 'cancelled' && <X size={15} className="proc-icon-muted" />}
                      </span>
                    )}

                    <span className="proc-job-filename" title={job.sourcePath}>
                      {job.sourceFilename}
                    </span>

                    <span className="proc-badge proc-badge-neutral">{job.profileName}</span>

                    {job.combinedClips && job.combinedClips.length >= 2 && (
                      <span className="proc-badge proc-badge-muted">
                        {job.combinedClips.length} clips combined
                      </span>
                    )}
                    {!job.combinedClips && job.clipEndSecs != null && job.clipStartSecs != null && (
                      <span className="proc-badge proc-badge-muted">
                        {job.clipLabel || 'Clip'} ({formatEta(job.clipStartSecs)}–{formatEta(job.clipEndSecs)})
                      </span>
                    )}

                    <span className={`proc-status-pill status-${job.status}`}>
                      {job.status === 'running'
                        ? `${pct}%`
                        : job.status === 'paused'
                          ? `Paused (${pct}%)`
                          : job.status}
                    </span>

                    {job.resolution === 'kept_encoded' && (
                      <span className="proc-badge proc-badge-ok">Kept Encoded</span>
                    )}
                    {job.resolution === 'kept_both' && (
                      <span className="proc-badge proc-badge-neutral">Kept Both</span>
                    )}
                    {job.resolution === 'discarded_encoded' && (
                      <span className="proc-badge proc-badge-muted">Discarded Output</span>
                    )}
                  </div>

                  <div className="proc-job-sub">
                    <span className="proc-job-path" title={job.outputPath}>
                      → {job.outputPath}
                    </span>
                  </div>

                  {/* Active Progress Bar & Telemetry */}
                  {isActive && (
                    <div className="proc-job-progress">
                      <div className="proc-progress-track">
                        <div className="proc-progress-fill" style={{ width: `${pct}%` }} />
                      </div>
                      <div className="proc-job-telemetry">
                        <span>{pct}%</span>
                        {job.fps ? <span>{job.fps.toFixed(1)} fps</span> : null}
                        {job.speed ? <span>{job.speed.toFixed(2)}×</span> : null}
                        <span className="proc-eta">
                          <Clock size={11} />
                          ETA {formatEta(job.etaSeconds)}
                        </span>
                      </div>
                    </div>
                  )}

                  {/* Completed Size Delta Badge (re-encodes) or clean size readout (lossless remux/cut) */}
                  {job.status === 'completed' && job.sizeDelta ? (
                    <div className="proc-job-delta">
                      <span>
                        {job.sizeDelta.isProRatedSlice ? `~${formatSize(job.sizeDelta.inputBytes)} slice` : formatSize(job.sizeDelta.inputBytes)} → {formatSize(job.sizeDelta.outputBytes)}
                      </span>
                      {job.sizeDelta.isLarger ? (
                        <span className="proc-delta-badge proc-delta-badge-bad">
                          <AlertTriangle size={12} />
                          +{Math.abs(job.sizeDelta.savingsPercent).toFixed(1)}% · Larger than {job.sizeDelta.isProRatedSlice ? 'slice' : 'original'}
                        </span>
                      ) : job.sizeDelta.isBelowThreshold ? (
                        <span className="proc-delta-badge proc-delta-badge-warn">
                          <AlertTriangle size={12} />
                          −{job.sizeDelta.savingsPercent.toFixed(1)}% · Below {settings?.minSavingsPercent ?? 0}% threshold
                        </span>
                      ) : (
                        <span className="proc-delta-badge proc-delta-badge-good">
                          −{job.sizeDelta.savingsPercent.toFixed(1)}% {job.sizeDelta.isProRatedSlice ? 'vs. slice' : 'saved'}
                        </span>
                      )}
                    </div>
                  ) : job.status === 'completed' && job.outputBytes != null ? (
                    <div className="proc-job-delta">
                      <span>{formatSize(job.outputBytes)}</span>
                      <span className="proc-badge proc-badge-muted">Lossless remux</span>
                    </div>
                  ) : null}

                  {/* Error Message */}
                  {job.status === 'failed' && job.errorMessage && (
                    <div className="proc-job-error">{job.errorMessage}</div>
                  )}
                </div>

                {/* Per-Row Action Buttons */}
                <div className="proc-job-actions">
                  {isQueued && (
                    <>
                      <button
                        type="button"
                        className="btn btn-ghost proc-icon-btn"
                        disabled={queuedIdx <= 0}
                        title="Move to top"
                        onClick={() => void handleMoveJob(job.id, 'top')}
                      >
                        <ArrowUpToLine size={13} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost proc-icon-btn"
                        disabled={queuedIdx <= 0}
                        title="Move up"
                        onClick={() => void handleMoveJob(job.id, 'up')}
                      >
                        <ArrowUp size={13} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost proc-icon-btn"
                        disabled={queuedIdx < 0 || queuedIdx >= queuedIds.length - 1}
                        title="Move down"
                        onClick={() => void handleMoveJob(job.id, 'down')}
                      >
                        <ArrowDown size={13} />
                      </button>
                    </>
                  )}

                  {isActive && (
                    <button
                      type="button"
                      className="btn btn-ghost proc-icon-btn proc-danger-btn"
                      title="Cancel active encode"
                      onClick={() => void handleCancelJob(job.id)}
                    >
                      <Square size={13} />
                    </button>
                  )}

                  {job.status === 'completed' && !job.resolution && (
                    <>
                      <button
                        type="button"
                        className="btn btn-outline proc-btn-xs"
                        disabled={busyJobId === job.id}
                        title="Compare Original vs. Encoded side by side"
                        onClick={() => void handleCompareJob(job)}
                      >
                        <ArrowLeftRight size={13} />
                        Compare
                      </button>
                      {job.isSeparateClip ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-ghost proc-btn-xs"
                            disabled={busyJobId === job.id}
                            title="Keep this clip with its clip name and leave the original file untouched"
                            onClick={() => void handleQuickDecision(job, 'keep_both')}
                          >
                            <Check size={13} />
                            Keep Clip
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost proc-btn-xs proc-danger-btn"
                            disabled={busyJobId === job.id}
                            title="Move this clip to Trash and leave original untouched"
                            onClick={() => void handleQuickDecision(job, 'keep_original')}
                          >
                            Discard Clip
                          </button>
                        </>
                      ) : isFlagged ? (
                        <button
                          type="button"
                          className="btn btn-ghost proc-btn-xs proc-danger-btn"
                          disabled={busyJobId === job.id}
                          title="Move encoded output to Trash and keep original"
                          onClick={() => void handleQuickDecision(job, 'keep_original')}
                        >
                          Discard Output
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-ghost proc-btn-xs"
                          disabled={busyJobId === job.id}
                          title="Keep encoded video, move original to Trash, and preserve rating/status"
                          onClick={() => void handleQuickDecision(job, 'keep_encoded')}
                        >
                          <Check size={13} />
                          Keep Encoded
                        </button>
                      )}
                    </>
                  )}

                  {job.status === 'completed' && job.isSeparateClip && job.resolution === 'kept_both' && (
                    <button
                      type="button"
                      className="btn btn-ghost proc-btn-xs proc-danger-btn"
                      title="Optionally move the original source movie to Trash (your kept clips stay untouched)"
                      onClick={() => {
                        const keptCount = jobs.filter(
                          (j) => j.sourcePath === job.sourcePath && j.status === 'completed' && j.resolution !== 'discarded_encoded',
                        ).length;
                        setTrashOriginalTarget({
                          sourcePath: job.sourcePath,
                          sourceFilename: job.sourceFilename,
                          keptClipCount: keptCount,
                        });
                      }}
                    >
                      Trash Original…
                    </button>
                  )}

                  {job.status === 'completed' && job.resolution !== 'discarded_encoded' && (
                    <button
                      type="button"
                      className="btn btn-ghost proc-icon-btn"
                      title="Reveal output in Finder / Explorer"
                      onClick={() => void handleRevealOutput(job.outputPath)}
                    >
                      <FolderOpen size={13} />
                    </button>
                  )}

                  {(job.status === 'failed' || job.status === 'cancelled') && (
                    <button
                      type="button"
                      className="btn btn-ghost proc-icon-btn"
                      title="Retry job"
                      onClick={() => void handleRetryJob(job.id)}
                    >
                      <RotateCcw size={13} />
                    </button>
                  )}

                  {job.logTail && (
                    <button
                      type="button"
                      className="btn btn-ghost proc-icon-btn"
                      title="View encoder log"
                      onClick={() => setLogModalJob(job)}
                    >
                      <Terminal size={13} />
                    </button>
                  )}

                  {!isActive && (
                    <button
                      type="button"
                      className="btn btn-ghost proc-icon-btn proc-danger-btn"
                      title="Remove from queue"
                      onClick={() => void handleRemoveJob(job.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Bulk Keep Encoded Confirmation Modal */}
      <ModalDialog
        open={bulkModalOpen}
        onClose={() => { if (!bulkApplying) setBulkModalOpen(false); }}
        ariaLabelledBy="proc-bulk-modal-title"
        className="dialog-window proc-bulk-modal"
      >
        <div className="dialog-header">
          <h2 id="proc-bulk-modal-title">Bulk Keep Encoded · Trash Original</h2>
          <button
            type="button"
            className="dialog-close-btn"
            onClick={() => { if (!bulkApplying) setBulkModalOpen(false); }}
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>
        <div className="proc-bulk-body">
          <label className="proc-bulk-field">
            <span>Which completed encodes should replace their originals?</span>
            <select
              value={bulkCriteria}
              disabled={bulkApplying}
              onChange={(e) => setBulkCriteria(e.target.value as 'unflagged' | 'smaller' | 'all')}
            >
              <option value="unflagged">
                Only unflagged encodes (meets {settings?.minSavingsPercent ?? 0}% savings threshold) — {unresolvedCompleted.filter((j) => !j.sizeDelta?.flagged).length} of {unresolvedCompleted.length}
              </option>
              <option value="smaller">
                All smaller than original — {unresolvedCompleted.filter((j) => !j.sizeDelta?.isLarger).length} of {unresolvedCompleted.length}
              </option>
              <option value="all">
                All unresolved completed encodes — {unresolvedCompleted.length} of {unresolvedCompleted.length}
              </option>
            </select>
          </label>

          <div className="proc-bulk-options">
            <label className="proc-bulk-checkbox">
              <input
                type="checkbox"
                checked={bulkRename}
                disabled={bulkApplying}
                onChange={(e) => setBulkRename(e.target.checked)}
              />
              <span>Rename encoded files to match original filenames (keep new extension)</span>
            </label>

            {bulkSkippedJobs.length > 0 && (
              <label className="proc-bulk-checkbox">
                <input
                  type="checkbox"
                  checked={bulkDiscardSkipped}
                  disabled={bulkApplying}
                  onChange={(e) => setBulkDiscardSkipped(e.target.checked)}
                />
                <span>
                  Also discard {bulkSkippedJobs.length} {bulkCriteria === 'smaller' ? 'larger' : 'flagged'} encoded {bulkSkippedJobs.length === 1 ? 'output' : 'outputs'} (keep originals)
                </span>
              </label>
            )}
          </div>

          <div className="proc-bulk-summary">
            <div>
              <strong>{bulkMatchedJobs.length}</strong> {bulkMatchedJobs.length === 1 ? 'original' : 'originals'} will be replaced by the encoded file
              {bulkMatchedJobs.length > 0 && bulkFreedBytes !== 0 ? (
                <span className={bulkFreedBytes >= 0 ? 'proc-delta-good' : 'proc-delta-bad'}>
                  {' '}({bulkFreedBytes >= 0 ? `frees ${formatSize(bulkFreedBytes)}` : `+${formatSize(Math.abs(bulkFreedBytes))} larger`})
                </span>
              ) : null}.
            </div>
            {bulkSkippedJobs.length > 0 && (
              <div className="proc-bulk-muted">
                {bulkDiscardSkipped
                  ? `${bulkSkippedJobs.length} ${bulkCriteria === 'smaller' ? 'larger' : 'flagged'} encoded ${bulkSkippedJobs.length === 1 ? 'file' : 'files'} will be discarded (originals kept).`
                  : `${bulkSkippedJobs.length} ${bulkCriteria === 'smaller' ? 'larger' : 'flagged'} ${bulkSkippedJobs.length === 1 ? 'encode' : 'encodes'} will be left untouched for manual review.`}
              </div>
            )}
          </div>

          {bulkMatchedJobs.length > 0 && (
            <div className="proc-bulk-preview-list">
              {bulkMatchedJobs.map((job) => (
                <div key={job.id} className="proc-bulk-preview-row">
                  <span className="proc-bulk-preview-name" title={job.sourcePath}>{job.sourceFilename}</span>
                  {job.sizeDelta && (
                    <span className={job.sizeDelta.isLarger ? 'proc-delta-bad' : 'proc-delta-good'}>
                      {job.sizeDelta.isLarger
                        ? `+${Math.abs(job.sizeDelta.savingsPercent).toFixed(1)}%`
                        : `−${job.sizeDelta.savingsPercent.toFixed(1)}%`}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="proc-bulk-footer">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={bulkApplying}
              onClick={() => setBulkModalOpen(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={bulkApplying || (bulkMatchedJobs.length === 0 && !(bulkDiscardSkipped && bulkSkippedJobs.length > 0))}
              onClick={() => void handleBulkApply()}
            >
              <CheckCheck size={14} />
              {bulkApplying
                ? 'Applying…'
                : bulkMatchedJobs.length > 0
                  ? `Keep ${bulkMatchedJobs.length} Encoded · Trash ${bulkMatchedJobs.length} Original${bulkMatchedJobs.length === 1 ? '' : 's'}`
                  : `Discard ${bulkSkippedJobs.length} Flagged Output${bulkSkippedJobs.length === 1 ? '' : 's'}`}
            </button>
          </div>
        </div>
      </ModalDialog>

      {/* Explicit Trash Original Confirmation Modal (for separate-clip splits) */}
      <ModalDialog
        open={Boolean(trashOriginalTarget)}
        onClose={() => { if (!trashingOriginal) setTrashOriginalTarget(null); }}
        ariaLabelledBy="proc-trash-orig-title"
        className="dialog-window proc-bulk-modal"
      >
        <div className="dialog-header">
          <h2 id="proc-trash-orig-title">Move Original Movie to Trash?</h2>
          <button
            type="button"
            className="dialog-close-btn"
            onClick={() => { if (!trashingOriginal) setTrashOriginalTarget(null); }}
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>
        <div className="proc-bulk-body">
          <div className="proc-bulk-summary">
            <div>
              Move <strong>{trashOriginalTarget?.sourceFilename}</strong> to the Trash?
            </div>
            <div className="proc-bulk-muted">
              Your <strong>{trashOriginalTarget?.keptClipCount ?? 0}</strong> exported clip{(trashOriginalTarget?.keptClipCount ?? 0) === 1 ? '' : 's'} will remain untouched with their custom clip names.
            </div>
          </div>
          <div className="proc-bulk-footer">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={trashingOriginal}
              onClick={() => setTrashOriginalTarget(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={trashingOriginal}
              onClick={() => void handleConfirmTrashOriginal()}
            >
              <Trash2 size={14} />
              {trashingOriginal ? 'Moving to Trash…' : 'Move Original to Trash'}
            </button>
          </div>
        </div>
      </ModalDialog>

      {/* Permanent Delete Fallback Modal (SMB/NAS volumes without Trash) */}
      <ModalDialog
        open={Boolean(permDeletePrompt)}
        onClose={() => answerPermanentDelete(false)}
        role="alertdialog"
        ariaLabelledBy="proc-perm-delete-title"
        className="dialog-window proc-bulk-modal"
      >
        <div className="dialog-header">
          <h2 id="proc-perm-delete-title">{permDeletePrompt?.title || 'Permanently delete?'}</h2>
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

      {/* Per-Job Log Viewer Modal */}
      <ModalDialog
        open={Boolean(logModalJob)}
        onClose={() => setLogModalJob(null)}
        ariaLabelledBy="proc-log-modal-title"
        className="dialog-window proc-log-modal"
      >
        <div className="dialog-header">
          <h2 id="proc-log-modal-title">
            {logModalJob ? `Encoder Log — ${logModalJob.sourceFilename}` : 'Encoder Log'}
          </h2>
          <button type="button" className="dialog-close-btn" onClick={() => setLogModalJob(null)} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div className="proc-log-body">
          <pre className="proc-log-pre">{logModalJob?.logTail || 'No log output captured.'}</pre>
        </div>
      </ModalDialog>
    </div>
  );
}
