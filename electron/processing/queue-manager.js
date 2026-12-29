// @ts-check
// Persistent, sequential/bounded-concurrency Processing Queue Manager.
// Aligned with VOBSmith's QueueView workflow: Auto-Start toggle, Start/Pause/Resume/Cancel,
// drag-and-drop & Up/Down/Top reordering, per-job logTail, atomic temp output,
// configurable size-savings flagging, and powerManager integration.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { locateBinary } = require('./binary-locator');
const { resolveOutputPath, getTempOutputPath, evaluateSizeDelta } = require('./output-naming');
const { getTool } = require('./tools');
const { writeJsonAtomic } = require('./profiles');

const QUEUE_SCHEMA_VERSION = 1;
const MAX_LOG_TAIL_CHARS = 16 * 1024;
const PROGRESS_EMIT_THROTTLE_MS = 200;

/**
 * @param {string} existing
 * @param {string} chunk
 * @returns {string}
 */
function appendLogTail(existing, chunk) {
  const combined = existing + chunk;
  if (combined.length <= MAX_LOG_TAIL_CHARS) return combined;
  return combined.slice(combined.length - MAX_LOG_TAIL_CHARS);
}

/**
 * Creates the processing queue manager.
 *
 * @param {{
 *   queueFilePath: string,
 *   profileStore: { getSettings: () => any, getProfile: (id: string) => any, listProfiles: () => any[] },
 *   powerManager?: { beginWork: () => () => void } | null,
 *   spawnProcess?: (cmd: string, args: string[], opts: any) => import('child_process').ChildProcess,
 *   locateBinaryFn?: typeof locateBinary,
 *   probeCapabilitiesFn?: (tool: any, binaryPath: string) => Promise<any>,
 *   logger?: { info: (...a: any[]) => void, warn: (...a: any[]) => void, error: (...a: any[]) => void },
 * }} deps
 */
function createProcessingQueueManager(deps) {
  const {
    queueFilePath,
    profileStore,
    powerManager = null,
    spawnProcess = spawn,
    locateBinaryFn = locateBinary,
    probeCapabilitiesFn = (tool, binaryPath) => tool.probeCapabilities(binaryPath),
    logger = console,
  } = deps;

  const events = new EventEmitter();

  /** @type {Array<any>} */
  let jobs = [];
  let isQueueRunning = false;
  let isQueuePaused = false;

  /** @type {Map<string, { child: import('child_process').ChildProcess, tempPath: string, cancelRequested: boolean, endPowerWork: (() => void) | null }>} */
  const activeProcesses = new Map();

  /** Tracks jobs that have claimed a concurrency slot (including async startup before spawn). */
  /** @type {Set<string>} */
  const activeJobIds = new Set();

  /** @type {Map<string, any>} */
  const capabilitiesCache = new Map();

  let lastProgressEmitAt = 0;

  function load() {
    try {
      if (!fs.existsSync(queueFilePath)) return;
      const parsed = JSON.parse(fs.readFileSync(queueFilePath, 'utf8'));
      if (parsed && Array.isArray(parsed.jobs)) {
        jobs = parsed.jobs.map((/** @type {any} */ job) => {
          // Recover interrupted jobs from a previous app crash/exit back to queued
          if (job.status === 'running' || job.status === 'paused') {
            if (job.tempOutputPath) safeUnlink(job.tempOutputPath);
            return {
              ...job,
              status: 'queued',
              progress: 0,
              fps: null,
              speed: null,
              etaSeconds: null,
              statusDetail: 'Recovered after restart',
              tempOutputPath: null,
            };
          }
          return job;
        });
      }
    } catch (error) {
      logger.warn('[processing-queue] Failed to load persisted queue:', error);
    }
  }

  function persist() {
    try {
      const serializable = jobs.map((job) => {
        const { _ffmpegProgress, ...clean } = job;
        return clean;
      });
      writeJsonAtomic(queueFilePath, {
        version: QUEUE_SCHEMA_VERSION,
        jobs: serializable,
      });
    } catch (error) {
      logger.warn('[processing-queue] Failed to persist queue:', error);
    }
  }

  /** @param {string | null | undefined} filePath */
  function safeUnlink(filePath) {
    if (!filePath) return;
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // Ignore cleanup errors
    }
  }

  function computeSummary() {
    let queuedCount = 0;
    let runningCount = 0;
    let completedCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;
    let flaggedCount = 0;
    let totalInputBytes = 0;
    let totalOutputBytes = 0;
    let progressSum = 0;
    let batchCount = 0;

    for (const job of jobs) {
      if (job.status === 'queued') {
        queuedCount += 1;
        batchCount += 1;
      } else if (job.status === 'running' || job.status === 'paused') {
        runningCount += 1;
        batchCount += 1;
        progressSum += Number(job.progress) || 0;
      } else if (job.status === 'completed') {
        completedCount += 1;
        batchCount += 1;
        progressSum += 1;
        totalInputBytes += Number(job.inputBytes) || 0;
        totalOutputBytes += Number(job.outputBytes) || 0;
        if (job.sizeDelta?.flagged) flaggedCount += 1;
      } else if (job.status === 'failed') {
        failedCount += 1;
      } else if (job.status === 'cancelled') {
        cancelledCount += 1;
      }
    }

    const overallProgress = batchCount > 0 ? Math.min(1, progressSum / batchCount) : 0;
    return {
      totalCount: jobs.length,
      queuedCount,
      runningCount,
      completedCount,
      failedCount,
      cancelledCount,
      flaggedCount,
      remainingCount: queuedCount + runningCount,
      overallProgress,
      totalInputBytes,
      totalOutputBytes,
      netSavedBytes: totalInputBytes - totalOutputBytes,
    };
  }

  function getSnapshot() {
    return {
      isRunning: isQueueRunning,
      isPaused: isQueuePaused,
      summary: computeSummary(),
      jobs: jobs.map((job) => {
        const { _ffmpegProgress, ...clean } = job;
        return clean;
      }),
    };
  }

  function emitState(force = true) {
    const now = Date.now();
    if (!force && now - lastProgressEmitAt < PROGRESS_EMIT_THROTTLE_MS) return;
    lastProgressEmitAt = now;
    events.emit('state-changed', getSnapshot());
  }

  /**
   * Resolves binary & capabilities for a tool, with caching per binary path.
   * @param {string} toolId
   * @param {boolean} [forceRefresh]
   */
  async function resolveToolRuntime(toolId, forceRefresh = false) {
    const tool = getTool(toolId);
    if (!tool) throw new Error(`Unknown processing tool: ${toolId}`);

    const settings = profileStore.getSettings();
    const binaryKey = toolId === 'handbrake-cli' ? 'handbrake-cli' : 'ffmpeg';
    const overridePath = toolId === 'handbrake-cli' ? settings.handbrakeCliPath : settings.ffmpegPath;

    const binaryInfo = await locateBinaryFn(binaryKey, {
      overridePath: overridePath || null,
      allowBundledFallback: binaryKey === 'ffmpeg',
      probeVersion: false,
    });

    if (!binaryInfo.found || !binaryInfo.path) {
      throw new Error(
        binaryInfo.error ||
        `${tool.label} not found. Install it (e.g. via Homebrew) or configure its path in Settings → Processing.`
      );
    }

    const cacheKey = `${toolId}::${binaryInfo.path}`;
    let capabilities = forceRefresh ? null : capabilitiesCache.get(cacheKey);
    if (!capabilities) {
      capabilities = await probeCapabilitiesFn(tool, binaryInfo.path);
      capabilitiesCache.set(cacheKey, capabilities);
    }

    return { tool, binaryInfo, capabilities };
  }

  /**
   * Enqueues one or more media items for processing.
   * @param {Array<{ id?: string, path: string, filename?: string, sizeBytes?: number, durationSecs?: number | null, videoCodec?: string | null, sourceRootDir?: string | null }>} items
   * @param {{
   *   profileId?: string,
   *   profileSnapshot?: any,
   *   destinationMode?: 'side_by_side' | 'fixed_folder',
   *   outputDir?: string,
   *   preserveSubfolders?: boolean,
   *   filenamePattern?: string,
   *   overwritePolicy?: 'keep_both' | 'overwrite' | 'ask',
   *   sampleStartSec?: number | null,
   *   sampleDurationSec?: number | null,
   *   autoStart?: boolean,
   * }} [options]
   */
  function enqueueJobs(items, options = {}) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const settings = profileStore.getSettings();
    const profile = options.profileSnapshot
      ? options.profileSnapshot
      : profileStore.getProfile(options.profileId || settings.defaultProfileId);
    if (!profile) {
      throw new Error(`Processing profile not found: ${options.profileId || settings.defaultProfileId}`);
    }

    const destinationMode = options.destinationMode || settings.destinationMode;
    const outputDir = options.outputDir !== undefined ? options.outputDir : settings.outputDir;
    const preserveSubfolders = options.preserveSubfolders !== undefined
      ? options.preserveSubfolders
      : settings.preserveSubfolders;
    const filenamePattern = options.filenamePattern || settings.filenamePattern;
    const overwritePolicy = options.overwritePolicy || settings.overwritePolicy;

    // Reserve existing queued/running output paths so batch items never collide with each other.
    /** @type {Set<string>} */
    const reservedPaths = new Set();
    for (const existing of jobs) {
      if (existing.outputPath && (existing.status === 'queued' || existing.status === 'running' || existing.status === 'paused')) {
        reservedPaths.add(path.resolve(existing.outputPath));
      }
    }

    const created = [];
    for (const item of items) {
      if (!item || !item.path) continue;
      let inputBytes = Number(item.sizeBytes) || 0;
      if (inputBytes <= 0) {
        try {
          inputBytes = fs.statSync(item.path).size;
        } catch {
          inputBytes = 0;
        }
      }

      const extension = profile.container || 'mkv';
      const codecLabel = profile.processingMode === 'remux'
        ? 'remux'
        : (profile.videoCodec || 'hevc');

      const resolvedOut = resolveOutputPath({
        sourcePath: item.path,
        sourceRootDir: item.sourceRootDir || null,
        destinationMode,
        outputDir,
        preserveSubfolders,
        filenamePattern,
        overwritePolicy,
        codecLabel,
        profileName: profile.name,
        extension,
        reservedPaths,
      });
      reservedPaths.add(path.resolve(resolvedOut.outputPath));

      const job = {
        id: `job-${crypto.randomUUID()}`,
        mediaId: item.id || null,
        sourcePath: item.path,
        sourceFilename: item.filename || path.basename(item.path),
        sourceVideoCodec: item.videoCodec || null,
        durationSecs: item.durationSecs ?? null,
        inputBytes,
        outputBytes: null,
        outputPath: resolvedOut.outputPath,
        tempOutputPath: null,
        hasOutputConflict: resolvedOut.hasConflict,
        profileId: profile.id,
        profileName: profile.name,
        profileSnapshot: { ...profile },
        toolId: profile.toolId,
        sampleStartSec: options.sampleStartSec ?? null,
        sampleDurationSec: options.sampleDurationSec ?? null,
        status: 'queued',
        statusDetail: 'Queued',
        resolution: null,
        progress: 0,
        fps: null,
        speed: null,
        etaSeconds: null,
        sizeDelta: null,
        errorMessage: null,
        logTail: '',
        createdAt: Date.now(),
        startedAt: null,
        completedAt: null,
      };
      jobs.push(job);
      created.push(job);
    }

    persist();
    emitState(true);

    const shouldAutoStart = options.autoStart !== undefined ? options.autoStart : settings.autoStartQueue;
    if (shouldAutoStart && !isQueuePaused) {
      startQueue();
    }

    return created;
  }

  function startQueue() {
    isQueueRunning = true;
    if (isQueuePaused) {
      resumeQueue();
      return getSnapshot();
    }
    emitState(true);
    void pumpQueue();
    return getSnapshot();
  }

  function pauseQueue() {
    isQueuePaused = true;
    for (const [jobId, proc] of activeProcesses.entries()) {
      const job = jobs.find((j) => j.id === jobId);
      if (job && job.status === 'running') {
        job.status = 'paused';
        job.statusDetail = 'Paused';
      }
      if (process.platform !== 'win32' && proc.child.pid) {
        try {
          proc.child.kill('SIGSTOP');
        } catch {
          // Process may have already exited
        }
      }
    }
    persist();
    emitState(true);
    return getSnapshot();
  }

  function resumeQueue() {
    isQueuePaused = false;
    isQueueRunning = true;
    for (const [jobId, proc] of activeProcesses.entries()) {
      const job = jobs.find((j) => j.id === jobId);
      if (job && job.status === 'paused') {
        job.status = 'running';
        job.statusDetail = 'Resuming…';
      }
      if (process.platform !== 'win32' && proc.child.pid) {
        try {
          proc.child.kill('SIGCONT');
        } catch {
          // Ignore
        }
      }
    }
    persist();
    emitState(true);
    void pumpQueue();
    return getSnapshot();
  }

  async function pumpQueue() {
    if (!isQueueRunning || isQueuePaused) return;
    const maxConcurrency = profileStore.getSettings().maxConcurrency || 1;

    while (isQueueRunning && !isQueuePaused && activeJobIds.size < maxConcurrency) {
      const nextJob = jobs.find((j) => j.status === 'queued');
      if (!nextJob) break;
      activeJobIds.add(nextJob.id);
      nextJob.status = 'running';
      nextJob.statusDetail = 'Starting…';
      void runJob(nextJob);
    }

    if (activeJobIds.size === 0 && !jobs.some((j) => j.status === 'queued')) {
      const wasRunning = isQueueRunning;
      isQueueRunning = false;
      emitState(true);
      if (wasRunning) {
        events.emit('queue-completed', getSnapshot());
      }
    }
  }

  /**
   * Executes a single queued job.
   * @param {any} job
   */
  async function runJob(job) {
    const settings = profileStore.getSettings();
    job.status = 'running';
    job.statusDetail = 'Starting…';
    job.startedAt = Date.now();
    job.errorMessage = null;
    job.progress = 0;
    job.logTail = '';
    job._ffmpegProgress = {};

    let tempPath = getTempOutputPath(job.outputPath, job.id);
    if (settings.stageInLocalTemp) {
      const stagingDir = (settings.localTempDir && settings.localTempDir.trim())
        ? settings.localTempDir.trim()
        : path.join(os.tmpdir(), 'videocull-encode-staging');
      fs.mkdirSync(stagingDir, { recursive: true });
      tempPath = path.join(stagingDir, path.basename(tempPath));
    }
    job.tempOutputPath = tempPath;
    persist();
    emitState(true);

    const endPowerWork = powerManager ? powerManager.beginWork() : null;

    try {
      const { tool, binaryInfo, capabilities } = await resolveToolRuntime(job.toolId);
      fs.mkdirSync(path.dirname(job.outputPath), { recursive: true });

      const binaryPath = /** @type {string} */ (binaryInfo.path);
      const { args } = tool.buildCommand(job, job.profileSnapshot, tempPath, capabilities);
      job.logTail = appendLogTail(job.logTail, `$ ${binaryPath} ${args.join(' ')}\n`);

      const child = spawnProcess(binaryPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const procEntry = { child, tempPath, cancelRequested: false, endPowerWork };
      activeProcesses.set(job.id, procEntry);

      let stdoutBuf = '';
      let stderrBuf = '';

      /**
       * @param {string} chunkStr
       * @param {boolean} isStderr
       */
      const handleLines = (chunkStr, isStderr) => {
        job.logTail = appendLogTail(job.logTail, chunkStr);
        if (isStderr) {
          stderrBuf += chunkStr;
          const parts = stderrBuf.split(/\r\n|\n|\r/);
          stderrBuf = parts.pop() || '';
          for (const line of parts) processOutputLine(tool, job, line);
        } else {
          stdoutBuf += chunkStr;
          const parts = stdoutBuf.split(/\r\n|\n|\r/);
          stdoutBuf = parts.pop() || '';
          for (const line of parts) processOutputLine(tool, job, line);
        }
      };

      if (child.stdout) {
        child.stdout.on('data', (/** @type {Buffer} */ buf) => handleLines(buf.toString('utf8'), false));
      }
      if (child.stderr) {
        child.stderr.on('data', (/** @type {Buffer} */ buf) => handleLines(buf.toString('utf8'), true));
      }

      const exitCode = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (/** @type {number | null} */ code) => resolve(code));
      });

      // Flush trailing line buffers
      if (stdoutBuf.trim()) processOutputLine(tool, job, stdoutBuf);
      if (stderrBuf.trim()) processOutputLine(tool, job, stderrBuf);

      activeProcesses.delete(job.id);

      if (procEntry.cancelRequested) {
        safeUnlink(tempPath);
        job.status = 'cancelled';
        job.statusDetail = 'Cancelled';
        job.tempOutputPath = null;
        job.completedAt = Date.now();
      } else if (exitCode === 0) {
        // Atomic rename when on same volume; safe copy-to-dest-temp + atomic rename across volumes (e.g. local SSD -> SMB NAS)
        try {
          fs.renameSync(tempPath, job.outputPath);
        } catch (renameErr) {
          if (/** @type {any} */ (renameErr)?.code === 'EXDEV') {
            job.statusDetail = 'Copying to destination…';
            emitState(true);
            const destTempPath = getTempOutputPath(job.outputPath, job.id);
            try {
              await fs.promises.copyFile(tempPath, destTempPath);
              fs.renameSync(destTempPath, job.outputPath);
              safeUnlink(tempPath);
            } catch (copyErr) {
              safeUnlink(destTempPath);
              throw copyErr;
            }
          } else {
            throw renameErr;
          }
        }
        job.tempOutputPath = null;

        // Optionally preserve original modified timestamp
        if (settings.preserveOriginalTimestamp) {
          try {
            const srcStat = fs.statSync(job.sourcePath);
            fs.utimesSync(job.outputPath, srcStat.atime, srcStat.mtime);
          } catch {
            // Non-fatal
          }
        }

        let outputBytes = 0;
        try {
          outputBytes = fs.statSync(job.outputPath).size;
        } catch {
          outputBytes = 0;
        }

        job.outputBytes = outputBytes;
        job.sizeDelta = evaluateSizeDelta(job.inputBytes, outputBytes, settings.minSavingsPercent);
        job.progress = 1;
        job.status = 'completed';
        job.statusDetail = job.sizeDelta.flagged
          ? (job.sizeDelta.isLarger ? 'Completed (Larger than original)' : `Completed (Savings below ${settings.minSavingsPercent}%)`)
          : 'Completed';
        job.etaSeconds = 0;
        job.completedAt = Date.now();
      } else {
        safeUnlink(tempPath);
        job.tempOutputPath = null;
        job.status = 'failed';
        job.statusDetail = `Exited with code ${exitCode}`;
        job.errorMessage = `Process exited with code ${exitCode}`;
        job.completedAt = Date.now();
      }
    } catch (error) {
      activeProcesses.delete(job.id);
      safeUnlink(tempPath);
      job.tempOutputPath = null;
      job.status = 'failed';
      job.statusDetail = 'Failed';
      job.errorMessage = error instanceof Error ? error.message : String(error);
      job.completedAt = Date.now();
    } finally {
      activeJobIds.delete(job.id);
      if (endPowerWork) endPowerWork();
      persist();
      emitState(true);
      void pumpQueue();
    }
  }

  /**
   * @param {any} tool
   * @param {any} job
   * @param {string} line
   */
  function processOutputLine(tool, job, line) {
    const update = tool.parseProgress(line, job);
    if (!update) return;
    if (typeof update.progress === 'number') job.progress = update.progress;
    if (typeof update.fps === 'number') job.fps = update.fps;
    if (typeof update.speed === 'number') job.speed = update.speed;
    if (typeof update.etaSeconds === 'number') job.etaSeconds = update.etaSeconds;
    if (typeof update.statusDetail === 'string') job.statusDetail = update.statusDetail;
    emitState(false);
  }

  /** @param {string} jobId */
  function cancelJob(jobId) {
    const job = jobs.find((j) => j.id === jobId);
    if (!job) return getSnapshot();

    const proc = activeProcesses.get(jobId);
    if (proc) {
      proc.cancelRequested = true;
      // Resume first if SIGSTOPped so it can receive SIGTERM cleanly
      if (process.platform !== 'win32' && proc.child.pid) {
        try { proc.child.kill('SIGCONT'); } catch { /* ignore */ }
      }
      try {
        proc.child.kill('SIGTERM');
      } catch {
        // Ignore
      }
      setTimeout(() => {
        if (activeProcesses.has(jobId)) {
          try { proc.child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, 3000).unref();
    } else if (job.status === 'queued') {
      job.status = 'cancelled';
      job.statusDetail = 'Cancelled';
      job.completedAt = Date.now();
      persist();
      emitState(true);
    }
    return getSnapshot();
  }

  /** @param {string} jobId */
  function retryJob(jobId) {
    const job = jobs.find((j) => j.id === jobId);
    if (!job || (job.status !== 'failed' && job.status !== 'cancelled')) return getSnapshot();
    job.status = 'queued';
    job.statusDetail = 'Queued';
    job.progress = 0;
    job.fps = null;
    job.speed = null;
    job.etaSeconds = null;
    job.errorMessage = null;
    job.sizeDelta = null;
    job.startedAt = null;
    job.completedAt = null;
    persist();
    emitState(true);
    if (isQueueRunning && !isQueuePaused) void pumpQueue();
    return getSnapshot();
  }

  /** @param {string} jobId */
  function removeJob(jobId) {
    if (activeProcesses.has(jobId)) {
      cancelJob(jobId);
    }
    jobs = jobs.filter((j) => j.id !== jobId);
    persist();
    emitState(true);
    return getSnapshot();
  }

  /**
   * Reorders queued jobs according to an array of queued job IDs.
   * Non-queued jobs stay in their relative positions.
   * @param {string[]} orderedQueuedIds
   */
  function reorderQueue(orderedQueuedIds) {
    if (!Array.isArray(orderedQueuedIds) || orderedQueuedIds.length === 0) return getSnapshot();
    const queuedMap = new Map();
    for (const j of jobs) {
      if (j.status === 'queued') queuedMap.set(j.id, j);
    }
    /** @type {any[]} */
    const reorderedQueued = [];
    for (const id of orderedQueuedIds) {
      const found = queuedMap.get(id);
      if (found) {
        reorderedQueued.push(found);
        queuedMap.delete(id);
      }
    }
    // Append any queued jobs not explicitly listed
    for (const remaining of queuedMap.values()) {
      reorderedQueued.push(remaining);
    }

    let qIdx = 0;
    jobs = jobs.map((j) => (j.status === 'queued' ? reorderedQueued[qIdx++] : j));
    persist();
    emitState(true);
    return getSnapshot();
  }

  /**
   * Moves a queued job 'up', 'down', or 'top' among queued jobs.
   * @param {string} jobId
   * @param {'up' | 'down' | 'top'} direction
   */
  function moveJob(jobId, direction) {
    const queuedIds = jobs.filter((j) => j.status === 'queued').map((j) => j.id);
    const idx = queuedIds.indexOf(jobId);
    if (idx < 0) return getSnapshot();

    if (direction === 'top' && idx > 0) {
      queuedIds.splice(idx, 1);
      queuedIds.unshift(jobId);
    } else if (direction === 'up' && idx > 0) {
      [queuedIds[idx - 1], queuedIds[idx]] = [queuedIds[idx], queuedIds[idx - 1]];
    } else if (direction === 'down' && idx < queuedIds.length - 1) {
      [queuedIds[idx], queuedIds[idx + 1]] = [queuedIds[idx + 1], queuedIds[idx]];
    } else {
      return getSnapshot();
    }
    return reorderQueue(queuedIds);
  }

  function clearFinished() {
    jobs = jobs.filter((j) => j.status === 'queued' || j.status === 'running' || j.status === 'paused');
    persist();
    emitState(true);
    return getSnapshot();
  }

  function clearAll() {
    for (const jobId of Array.from(activeProcesses.keys())) {
      cancelJob(jobId);
    }
    jobs = [];
    isQueueRunning = false;
    isQueuePaused = false;
    persist();
    emitState(true);
    return getSnapshot();
  }

  /** Returns all completed output file paths (for CompareView streaming allowlist). */
  function getCompletedOutputPaths() {
    return jobs
      .filter((j) => j.status === 'completed' && j.outputPath)
      .map((j) => j.outputPath);
  }

  /** @param {string} jobId */
  function getJob(jobId) {
    return jobs.find((j) => j.id === jobId) || null;
  }

  /**
   * Checks whether a path belongs to a completed processing job output (for video:// and reveal allowlist).
   * @param {string} filePath
   */
  function isAllowedProcessingPath(filePath) {
    if (!filePath) return false;
    const resolved = path.resolve(filePath);
    return jobs.some(
      (j) => (j.outputPath && path.resolve(j.outputPath) === resolved)
        || (j.sourcePath && path.resolve(j.sourcePath) === resolved)
    );
  }

  /**
   * Marks a completed job's post-encode resolution ('kept_encoded' | 'kept_both' | 'discarded_encoded').
   * @param {string} jobId
   * @param {'kept_encoded' | 'kept_both' | 'discarded_encoded'} resolution
   * @param {string} [updatedOutputPath]
   */
  function markJobResolution(jobId, resolution, updatedOutputPath) {
    const job = jobs.find((j) => j.id === jobId);
    if (!job) return getSnapshot();
    job.resolution = resolution;
    if (updatedOutputPath) {
      job.outputPath = updatedOutputPath;
    }
    persist();
    emitState(true);
    return getSnapshot();
  }

  function clearCapabilitiesCache() {
    capabilitiesCache.clear();
  }

  /** Graceful shutdown hook for Electron app quit. */
  function shutdown() {
    isQueueRunning = false;
    for (const [jobId, proc] of activeProcesses.entries()) {
      proc.cancelRequested = true;
      if (process.platform !== 'win32' && proc.child.pid) {
        try { proc.child.kill('SIGCONT'); } catch { /* ignore */ }
      }
      try { proc.child.kill('SIGKILL'); } catch { /* ignore */ }
      safeUnlink(proc.tempPath);
      activeProcesses.delete(jobId);
      activeJobIds.delete(jobId);
    }
    activeJobIds.clear();
    if (profileStore.getSettings().clearQueueOnExit) {
      jobs = [];
    }
    persist();
  }

  load();

  return {
    events,
    getSnapshot,
    enqueueJobs,
    startQueue,
    pauseQueue,
    resumeQueue,
    cancelJob,
    retryJob,
    removeJob,
    reorderQueue,
    moveJob,
    clearFinished,
    clearAll,
    getJob,
    isAllowedProcessingPath,
    markJobResolution,
    getCompletedOutputPaths,
    clearCapabilitiesCache,
    shutdown,
  };
}

module.exports = {
  QUEUE_SCHEMA_VERSION,
  appendLogTail,
  createProcessingQueueManager,
};
