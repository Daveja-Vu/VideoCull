import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';

const {
  locateBinary,
  findInPath,
  findHandBrakeGuiPresetsFile,
} = require('../../electron/processing/binary-locator');
const {
  expandFilenamePattern,
  resolveOutputPath,
  getTempOutputPath,
  evaluateSizeDelta,
} = require('../../electron/processing/output-naming');
const {
  handbrakeCliTool,
  extractPresetsFromHandBrakeJson,
  parseHandBrakePresetListOutput,
  parseHandBrakeVideoEncoders,
  resolveHandBrakeEncoder,
  parseHandBrakeProgressLine,
} = require('../../electron/processing/tools/handbrake-cli');
const {
  ffmpegVideoTool,
  parseFfmpegEncoders,
  resolveFfmpegVideoEncoder,
  parseFfmpegProgressLine,
} = require('../../electron/processing/tools/ffmpeg-video');
const { createProfileStore, BUILT_IN_PROFILES } = require('../../electron/processing/profiles');
const { createProcessingQueueManager } = require('../../electron/processing/queue-manager');
const { parseFrameRate, applyProcessingDecision } = require('../../electron/processing/post-encode');
const { chooseSampleWindow } = require('../../electron/processing/sample-runner');
const {
  normalizeClipRanges,
  totalClipsDuration,
  buildConcatListFile,
  buildFfmetadataChapters,
  buildConcatCommandArgs,
} = require('../../electron/processing/clip-concat');

describe('processing/binary-locator', () => {
  it('prefers override -> homebrew -> PATH -> bundled fallback', async () => {
    const existing = new Set([
      '/custom/ffmpeg',
      '/opt/homebrew/bin/ffmpeg',
      '/bundled/ffmpeg',
    ]);
    const isExecutable = (p) => existing.has(p);

    const r1 = await locateBinary('ffmpeg', {
      overridePath: '/custom/ffmpeg',
      platform: 'darwin',
      probeVersion: false,
      isExecutable,
      bundledPaths: { ffmpeg: '/bundled/ffmpeg' },
    });
    expect(r1).toMatchObject({ found: true, path: '/custom/ffmpeg', source: 'override' });

    const r2 = await locateBinary('ffmpeg', {
      platform: 'darwin',
      probeVersion: false,
      isExecutable,
      bundledPaths: { ffmpeg: '/bundled/ffmpeg' },
    });
    expect(r2).toMatchObject({ found: true, path: '/opt/homebrew/bin/ffmpeg', source: 'homebrew' });

    const r3 = await locateBinary('ffmpeg', {
      platform: 'darwin',
      probeVersion: false,
      env: { PATH: '/extra/bin' },
      isExecutable: (p) => p === '/extra/bin/ffmpeg' || p === '/bundled/ffmpeg',
      bundledPaths: { ffmpeg: '/bundled/ffmpeg' },
    });
    expect(r3).toMatchObject({ found: true, path: '/extra/bin/ffmpeg', source: 'path' });

    const r4 = await locateBinary('ffmpeg', {
      platform: 'darwin',
      probeVersion: false,
      env: { PATH: '' },
      isExecutable: (p) => p === '/bundled/ffmpeg',
      bundledPaths: { ffmpeg: '/bundled/ffmpeg' },
    });
    expect(r4).toMatchObject({ found: true, path: '/bundled/ffmpeg', source: 'bundled' });
  });

  it('reports missing when HandBrakeCLI is not installed', async () => {
    const res = await locateBinary('handbrake-cli', {
      platform: 'darwin',
      probeVersion: false,
      env: { PATH: '' },
      isExecutable: () => false,
    });
    expect(res).toMatchObject({ found: false, path: null, source: 'missing' });
  });

  it('finds executables in Windows PATH with .exe extension', () => {
    const found = findInPath('handbrake-cli', {
      platform: 'win32',
      env: { PATH: 'C:\\Tools;D:\\Bin' },
      isExecutable: (p) => p === 'D:\\Bin\\HandBrakeCLI.exe',
    });
    expect(found).toBe('D:\\Bin\\HandBrakeCLI.exe');
  });

  it('locates macOS HandBrake UserPresets.json', () => {
    const expected = path.join('/Users/alice', 'Library', 'Application Support', 'HandBrake', 'UserPresets.json');
    const found = findHandBrakeGuiPresetsFile({
      platform: 'darwin',
      homeDir: '/Users/alice',
      exists: (p) => p === expected,
    });
    expect(found).toBe(expected);
  });
});

describe('processing/output-naming', () => {
  it('expands filename tokens and sanitizes unsafe characters', () => {
    const out = expandFilenamePattern('{name}_{codec}_{profile}.{ext}', {
      name: 'clip01',
      codec: 'hevc',
      profile: 'My/Weird:Preset*',
      ext: 'MKV',
    });
    expect(out).toBe('clip01_hevc_My_Weird_Preset_.mkv');
  });

  it('resolves side-by-side with auto-numbering on conflict and never overwrites source', () => {
    const taken = new Set([path.resolve('/videos/clip_hevc.mkv')]);
    const res = resolveOutputPath({
      sourcePath: '/videos/clip.mov',
      destinationMode: 'side_by_side',
      filenamePattern: '{name}_{codec}.{ext}',
      overwritePolicy: 'keep_both',
      codecLabel: 'hevc',
      extension: 'mkv',
      pathExists: (p) => taken.has(path.resolve(p)),
    });
    expect(res.outputPath).toBe(path.join('/videos', 'clip_hevc (1).mkv'));
    expect(res.hasConflict).toBe(true);
    expect(res.conflictResolvedByRename).toBe(true);

    // Even under 'overwrite', never overwrite source in-place
    const sameAsSource = resolveOutputPath({
      sourcePath: '/videos/clip.mp4',
      destinationMode: 'side_by_side',
      filenamePattern: '{name}.{ext}',
      overwritePolicy: 'overwrite',
      codecLabel: 'hevc',
      extension: 'mp4',
      pathExists: () => false,
    });
    expect(sameAsSource.outputPath).toBe(path.join('/videos', 'clip (1).mp4'));
  });

  it('preserves subfolder structure in fixed_folder mode', () => {
    const res = resolveOutputPath({
      sourcePath: '/lib/2026/trip/beach.mov',
      sourceRootDir: '/lib',
      destinationMode: 'fixed_folder',
      outputDir: '/encoded',
      preserveSubfolders: true,
      filenamePattern: '{name}_{codec}.{ext}',
      codecLabel: 'hevc',
      extension: 'mkv',
      pathExists: () => false,
    });
    expect(res.outputPath).toBe(path.join('/encoded', '2026', 'trip', 'beach_hevc.mkv'));
  });

  it('builds atomic temp path keeping final container extension', () => {
    const tmp = getTempOutputPath('/out/movie_hevc.mkv', 'job-12345678-abcd');
    expect(tmp).toBe(path.join('/out', 'movie_hevc.videocull-tmp.job-1234.mkv'));
  });

  it('evaluates size deltas against configurable savings threshold', () => {
    expect(evaluateSizeDelta(1000, 1050, 0)).toMatchObject({
      isLarger: true,
      flagged: true,
      flagReason: 'larger_than_original',
      savingsPercent: -5,
    });
    expect(evaluateSizeDelta(1000, 950, 0)).toMatchObject({
      isLarger: false,
      flagged: false,
      flagReason: null,
      savingsPercent: 5,
    });
    expect(evaluateSizeDelta(1000, 950, 10)).toMatchObject({
      isLarger: false,
      isBelowThreshold: true,
      flagged: true,
      flagReason: 'below_savings_threshold',
      savingsPercent: 5,
    });
    expect(evaluateSizeDelta(1000, 400, 10)).toMatchObject({
      flagged: false,
      savingsPercent: 60,
    });
  });
});

describe('processing/tools/handbrake-cli', () => {
  it('extracts nested presets from HandBrake UserPresets JSON', () => {
    const json = {
      PresetList: [
        {
          Folder: true,
          PresetName: 'My Presets',
          ChildrenArray: [
            {
              PresetName: '4K HEVC Archive',
              PresetDescription: 'Custom VT 10-bit',
              FileFormat: 'av_mkv',
              VideoEncoder: 'vt_h265_10bit',
              Folder: false,
              ChildrenArray: [],
            },
          ],
        },
      ],
    };
    const presets = extractPresetsFromHandBrakeJson(json);
    expect(presets).toEqual([
      {
        name: '4K HEVC Archive',
        category: 'My Presets',
        description: 'Custom VT 10-bit',
        fileFormat: 'mkv',
        videoCodec: 'hevc',
        isUserPreset: true,
      },
    ]);
  });

  it('parses --preset-list and --help encoders output', () => {
    const presetList = [
      '[12:00:00] hb_init: starting',
      'General/',
      '    Fast 1080p30',
      '        H.264 video in an MP4 container.',
      'Matroska/',
      '    H.265 MKV 1080p30',
      '        H.265 video in an MKV container.',
    ].join('\n');
    const parsed = parseHandBrakePresetListOutput(presetList);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ name: 'Fast 1080p30', category: 'General', fileFormat: 'mp4' });
    expect(parsed[1]).toMatchObject({ name: 'H.265 MKV 1080p30', category: 'Matroska', fileFormat: 'mkv' });

    const encoders = parseHandBrakeVideoEncoders('  -e, --encoder  x264, x265_10bit, vt_h265_10bit, svt_av1_10bit');
    expect(encoders).toEqual(['vt_h265_10bit', 'x265_10bit', 'x264', 'svt_av1_10bit']);
  });

  it('resolves cross-machine encoders and builds GUI/JSON/structured commands', () => {
    expect(resolveHandBrakeEncoder(
      { videoCodec: 'hevc', encoderBackend: 'hardware', use10Bit: true },
      ['vt_h265_10bit', 'x265_10bit'],
      'darwin'
    )).toMatchObject({ encoder: 'vt_h265_10bit', isHardware: true, is10Bit: true });

    expect(resolveHandBrakeEncoder(
      { videoCodec: 'hevc', encoderBackend: 'hardware', use10Bit: true },
      ['nvenc_h265_10bit', 'x265_10bit'],
      'win32'
    )).toMatchObject({ encoder: 'nvenc_h265_10bit', isHardware: true, is10Bit: true });

    // macOS AV1 hardware falls back to SVT-AV1 software
    expect(resolveHandBrakeEncoder(
      { videoCodec: 'av1', encoderBackend: 'hardware', use10Bit: true },
      ['vt_h265_10bit', 'svt_av1_10bit'],
      'darwin'
    )).toMatchObject({ encoder: 'svt_av1_10bit', isHardware: false, is10Bit: true });

    const guiCmd = handbrakeCliTool.buildCommand(
      { sourcePath: '/in/a.mov', sampleStartSec: 30, sampleDurationSec: 10 },
      { handbrakeMode: 'gui_preset', handbrakePresetName: 'My Custom HEVC', container: 'mkv' },
      '/out/a.tmp.mkv'
    );
    expect(guiCmd.args).toContain('--preset-import-gui');
    expect(guiCmd.args).toContain('My Custom HEVC');
    expect(guiCmd.args).toContain('--start-at');
    expect(guiCmd.args).toContain('seconds:30');
    expect(guiCmd.args).toContain('--stop-at');
    expect(guiCmd.args).toContain('seconds:10');

    const jsonCmd = handbrakeCliTool.buildCommand(
      { sourcePath: '/in/a.mov' },
      { handbrakeMode: 'json_preset', handbrakePresetFile: '/presets/mine.json', handbrakePresetName: 'Exported' },
      '/out/a.tmp.mp4'
    );
    expect(jsonCmd.args).toContain('--preset-import-file');
    expect(jsonCmd.args).toContain('/presets/mine.json');
  });

  it('parses HandBrakeCLI progress lines', () => {
    const p = parseHandBrakeProgressLine('Encoding: task 1 of 1, 42.35 % (125.40 fps, avg 118.20 fps, ETA 00h01m23s)');
    expect(p).toMatchObject({
      progress: 0.4235,
      fps: 125.4,
      avgFps: 118.2,
      etaSeconds: 83,
    });
  });
});

describe('processing/tools/ffmpeg-video', () => {
  it('parses encoder list and resolves platform hardware/software encoders', () => {
    const out = [
      ' V..... hevc_videotoolbox    VideoToolbox H.265 Encoder',
      ' V..... libx265              libx265 H.265 / HEVC',
      ' V..... libsvtav1            SVT-AV1',
      ' A..... aac_at               aac (AudioToolbox)',
    ].join('\n');
    const encoders = parseFfmpegEncoders(out);
    expect(encoders).toEqual(['hevc_videotoolbox', 'libx265', 'libsvtav1', 'aac_at']);

    expect(resolveFfmpegVideoEncoder(
      { videoCodec: 'hevc', encoderBackend: 'hardware' },
      encoders,
      'darwin'
    )).toMatchObject({ encoder: 'hevc_videotoolbox', isHardware: true, family: 'videotoolbox' });

    expect(resolveFfmpegVideoEncoder(
      { videoCodec: 'av1', encoderBackend: 'hardware' },
      encoders,
      'darwin'
    )).toMatchObject({ encoder: 'libsvtav1', isHardware: false, family: 'software' });
  });

  it('builds remux and encode commands and parses -progress pipe:1', () => {
    const remux = ffmpegVideoTool.buildCommand(
      { sourcePath: '/in/a.mov' },
      { processingMode: 'remux', container: 'mkv' },
      '/out/a.tmp.mkv'
    );
    expect(remux.args).toContain('-c');
    expect(remux.args).toContain('copy');

    const job = { durationSecs: 100 };
    expect(parseFfmpegProgressLine('out_time_us=50000000', job)).toBeNull();
    expect(parseFfmpegProgressLine('fps=120.5', job)).toBeNull();
    expect(parseFfmpegProgressLine('speed=2.5x', job)).toBeNull();
    const update = parseFfmpegProgressLine('progress=continue', job);
    expect(update).toMatchObject({
      progress: 0.5,
      fps: 120.5,
      speed: 2.5,
      etaSeconds: 20,
    });
  });
});

describe('processing/profiles & queue-manager', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-proc-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists settings, custom profiles, and supports JSON export/import', () => {
    const storePath = path.join(tmpDir, 'profiles.json');
    const store = createProfileStore(storePath);
    expect(store.listProfiles().length).toBe(BUILT_IN_PROFILES.length);

    store.updateSettings({ minSavingsPercent: 12, autoStartQueue: true });
    const saved = store.saveProfile({
      name: 'My GUI Preset',
      toolId: 'handbrake-cli',
      handbrakeMode: 'gui_preset',
      handbrakePresetName: 'Apple 4K HEVC',
    });
    expect(saved.isBuiltIn).toBe(false);

    const exported = store.exportProfilesJson();
    const store2 = createProfileStore(path.join(tmpDir, 'profiles-2.json'));
    const imported = store2.importProfilesJson(exported);
    expect(imported.imported).toBe(1);
    expect(imported.profiles[0].name).toBe('My GUI Preset');

    // Reload original store from disk
    const reloaded = createProfileStore(storePath);
    expect(reloaded.getSettings().minSavingsPercent).toBe(12);
    expect(reloaded.listProfiles().some((p) => p.name === 'My GUI Preset')).toBe(true);

    // Importing an exported HandBrake preset JSON file directly
    const hbExportJson = JSON.stringify({
      PresetList: [
        {
          Folder: true,
          PresetName: 'Custom',
          ChildrenArray: [
            { PresetName: 'My 4K HEVC', FileFormat: 'av_mkv' },
            { PresetName: 'Web 1080p MP4', FileFormat: 'av_mp4' },
          ],
        },
      ],
    });
    const hbImported = store2.importProfilesJson(hbExportJson);
    expect(hbImported.imported).toBe(2);
    expect(hbImported.profiles[0]).toMatchObject({
      name: 'My 4K HEVC',
      toolId: 'handbrake-cli',
      handbrakeMode: 'json_preset',
      handbrakePresetName: 'My 4K HEVC',
      container: 'mkv',
    });
    expect(fs.existsSync(hbImported.profiles[0].handbrakePresetFile)).toBe(true);
    expect(hbImported.profiles[1].container).toBe('mp4');
  });

  it('runs a queued job atomically, flags low savings, supports reorder/cancel/recovery', async () => {
    const store = createProfileStore(path.join(tmpDir, 'profiles.json'));
    store.updateSettings({ minSavingsPercent: 10, autoStartQueue: false, preserveOriginalTimestamp: false });

    const srcA = path.join(tmpDir, 'clipA.mov');
    const srcB = path.join(tmpDir, 'clipB.mov');
    fs.writeFileSync(srcA, Buffer.alloc(1000, 1));
    fs.writeFileSync(srcB, Buffer.alloc(1000, 2));

    let powerWorkCount = 0;
    const powerManager = {
      beginWork: () => {
        powerWorkCount += 1;
        return () => { powerWorkCount -= 1; };
      },
    };

    // Mock spawnProcess that writes an output file slightly smaller (only 5% smaller -> triggers 10% flag)
    const spawnProcess = (_bin, args) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 99999;
      child.kill = () => {
        setImmediate(() => child.emit('close', 1));
      };
      const outIdx = args.indexOf('-o');
      const tempOutPath = outIdx >= 0 ? args[outIdx + 1] : args[args.length - 1];
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from('Encoding: task 1 of 1, 50.00 % (100.00 fps, avg 100.00 fps, ETA 00h00m05s)\n'));
        fs.writeFileSync(tempOutPath, Buffer.alloc(950, 3));
        child.emit('close', 0);
      });
      return child;
    };

    const queuePath = path.join(tmpDir, 'queue.json');
    const qm = createProcessingQueueManager({
      queueFilePath: queuePath,
      profileStore: store,
      powerManager,
      spawnProcess,
      locateBinaryFn: async (tool) => ({ tool, found: true, path: '/mock/HandBrakeCLI', source: 'homebrew', version: '1.11.2' }),
      probeCapabilitiesFn: async () => ({ toolId: 'handbrake-cli', encoders: ['vt_h265_10bit'], presets: [] }),
    });

    const created = qm.enqueueJobs([
      { id: 'v1', path: srcA, filename: 'clipA.mov', sizeBytes: 1000, durationSecs: 20 },
      { id: 'v2', path: srcB, filename: 'clipB.mov', sizeBytes: 1000, durationSecs: 20 },
    ]);
    expect(created).toHaveLength(2);

    // Move second job to top before starting
    qm.moveJob(created[1].id, 'top');
    expect(qm.getSnapshot().jobs[0].id).toBe(created[1].id);

    const completedPromise = new Promise((resolve) => {
      qm.events.once('queue-completed', resolve);
    });
    qm.startQueue();
    const finalSnap = await completedPromise;

    expect(powerWorkCount).toBe(0);
    expect(finalSnap.summary.completedCount).toBe(2);
    expect(finalSnap.summary.flaggedCount).toBe(2);
    expect(finalSnap.jobs[0].sizeDelta).toMatchObject({
      flagged: true,
      flagReason: 'below_savings_threshold',
      savingsPercent: 5,
    });
    expect(fs.existsSync(finalSnap.jobs[0].outputPath)).toBe(true);
    expect(finalSnap.jobs[0].tempOutputPath).toBeNull();
  });

  it('applies keep_encoded (with stem rename), keep_original, and keep_both decisions cleanly', async () => {
    expect(parseFrameRate('30000/1001')).toBe(29.97);
    expect(parseFrameRate('60/1')).toBe(60);

    const orig = path.join(tmpDir, 'vacation.mov');
    const enc = path.join(tmpDir, 'vacation_hevc.mkv');
    fs.writeFileSync(orig, 'orig');
    fs.writeFileSync(enc, 'encoded');

    const trashed = [];
    const trashItemFn = async (p) => {
      trashed.push(p);
      fs.unlinkSync(p);
    };

    const keepRes = await applyProcessingDecision({
      job: { id: 'j1', sourcePath: orig, outputPath: enc },
      decision: 'keep_encoded',
      renameToOriginalStem: true,
      trashItemFn,
    });
    expect(keepRes.ok).toBe(true);
    expect(keepRes.renamed).toBe(true);
    expect(keepRes.finalEncodedPath).toBe(path.join(tmpDir, 'vacation.mkv'));
    expect(trashed).toEqual([orig]);
    expect(fs.existsSync(path.join(tmpDir, 'vacation.mkv'))).toBe(true);

    // keep_original trashes encoded file
    const orig2 = path.join(tmpDir, 'clip2.mov');
    const enc2 = path.join(tmpDir, 'clip2_hevc.mkv');
    fs.writeFileSync(orig2, 'orig2');
    fs.writeFileSync(enc2, 'enc2');
    const discardRes = await applyProcessingDecision({
      job: { id: 'j2', sourcePath: orig2, outputPath: enc2 },
      decision: 'keep_original',
      trashItemFn,
    });
    expect(discardRes.ok).toBe(true);
    expect(fs.existsSync(orig2)).toBe(true);
    expect(fs.existsSync(enc2)).toBe(false);

    // 10-second sample window selection
    expect(chooseSampleWindow(120)).toEqual({ sampleStartSec: 48, sampleDurationSec: 10 });
    expect(chooseSampleWindow(16)).toEqual({ sampleStartSec: 3, sampleDurationSec: 10 });
    expect(chooseSampleWindow(7)).toEqual({ sampleStartSec: 0, sampleDurationSec: 7 });
    expect(chooseSampleWindow(null)).toEqual({ sampleStartSec: 0, sampleDurationSec: 10 });
  });

  it('supports single-clip trim commands, {clip} naming, and combined multi-clip HandBrake + FFmpeg concat with chapters', async () => {
    // clip-concat helpers
    const normalized = normalizeClipRanges([
      { startSecs: 5, endSecs: 15.5, label: 'Intro' },
      { startSecs: 10, endSecs: 10, label: 'Invalid zero-length' },
      { startSecs: 30, endSecs: 45, label: 'Highlight' },
    ]);
    expect(normalized).toHaveLength(2);
    expect(totalClipsDuration(normalized)).toBeCloseTo(25.5, 2);

    const concatTxt = buildConcatListFile(["/tmp/a'b.mkv", '/tmp/c.mkv']);
    expect(concatTxt).toContain("file '/tmp/a'\\''b.mkv'");
    expect(concatTxt).toContain("file '/tmp/c.mkv'");

    const chaptersMeta = buildFfmetadataChapters(normalized);
    expect(chaptersMeta).toContain(';FFMETADATA1');
    expect(chaptersMeta).toContain('START=0\nEND=10500\ntitle=Intro');
    expect(chaptersMeta).toContain('START=10500\nEND=25500\ntitle=Highlight');

    const concatArgs = buildConcatCommandArgs({
      concatListPath: '/tmp/concat.txt',
      outputPath: '/tmp/out.mp4',
      container: 'mp4',
      chaptersMetadataPath: '/tmp/chapters.ffmeta',
    });
    expect(concatArgs).toContain('-f');
    expect(concatArgs).toContain('concat');
    expect(concatArgs).toContain('-map_chapters');
    expect(concatArgs).toContain('+faststart');

    // Single-clip commands
    const hbClip = handbrakeCliTool.buildCommand(
      { sourcePath: '/in/movie.mov', clipStartSecs: 12.5, clipEndSecs: 27.5 },
      { handbrakeMode: 'structured', videoCodec: 'hevc', container: 'mkv' },
      '/out/tmp.mkv'
    );
    expect(hbClip.args).toContain('--start-at');
    expect(hbClip.args).toContain('seconds:12.5');
    expect(hbClip.args).toContain('--stop-at');
    expect(hbClip.args).toContain('seconds:15');

    const ffClip = ffmpegVideoTool.buildCommand(
      { sourcePath: '/in/movie.mov', clipStartSecs: 12.5, clipEndSecs: 27.5 },
      { processingMode: 'remux', container: 'mkv' },
      '/out/tmp.mkv'
    );
    expect(ffClip.args).toContain('-ss');
    expect(ffClip.args).toContain('12.5');
    expect(ffClip.args).toContain('-t');
    expect(ffClip.args).toContain('15');
    expect(ffClip.args).toContain('copy');

    // {clip} naming token auto-appends when clipLabel is provided; custom clip label can be used directly as filename
    expect(expandFilenamePattern('{name}_{codec}.{ext}', {
      name: 'vacation',
      codec: 'hevc',
      clip: 'Clip 1',
      ext: 'mkv',
    })).toBe('vacation_Clip 1_hevc.mkv');

    expect(resolveOutputPath({
      sourcePath: '/videos/BigMovie.mov',
      destinationMode: 'side_by_side',
      filenamePattern: '{name}_{codec}.{ext}',
      codecLabel: 'remux',
      clipLabel: 'My Video - Scene 1',
      useClipLabelAsFilename: true,
      extension: 'mkv',
      pathExists: () => false,
    }).outputPath).toBe(path.join('/videos', 'My Video - Scene 1.mkv'));

    // End-to-end combined multi-clip queue execution (2 HandBrake segments -> 1 FFmpeg concat with chapters)
    const store = createProfileStore(path.join(tmpDir, 'profiles-clips.json'));
    store.updateSettings({ autoStartQueue: false, preserveOriginalTimestamp: false });

    const src = path.join(tmpDir, 'longvideo.mov');
    fs.writeFileSync(src, Buffer.alloc(2000, 1));

    const invocations = [];
    const spawnProcess = (bin, args) => {
      invocations.push({ bin, args });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 88888;
      child.kill = () => setImmediate(() => child.emit('close', 1));
      const outIdx = args.indexOf('-o');
      const targetOut = outIdx >= 0 ? args[outIdx + 1] : args[args.length - 1];
      setImmediate(() => {
        if (bin.includes('HandBrakeCLI')) {
          child.stdout.emit('data', Buffer.from('Encoding: task 1 of 1, 100.00 % (100.00 fps, avg 100.00 fps, ETA 00h00m00s)\n'));
        }
        fs.writeFileSync(targetOut, Buffer.alloc(400, 7));
        child.emit('close', 0);
      });
      return child;
    };

    const qm = createProcessingQueueManager({
      queueFilePath: path.join(tmpDir, 'queue-clips.json'),
      profileStore: store,
      spawnProcess,
      locateBinaryFn: async (tool) => ({
        tool,
        found: true,
        path: tool === 'handbrake-cli' ? '/mock/HandBrakeCLI' : '/mock/ffmpeg',
        source: 'homebrew',
        version: 'mock',
      }),
      probeCapabilitiesFn: async () => ({ toolId: 'handbrake-cli', encoders: ['vt_h265_10bit'], presets: [] }),
    });

    const created = qm.enqueueJobs([{
      id: 'v-clip',
      path: src,
      filename: 'longvideo.mov',
      sizeBytes: 2000,
      durationSecs: 120,
      combinedClips: normalized,
      addClipChapters: true,
    }]);
    expect(created).toHaveLength(1);
    expect(created[0].combinedClips).toHaveLength(2);

    const done = new Promise((resolve) => qm.events.once('queue-completed', resolve));
    qm.startQueue();
    const snap = await done;

    expect(snap.summary.completedCount).toBe(1);
    expect(invocations).toHaveLength(3); // 2 HandBrakeCLI segments + 1 FFmpeg concat
    expect(invocations[0].bin).toBe('/mock/HandBrakeCLI');
    expect(invocations[1].bin).toBe('/mock/HandBrakeCLI');
    expect(invocations[2].bin).toBe('/mock/ffmpeg');
    expect(invocations[2].args).toContain('concat');
    expect(invocations[2].args).toContain('-map_chapters');
    expect(fs.existsSync(snap.jobs[0].outputPath)).toBe(true);
  });
});

describe('processing/scene-detect', () => {
  const {
    buildSceneDetectArgs,
    parseBlackDetectOutput,
    parseScdetOutput,
    parseSilenceDetectOutput,
    parseFfmpegStderrTime,
    filterBlackGapsBySilence,
    filterCutPointsBySilence,
    mergeAdjacentGaps,
    gapsToClips,
    cutPointsToClips,
  } = require('../../electron/processing/scene-detect');

  it('builds blackdetect args with unified CPU -skip_frame noref, adaptive fps, and optional silencedetect', () => {
    const fastDip = buildSceneDetectArgs('/v/movie.mkv', { minBlackDurationSecs: 0.25, highConfidenceSilence: false });
    expect(fastDip).toContain('-sn');
    expect(fastDip).toContain('-dn');
    expect(fastDip).toContain('-an');
    expect(fastDip).not.toContain('-hwaccel');
    expect(fastDip[fastDip.indexOf('-skip_frame') + 1]).toBe('noref');
    expect(fastDip[fastDip.indexOf('-vf') + 1]).toBe('setpts=PTS-STARTPTS,fps=8,scale=160:-2:flags=fast_bilinear,blackdetect=d=0.25:pic_th=0.95:pix_th=0.1');

    const standard = buildSceneDetectArgs('/v/movie.mkv', { minBlackDurationSecs: 0.5 });
    expect(standard[standard.indexOf('-vf') + 1]).toBe('setpts=PTS-STARTPTS,fps=5,scale=160:-2:flags=fast_bilinear,blackdetect=d=0.5:pic_th=0.95:pix_th=0.1');

    const withSilence = buildSceneDetectArgs('/v/movie.mkv', { minBlackDurationSecs: 1.0, highConfidenceSilence: true });
    expect(withSilence).not.toContain('-an');
    expect(withSilence[withSilence.indexOf('-vf') + 1]).toBe('setpts=PTS-STARTPTS,fps=4,scale=160:-2:flags=fast_bilinear,blackdetect=d=1:pic_th=0.95:pix_th=0.1');
    expect(withSilence[withSilence.indexOf('-af') + 1]).toBe('asetpts=PTS-STARTPTS,silencedetect=noise=-35dB:d=0.4');
  });

  it('parses blackdetect, silencedetect, and ffmpeg time progress accurately', () => {
    const stderr = [
      '[blackdetect @ 0x1] black_start:0 black_end:1.5 black_duration:1.5',
      '[silencedetect @ 0x2] silence_start: 0.1',
      '[silencedetect @ 0x2] silence_end: 1.8 | silence_duration: 1.7',
      '[blackdetect @ 0x1] black_start:45.2 black_end:46.1 black_duration:0.9',
      '[blackdetect @ 0x1] black_start:95.0 black_end:96.5 black_duration:1.5',
      '[silencedetect @ 0x2] silence_start: 94.8',
      '[silencedetect @ 0x2] silence_end: 96.9 | silence_duration: 2.1',
      'frame= 3000 fps=400 q=-0.0 size=N/A time=00:01:40.25 bitrate=N/A speed=16.0x',
    ].join('\n');

    const blacks = parseBlackDetectOutput(stderr);
    const silences = parseSilenceDetectOutput(stderr, 150);
    expect(blacks).toHaveLength(3);
    expect(silences).toHaveLength(2);
    expect(parseFfmpegStderrTime(stderr)).toBeCloseTo(100.25, 2);

    const highConf = filterBlackGapsBySilence(blacks, silences, 0.5);
    expect(highConf).toHaveLength(2);
    expect(highConf.map((g) => g.start)).toEqual([0, 95]);
  });

  it('merges adjacent black gaps, strips leading/trailing black, and filters short slivers', () => {
    const gaps = [
      { start: 0, end: 2.0 },        // leading black
      { start: 40.0, end: 41.0 },
      { start: 41.3, end: 42.5 },    // within 0.5s of previous -> merges to 40.0..42.5
      { start: 50.0, end: 51.0 },    // leaves a 7.5s sliver (42.5..50.0) -> filtered out at min 30s
      { start: 118.0, end: 120.0 },  // trailing black
    ];

    const merged = mergeAdjacentGaps(gaps, 0.5);
    expect(merged).toHaveLength(4);
    expect(merged[1]).toEqual({ start: 40, end: 42.5 });

    const clips = gapsToClips(gaps, 120, 30);
    expect(clips).toEqual([
      { startSecs: 2, endSecs: 40, label: 'Clip 01' },
      { startSecs: 51, endSecs: 118, label: 'Clip 02' },
    ]);
  });

  it('supports hard-cut scdet args, parsing, silence filtering, and contiguous min-spaced clips', () => {
    const args = buildSceneDetectArgs('/v/comp.mp4', { detectionMode: 'cuts', cutThreshold: 14 });
    expect(args).not.toContain('-hwaccel');
    expect(args[args.indexOf('-skip_frame') + 1]).toBe('noref');
    expect(args[args.indexOf('-vf') + 1]).toBe('setpts=PTS-STARTPTS,fps=4,scale=160:-2:flags=fast_bilinear,scdet=t=14');

    const stderr = [
      '[scdet @ 0x1] lavfi.scd.mafd: 16.1, lavfi.scd.score: 22.5, lavfi.scd.time: 35.0',
      '[scdet @ 0x1] lavfi.scd.mafd: 15.0, lavfi.scd.score: 18.0, lavfi.scd.time: 40.0', // too close to 35.0 at min 30s
      '[scdet @ 0x1] lavfi.scd.mafd: 19.2, lavfi.scd.score: 25.4, lavfi.scd.time: 80.5',
      '[scdet @ 0x1] lavfi.scd.mafd: 14.8, lavfi.scd.score: 19.0, lavfi.scd.time: 115.0', // too close to end (120)
    ].join('\n');

    const cuts = parseScdetOutput(stderr);
    expect(cuts).toEqual([35, 40, 80.5, 115]);

    const silenceFiltered = filterCutPointsBySilence(cuts, [{ start: 34.7, end: 35.4 }, { start: 80.2, end: 81.0 }], 0.5);
    expect(silenceFiltered).toEqual([35, 80.5]);

    const clips = cutPointsToClips(cuts, 120, 30);
    expect(clips).toEqual([
      { startSecs: 0, endSecs: 35, label: 'Clip 01' },
      { startSecs: 35, endSecs: 80.5, label: 'Clip 02' },
      { startSecs: 80.5, endSecs: 120, label: 'Clip 03' },
    ]);
  });
});
