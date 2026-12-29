import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  FolderOpen,
  Plus,
  Copy,
  Trash2,
  Edit3,
  Download,
  Upload,
  FlaskConical,
  X,
} from 'lucide-react';
import useStore from '../../store';
import { isPhotoPath } from '../../utils';
import type {
  HandBrakePresetInfo,
  ProcessingProfile,
  ProcessingSettings,
  ProcessingToolsStatus,
} from '../../types';
import { SettingRow, SwitchRow } from '../SettingRow';
import './ProcessingQueueSettings.css';

function createBlankProfile(toolId: 'handbrake-cli' | 'ffmpeg-video' = 'handbrake-cli'): Partial<ProcessingProfile> {
  return {
    name: toolId === 'handbrake-cli' ? 'Custom HandBrake Profile' : 'Custom FFmpeg Profile',
    isBuiltIn: false,
    toolId,
    mediaType: 'video',
    processingMode: 'encode',
    handbrakeMode: toolId === 'handbrake-cli' ? 'gui_preset' : 'structured',
    handbrakePresetName: '',
    handbrakePresetFile: '',
    videoCodec: 'hevc',
    encoderBackend: 'hardware',
    use10Bit: true,
    hardwareQuality: 62,
    softwareQualityRF: 20,
    softwarePreset: 'medium',
    container: 'mkv',
    audioCodec: 'aac',
    audioBitrateKbps: 192,
    includeAllAudioTracks: false,
    preserveChapters: true,
    passthroughSubtitles: false,
    cropMode: 'none',
    extraArgs: '',
  };
}

function summarizeProfile(p: ProcessingProfile): string {
  if (p.toolId === 'handbrake-cli') {
    if (p.handbrakeMode === 'gui_preset') {
      return `HandBrake GUI Preset${p.handbrakePresetName ? ` · ${p.handbrakePresetName}` : ''}`;
    }
    if (p.handbrakeMode === 'json_preset') {
      return `HandBrake JSON${p.handbrakePresetName ? ` · ${p.handbrakePresetName}` : ''}`;
    }
  }
  if (p.processingMode === 'remux') {
    return `Lossless Remux · ${p.container.toUpperCase()}`;
  }
  const backend = p.encoderBackend === 'hardware' ? 'HW' : 'SW';
  const depth = p.use10Bit && !(p.videoCodec === 'avc' && p.encoderBackend === 'hardware') ? '10-bit' : '8-bit';
  const q = p.encoderBackend === 'hardware' ? `Q${p.hardwareQuality}` : `RF ${p.softwareQualityRF}`;
  return `${p.videoCodec.toUpperCase()} ${depth} · ${backend} · ${q} · ${p.container.toUpperCase()}`;
}

function previewFilename(pattern: string): string {
  const base = (pattern || '{name}_{codec}.{ext}').trim() || '{name}_{codec}.{ext}';
  let out = base
    .replace(/\{name\}/gi, 'vacation_clip')
    .replace(/\{codec\}/gi, 'hevc')
    .replace(/\{profile\}/gi, 'Archival HEVC')
    .replace(/\{ext\}/gi, 'mkv');
  if (!out.toLowerCase().endsWith('.mkv')) out += '.mkv';
  return out;
}

export default function ProcessingQueueSettings() {
  const pushToast = useStore((s) => s.pushToast);
  const profiles = useStore((s) => s.processingProfiles);
  const settings = useStore((s) => s.processingSettings);
  const refreshProcessingState = useStore((s) => s.refreshProcessingState);
  const setProcessingSettings = useStore((s) => s.setProcessingSettings);

  const [toolsStatus, setToolsStatus] = useState<ProcessingToolsStatus | null>(null);
  const [probingTools, setProbingTools] = useState(false);
  const [editingProfile, setEditingProfile] = useState<Partial<ProcessingProfile> | null>(null);
  const [jsonFilePresets, setJsonFilePresets] = useState<HandBrakePresetInfo[]>([]);
  const [runningSample, setRunningSample] = useState(false);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const sampleCandidate = useStore((s) => s.videos.find((v) => !isPhotoPath(v.path)) ?? null);
  const openCompare = useStore((s) => s.openCompare);
  const setIsSettingsModalOpen = useStore((s) => s.setIsSettingsModalOpen);

  const loadTools = useCallback(async (forceRefresh = false) => {
    if (!window.electronAPI?.processingGetToolsStatus) return;
    setProbingTools(true);
    try {
      const status = await window.electronAPI.processingGetToolsStatus(forceRefresh);
      setToolsStatus(status);
    } catch (err) {
      console.warn('[processing-settings] Failed to probe tools:', err);
    } finally {
      setProbingTools(false);
    }
  }, []);

  useEffect(() => {
    void refreshProcessingState();
    void loadTools(false);
  }, [refreshProcessingState, loadTools]);

  const updateSetting = useCallback(async <K extends keyof ProcessingSettings>(key: K, value: ProcessingSettings[K]) => {
    if (!window.electronAPI?.processingUpdateSettings) return;
    try {
      const updated = await window.electronAPI.processingUpdateSettings({ [key]: value });
      setProcessingSettings(updated);
      if (key === 'handbrakeCliPath' || key === 'ffmpegPath' || key === 'ffprobePath') {
        void loadTools(true);
      }
    } catch (err) {
      pushToast({
        title: 'Could not save processing setting',
        detail: err instanceof Error ? err.message : String(err),
        kind: 'error',
      });
    }
  }, [loadTools, pushToast, setProcessingSettings]);

  const handleBrowseBinary = async (tool: 'handbrake-cli' | 'ffmpeg' | 'ffprobe', settingKey: 'handbrakeCliPath' | 'ffmpegPath' | 'ffprobePath') => {
    const picked = await window.electronAPI?.processingSelectToolBinary?.(tool);
    if (picked) {
      await updateSetting(settingKey, picked);
    }
  };

  const handleBrowseOutputDir = async () => {
    const picked = await window.electronAPI?.selectDirectory?.();
    if (picked) {
      await updateSetting('outputDir', picked);
    }
  };

  const handleBrowseLocalTempDir = async () => {
    const picked = await window.electronAPI?.selectDirectory?.();
    if (picked) {
      await updateSetting('localTempDir', picked);
    }
  };

  const handleBrowsePresetJson = async () => {
    const res = await window.electronAPI?.processingSelectHandBrakePresetFile?.();
    if (!res) return;
    if (res.error) {
      pushToast({ title: 'Could not read HandBrake preset JSON', detail: res.error, kind: 'error' });
      return;
    }
    setJsonFilePresets(res.presets || []);
    setEditingProfile((prev) => ({
      ...prev,
      handbrakePresetFile: res.path,
      handbrakePresetName: res.presets?.[0]?.name || prev?.handbrakePresetName || '',
    }));
  };

  const handleTestProfileSample = async () => {
    if (!editingProfile || !sampleCandidate || !window.electronAPI?.processingRunSample || runningSample) return;
    setRunningSample(true);
    try {
      const res = await window.electronAPI.processingRunSample({
        sourcePath: sampleCandidate.path,
        durationSecs: sampleCandidate.durationSecs,
        profileOverride: editingProfile,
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
      setIsSettingsModalOpen(false);
      openCompare(sampleCandidate.id, sampleVideo.id, {
        externalVideos: {
          [sampleCandidate.id]: sampleCandidate,
          [sampleVideo.id]: sampleVideo,
        },
        isSampleCompare: true,
        initialTimeSecs: startSec,
        initialOffsetBSecs: -startSec,
        paneLabels: { a: 'Original', b: '10s Sample' },
        title: `10s Sample (${editingProfile.name || 'Profile'}): ${sampleCandidate.filename}`,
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

  const handleSaveProfile = async () => {
    if (!editingProfile || !window.electronAPI?.processingSaveProfile) return;
    if (!editingProfile.name?.trim()) {
      pushToast({ title: 'Profile name required', kind: 'warning' });
      return;
    }
    if (
      editingProfile.toolId === 'handbrake-cli'
      && (editingProfile.handbrakeMode === 'gui_preset' || editingProfile.handbrakeMode === 'json_preset')
      && !editingProfile.handbrakePresetName?.trim()
    ) {
      pushToast({ title: 'Select a HandBrake preset name', kind: 'warning' });
      return;
    }
    try {
      await window.electronAPI.processingSaveProfile(editingProfile);
      await refreshProcessingState();
      setEditingProfile(null);
      setJsonFilePresets([]);
      pushToast({ title: `Saved profile "${editingProfile.name}"`, kind: 'success' });
    } catch (err) {
      pushToast({
        title: 'Could not save profile',
        detail: err instanceof Error ? err.message : String(err),
        kind: 'error',
      });
    }
  };

  const handleDeleteProfile = async (profile: ProcessingProfile) => {
    if (profile.isBuiltIn || !window.electronAPI?.processingDeleteProfile) return;
    await window.electronAPI.processingDeleteProfile(profile.id);
    await refreshProcessingState();
    pushToast({ title: `Deleted profile "${profile.name}"`, kind: 'info' });
  };

  const handleDuplicateProfile = (profile: ProcessingProfile) => {
    setEditingProfile({
      ...profile,
      id: undefined,
      isBuiltIn: false,
      name: `${profile.name} (Copy)`,
    });
    setJsonFilePresets([]);
  };

  const handleExportProfiles = async () => {
    const json = await window.electronAPI?.processingExportProfiles?.();
    if (!json) return;
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'videocull-processing-profiles.json';
    a.click();
    URL.revokeObjectURL(url);
    pushToast({ title: 'Exported custom profiles', kind: 'success' });
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !window.electronAPI?.processingImportProfiles) return;
    try {
      const text = await file.text();
      const res = await window.electronAPI.processingImportProfiles(text);
      await refreshProcessingState();
      pushToast({
        title: `Imported ${res.imported} ${res.imported === 1 ? 'profile' : 'profiles'}`,
        kind: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Profile import failed',
        detail: err instanceof Error ? err.message : String(err),
        kind: 'error',
      });
    }
  };

  const hbUserPresets = useMemo(
    () => toolsStatus?.capabilities.handbrakeCli?.userPresets ?? [],
    [toolsStatus],
  );
  const hbBuiltInPresets = useMemo(
    () => (toolsStatus?.capabilities.handbrakeCli?.presets ?? []).filter((p) => !p.isUserPreset),
    [toolsStatus],
  );

  if (!settings) {
    return null;
  }

  return (
    <div className="proc-settings-root">
      {/* External Encoding Tools */}
      <section className="settings-subsection settings-section-divider">
        <div className="proc-section-header">
          <div>
            <h3 className="settings-subsection-title">External Encoding Tools</h3>
            <span className="help-text">
              Decoupled from VideoCull. Auto-detects Homebrew and system installs, or set a custom binary path.
            </span>
          </div>
          <button
            type="button"
            className="btn btn-outline proc-btn-sm"
            onClick={() => void loadTools(true)}
            disabled={probingTools}
          >
            <RefreshCw size={13} className={probingTools ? 'proc-spin' : ''} />
            {probingTools ? 'Detecting…' : 'Re-detect'}
          </button>
        </div>

        <div className="settings-card proc-tools-list">
          {(
            [
              { key: 'handbrakeCli' as const, tool: 'handbrake-cli' as const, label: 'HandBrakeCLI', settingKey: 'handbrakeCliPath' as const },
              { key: 'ffmpeg' as const, tool: 'ffmpeg' as const, label: 'FFmpeg', settingKey: 'ffmpegPath' as const },
              { key: 'ffprobe' as const, tool: 'ffprobe' as const, label: 'FFprobe', settingKey: 'ffprobePath' as const },
            ]
          ).map(({ key, tool, label, settingKey }) => {
            const info = toolsStatus?.binaries[key];
            const overrideVal = settings[settingKey] || '';
            return (
              <div key={key} className="proc-tool-row">
                <div className="proc-tool-meta">
                  <div className="proc-tool-title-line">
                    <span className="settings-row-label">{label}</span>
                    {info?.found ? (
                      <span className={`proc-badge proc-badge-ok`}>
                        <CheckCircle2 size={12} />
                        {info.source}
                        {info.version ? ` · ${info.version}` : ''}
                      </span>
                    ) : (
                      <span className="proc-badge proc-badge-warn">
                        <AlertTriangle size={12} />
                        Not found
                      </span>
                    )}
                  </div>
                  <div className="proc-tool-path-line">
                    <input
                      type="text"
                      className="proc-path-input"
                      value={overrideVal}
                      placeholder={info?.path || `Auto-detect ${label} (e.g. /opt/homebrew/bin/${label})`}
                      onChange={(e) => void updateSetting(settingKey, e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-outline proc-btn-sm"
                      onClick={() => void handleBrowseBinary(tool, settingKey)}
                    >
                      <FolderOpen size={13} />
                      Browse
                    </button>
                    {overrideVal && (
                      <button
                        type="button"
                        className="btn btn-ghost proc-btn-sm"
                        title="Clear override and use auto-detect"
                        onClick={() => void updateSetting(settingKey, '')}
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>
                  {info?.error && <span className="proc-error-text">{info.error}</span>}
                </div>
              </div>
            );
          })}
          {toolsStatus && (!toolsStatus.binaries.handbrakeCli.found || toolsStatus.binaries.ffmpeg.source === 'bundled') && (
            <p className="help-text proc-install-hint">
              Tip (macOS): run <code>brew install handbrake ffmpeg</code> to install full-featured external encoders with HEVC, AV1, and HandBrake preset support.
            </p>
          )}
        </div>
      </section>

      {/* Encoding Profiles */}
      <section className="settings-subsection settings-section-divider">
        <div className="proc-section-header">
          <div>
            <h3 className="settings-subsection-title">Encoding Profiles</h3>
            <span className="help-text">
              Use your existing HandBrake GUI / JSON presets or create custom HandBrakeCLI &amp; FFmpeg profiles.
            </span>
          </div>
          <div className="proc-header-actions">
            <button
              type="button"
              className="btn btn-outline proc-btn-sm"
              onClick={() => importInputRef.current?.click()}
              title="Import VideoCull profiles JSON or an exported HandBrake preset (.json) file"
            >
              <Upload size={13} />
              Import JSON
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={(e) => void handleImportFile(e)}
            />
            <button
              type="button"
              className="btn btn-outline proc-btn-sm"
              onClick={() => void handleExportProfiles()}
              title="Export custom profiles JSON"
            >
              <Download size={13} />
              Export
            </button>
            <button
              type="button"
              className="btn btn-primary proc-btn-sm"
              onClick={() => {
                setEditingProfile(createBlankProfile('handbrake-cli'));
                setJsonFilePresets([]);
              }}
            >
              <Plus size={13} />
              New Profile
            </button>
          </div>
        </div>

        <div className="settings-card proc-profiles-list">
          {profiles.map((profile) => (
            <div key={profile.id} className="proc-profile-row">
              <div className="proc-profile-info">
                <div className="proc-profile-name-line">
                  <span className="proc-profile-name">{profile.name}</span>
                  <span className="proc-badge proc-badge-neutral">
                    {profile.toolId === 'handbrake-cli' ? 'HandBrakeCLI' : 'FFmpeg'}
                  </span>
                  {profile.isBuiltIn && <span className="proc-badge proc-badge-muted">Built-in</span>}
                  {settings.defaultProfileId === profile.id && (
                    <span className="proc-badge proc-badge-ok">Default</span>
                  )}
                </div>
                <span className="help-text">{summarizeProfile(profile)}</span>
              </div>
              <div className="proc-profile-actions">
                {settings.defaultProfileId !== profile.id && (
                  <button
                    type="button"
                    className="btn btn-ghost proc-btn-xs"
                    onClick={() => void updateSetting('defaultProfileId', profile.id)}
                  >
                    Set Default
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost proc-btn-xs"
                  title="Duplicate profile"
                  onClick={() => handleDuplicateProfile(profile)}
                >
                  <Copy size={13} />
                </button>
                {!profile.isBuiltIn && (
                  <>
                    <button
                      type="button"
                      className="btn btn-ghost proc-btn-xs"
                      title="Edit profile"
                      onClick={() => {
                        setEditingProfile({ ...profile });
                        setJsonFilePresets([]);
                      }}
                    >
                      <Edit3 size={13} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost proc-btn-xs proc-danger-btn"
                      title="Delete profile"
                      onClick={() => void handleDeleteProfile(profile)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>

        {/* Inline Profile Editor */}
        {editingProfile && (
          <div className="settings-card proc-profile-editor">
            <div className="proc-editor-header">
              <strong>{editingProfile.id ? 'Edit Profile' : 'New Encoding Profile'}</strong>
              <button type="button" className="btn btn-ghost proc-btn-xs" onClick={() => setEditingProfile(null)}>
                <X size={14} />
              </button>
            </div>

            <div className="proc-editor-grid">
              <label className="proc-field">
                <span>Profile Name</span>
                <input
                  type="text"
                  value={editingProfile.name || ''}
                  onChange={(e) => setEditingProfile((p) => ({ ...p, name: e.target.value }))}
                  placeholder="e.g. 4K HEVC Archive"
                />
              </label>

              <label className="proc-field">
                <span>Tool</span>
                <select
                  value={editingProfile.toolId || 'handbrake-cli'}
                  onChange={(e) => {
                    const nextTool = e.target.value as 'handbrake-cli' | 'ffmpeg-video';
                    setEditingProfile((p) => ({
                      ...p,
                      toolId: nextTool,
                      handbrakeMode: nextTool === 'handbrake-cli' ? (p?.handbrakeMode || 'gui_preset') : 'structured',
                    }));
                  }}
                >
                  <option value="handbrake-cli">HandBrakeCLI</option>
                  <option value="ffmpeg-video">FFmpeg Video</option>
                </select>
              </label>

              {editingProfile.toolId === 'handbrake-cli' && (
                <label className="proc-field proc-field-full">
                  <span>HandBrake Mode</span>
                  <select
                    value={editingProfile.handbrakeMode || 'gui_preset'}
                    onChange={(e) => setEditingProfile((p) => ({
                      ...p,
                      handbrakeMode: e.target.value as 'gui_preset' | 'json_preset' | 'structured',
                    }))}
                  >
                    <option value="gui_preset">Existing HandBrake GUI / Built-in Preset (--preset-import-gui)</option>
                    <option value="json_preset">Exported HandBrake JSON Preset File (--preset-import-file)</option>
                    <option value="structured">VideoCull Structured Settings (Codec / Quality / Audio)</option>
                  </select>
                </label>
              )}

              {/* HandBrake GUI Preset Picker */}
              {editingProfile.toolId === 'handbrake-cli' && editingProfile.handbrakeMode === 'gui_preset' && (
                <label className="proc-field proc-field-full">
                  <span>HandBrake Preset</span>
                  <div className="proc-inline-row">
                    <select
                      value={editingProfile.handbrakePresetName || ''}
                      onChange={(e) => {
                        const selectedName = e.target.value;
                        const match = [...hbUserPresets, ...hbBuiltInPresets].find((p) => p.name === selectedName);
                        setEditingProfile((p) => ({
                          ...p,
                          handbrakePresetName: selectedName,
                          container: (match?.fileFormat === 'mp4' || match?.fileFormat === 'mkv') ? match.fileFormat : p?.container,
                        }));
                      }}
                    >
                      <option value="">Select a preset…</option>
                      {hbUserPresets.length > 0 && (
                        <optgroup label="Your HandBrake GUI Presets">
                          {hbUserPresets.map((p) => (
                            <option key={`user-${p.name}`} value={p.name}>
                              {p.category ? `${p.category} / ${p.name}` : p.name}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {hbBuiltInPresets.length > 0 && (
                        <optgroup label="HandBrake Built-in Presets">
                          {hbBuiltInPresets.map((p) => (
                            <option key={`builtin-${p.name}`} value={p.name}>
                              {p.category ? `${p.category} / ${p.name}` : p.name}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>
                    <input
                      type="text"
                      value={editingProfile.handbrakePresetName || ''}
                      onChange={(e) => setEditingProfile((p) => ({ ...p, handbrakePresetName: e.target.value }))}
                      placeholder="Or type exact preset name"
                    />
                  </div>
                  {hbUserPresets.length === 0 && (
                    <span className="help-text">
                      Don&apos;t see your custom HandBrake GUI presets? On macOS, HandBrake.app stores user presets in a sandboxed container that HandBrakeCLI can&apos;t read directly. In HandBrake, choose <strong>Presets → Export…</strong> and click <strong>Import JSON</strong> above (or select <em>Exported HandBrake JSON Preset File</em>).
                    </span>
                  )}
                </label>
              )}

              {/* HandBrake JSON File Preset Picker */}
              {editingProfile.toolId === 'handbrake-cli' && editingProfile.handbrakeMode === 'json_preset' && (
                <>
                  <label className="proc-field proc-field-full">
                    <span>HandBrake Preset JSON File</span>
                    <div className="proc-inline-row">
                      <input
                        type="text"
                        value={editingProfile.handbrakePresetFile || ''}
                        onChange={(e) => setEditingProfile((p) => ({ ...p, handbrakePresetFile: e.target.value }))}
                        placeholder="/path/to/MyPresets.json"
                      />
                      <button type="button" className="btn btn-outline proc-btn-sm" onClick={() => void handleBrowsePresetJson()}>
                        <FolderOpen size={13} />
                        Browse JSON
                      </button>
                    </div>
                  </label>
                  <label className="proc-field proc-field-full">
                    <span>Preset Name inside JSON</span>
                    {jsonFilePresets.length > 0 ? (
                      <select
                        value={editingProfile.handbrakePresetName || ''}
                        onChange={(e) => setEditingProfile((p) => ({ ...p, handbrakePresetName: e.target.value }))}
                      >
                        {jsonFilePresets.map((p) => (
                          <option key={p.name} value={p.name}>
                            {p.category ? `${p.category} / ${p.name}` : p.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        value={editingProfile.handbrakePresetName || ''}
                        onChange={(e) => setEditingProfile((p) => ({ ...p, handbrakePresetName: e.target.value }))}
                        placeholder="Exact PresetName from the JSON file"
                      />
                    )}
                  </label>
                </>
              )}

              {/* Structured Encoding Controls (FFmpeg or HandBrake Structured) */}
              {(editingProfile.toolId !== 'handbrake-cli' || editingProfile.handbrakeMode === 'structured') && (
                <>
                  {editingProfile.toolId === 'ffmpeg-video' && (
                    <label className="proc-field">
                      <span>Mode</span>
                      <select
                        value={editingProfile.processingMode || 'encode'}
                        onChange={(e) => setEditingProfile((p) => ({ ...p, processingMode: e.target.value as 'encode' | 'remux' }))}
                      >
                        <option value="encode">Encode Video</option>
                        <option value="remux">Lossless Remux (Stream Copy)</option>
                      </select>
                    </label>
                  )}

                  {editingProfile.processingMode !== 'remux' && (
                    <>
                      <label className="proc-field">
                        <span>Video Codec</span>
                        <select
                          value={editingProfile.videoCodec || 'hevc'}
                          onChange={(e) => setEditingProfile((p) => ({ ...p, videoCodec: e.target.value as 'hevc' | 'avc' | 'av1' }))}
                        >
                          <option value="hevc">HEVC (H.265)</option>
                          <option value="avc">AVC (H.264)</option>
                          <option value="av1">AV1</option>
                        </select>
                      </label>

                      <label className="proc-field">
                        <span>Encoder Backend</span>
                        <select
                          value={editingProfile.encoderBackend || 'hardware'}
                          onChange={(e) => setEditingProfile((p) => ({ ...p, encoderBackend: e.target.value as 'hardware' | 'software' }))}
                        >
                          <option value="hardware">Hardware (VideoToolbox / NVENC)</option>
                          <option value="software">Software (CPU)</option>
                        </select>
                      </label>

                      {editingProfile.encoderBackend !== 'software' ? (
                        <label className="proc-field">
                          <span>Hardware Quality (Q 0–100, higher = better)</span>
                          <input
                            type="number"
                            min={1}
                            max={100}
                            value={editingProfile.hardwareQuality ?? 62}
                            onChange={(e) => setEditingProfile((p) => ({ ...p, hardwareQuality: Number(e.target.value) }))}
                          />
                        </label>
                      ) : (
                        <>
                          <label className="proc-field">
                            <span>Software Constant Quality (RF/CRF, lower = better)</span>
                            <input
                              type="number"
                              min={0}
                              max={51}
                              value={editingProfile.softwareQualityRF ?? 20}
                              onChange={(e) => setEditingProfile((p) => ({ ...p, softwareQualityRF: Number(e.target.value) }))}
                            />
                          </label>
                          <label className="proc-field">
                            <span>Software Speed Preset</span>
                            <select
                              value={editingProfile.softwarePreset || 'medium'}
                              onChange={(e) => setEditingProfile((p) => ({
                                ...p,
                                softwarePreset: e.target.value as ProcessingProfile['softwarePreset'],
                              }))}
                            >
                              <option value="veryfast">Very Fast</option>
                              <option value="faster">Faster</option>
                              <option value="fast">Fast</option>
                              <option value="medium">Medium</option>
                              <option value="slow">Slow</option>
                              <option value="slower">Slower</option>
                            </select>
                          </label>
                        </>
                      )}

                      <label className="proc-field">
                        <span>Audio</span>
                        <select
                          value={editingProfile.audioCodec || 'aac'}
                          onChange={(e) => setEditingProfile((p) => ({ ...p, audioCodec: e.target.value as ProcessingProfile['audioCodec'] }))}
                        >
                          <option value="aac">AAC</option>
                          <option value="passthrough">Passthrough (Original)</option>
                          {editingProfile.toolId === 'ffmpeg-video' && <option value="opus">Opus</option>}
                        </select>
                      </label>

                      {editingProfile.audioCodec !== 'passthrough' && editingProfile.audioCodec !== 'copy' && (
                        <label className="proc-field">
                          <span>Audio Bitrate (kbps)</span>
                          <select
                            value={editingProfile.audioBitrateKbps ?? 192}
                            onChange={(e) => setEditingProfile((p) => ({ ...p, audioBitrateKbps: Number(e.target.value) }))}
                          >
                            <option value={128}>128 kbps</option>
                            <option value={192}>192 kbps</option>
                            <option value={256}>256 kbps</option>
                            <option value={320}>320 kbps</option>
                          </select>
                        </label>
                      )}
                    </>
                  )}
                </>
              )}

              <label className="proc-field">
                <span>Container</span>
                <select
                  value={editingProfile.container || 'mkv'}
                  onChange={(e) => setEditingProfile((p) => ({ ...p, container: e.target.value as ProcessingProfile['container'] }))}
                >
                  <option value="mkv">MKV (.mkv)</option>
                  <option value="mp4">MP4 (.mp4)</option>
                  {editingProfile.toolId === 'ffmpeg-video' && <option value="mov">MOV (.mov)</option>}
                </select>
              </label>

              <label className="proc-field proc-field-full">
                <span>Extra CLI Arguments (optional)</span>
                <input
                  type="text"
                  value={editingProfile.extraArgs || ''}
                  onChange={(e) => setEditingProfile((p) => ({ ...p, extraArgs: e.target.value }))}
                  placeholder="Optional custom flags passed verbatim to the encoder"
                />
              </label>

              {(editingProfile.toolId !== 'handbrake-cli' || editingProfile.handbrakeMode === 'structured') && editingProfile.processingMode !== 'remux' && (
                <div className="proc-editor-toggles proc-field-full">
                  <label className="proc-checkbox">
                    <input
                      type="checkbox"
                      checked={editingProfile.use10Bit !== false}
                      onChange={(e) => setEditingProfile((p) => ({ ...p, use10Bit: e.target.checked }))}
                    />
                    <span>10-bit color depth</span>
                  </label>
                  <label className="proc-checkbox">
                    <input
                      type="checkbox"
                      checked={Boolean(editingProfile.includeAllAudioTracks)}
                      onChange={(e) => setEditingProfile((p) => ({ ...p, includeAllAudioTracks: e.target.checked }))}
                    />
                    <span>Keep all audio tracks</span>
                  </label>
                  <label className="proc-checkbox">
                    <input
                      type="checkbox"
                      checked={editingProfile.preserveChapters !== false}
                      onChange={(e) => setEditingProfile((p) => ({ ...p, preserveChapters: e.target.checked }))}
                    />
                    <span>Preserve chapters</span>
                  </label>
                  <label className="proc-checkbox">
                    <input
                      type="checkbox"
                      checked={Boolean(editingProfile.passthroughSubtitles)}
                      onChange={(e) => setEditingProfile((p) => ({ ...p, passthroughSubtitles: e.target.checked }))}
                    />
                    <span>Pass through subtitles</span>
                  </label>
                </div>
              )}
            </div>

            <div className="proc-editor-footer">
              <button
                type="button"
                className="btn btn-outline proc-btn-sm"
                style={{ marginRight: 'auto' }}
                disabled={!sampleCandidate || runningSample}
                onClick={() => void handleTestProfileSample()}
                title={sampleCandidate ? `Encode a 10s sample of ${sampleCandidate.filename} and open Compare` : 'Open a folder with at least one video to test a 10s sample'}
              >
                <FlaskConical size={13} />
                {runningSample ? 'Encoding 10s…' : 'Test 10s Sample'}
              </button>
              <button type="button" className="btn btn-ghost proc-btn-sm" onClick={() => setEditingProfile(null)} disabled={runningSample}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary proc-btn-sm" onClick={() => void handleSaveProfile()} disabled={runningSample}>
                Save Profile
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Output & Naming */}
      <section className="settings-subsection settings-section-divider">
        <h3 className="settings-subsection-title">Encoding Output &amp; Naming</h3>
        <div className="settings-card settings-card-grid">
          <SettingRow
            label="Output location"
            help="Save encoded videos next to the originals or into a dedicated output folder."
          >
            {(id) => (
              <select
                id={id}
                value={settings.destinationMode}
                onChange={(e) => void updateSetting('destinationMode', e.target.value as 'side_by_side' | 'fixed_folder')}
              >
                <option value="side_by_side">Side-by-side with original</option>
                <option value="fixed_folder">Fixed output folder</option>
              </select>
            )}
          </SettingRow>

          {settings.destinationMode === 'fixed_folder' && (
            <>
              <SettingRow label="Fixed output folder" help="Folder where encoded files are written.">
                {(id) => (
                  <div className="proc-inline-row">
                    <input
                      id={id}
                      type="text"
                      className="proc-path-input"
                      value={settings.outputDir}
                      placeholder="Choose an output folder…"
                      onChange={(e) => void updateSetting('outputDir', e.target.value)}
                    />
                    <button type="button" className="btn btn-outline proc-btn-sm" onClick={() => void handleBrowseOutputDir()}>
                      <FolderOpen size={13} />
                      Browse
                    </button>
                  </div>
                )}
              </SettingRow>
              <SwitchRow
                label="Preserve source subfolder structure"
                help="Mirrors relative subfolder paths inside the fixed output folder."
                checked={settings.preserveSubfolders}
                onChange={(checked) => void updateSetting('preserveSubfolders', checked)}
              />
            </>
          )}

          <SettingRow
            label="Filename pattern"
            help={`Tokens: {name}, {codec}, {profile}, {ext}. Preview: ${previewFilename(settings.filenamePattern)}`}
          >
            {(id) => (
              <input
                id={id}
                type="text"
                className="proc-path-input"
                value={settings.filenamePattern}
                onChange={(e) => void updateSetting('filenamePattern', e.target.value)}
              />
            )}
          </SettingRow>

          <SettingRow
            label="When output file already exists"
            help="Controls conflict handling when a target filename is already taken."
          >
            {(id) => (
              <select
                id={id}
                value={settings.overwritePolicy}
                onChange={(e) => void updateSetting('overwritePolicy', e.target.value as ProcessingSettings['overwritePolicy'])}
              >
                <option value="keep_both">Keep Both (Auto-Number)</option>
                <option value="ask">Ask Before Overwriting</option>
                <option value="overwrite">Always Overwrite</option>
              </select>
            )}
          </SettingRow>

          <SwitchRow
            label="Stage encodes in local temp folder (Recommended for NAS / SMB)"
            help="Encodes to a fast local temp directory first, then safely copies and atomically renames into the destination folder. Avoids SMB latency stalls and speeds up MP4 faststart."
            checked={Boolean(settings.stageInLocalTemp)}
            onChange={(checked) => void updateSetting('stageInLocalTemp', checked)}
          />

          {settings.stageInLocalTemp && (
            <SettingRow
              label="Local temp folder (optional)"
              help="Leave blank to use the system temp directory, or choose a fast local scratch SSD."
            >
              {(id) => (
                <div className="proc-inline-row">
                  <input
                    id={id}
                    type="text"
                    className="proc-path-input"
                    value={settings.localTempDir || ''}
                    placeholder="System temp directory (default)"
                    onChange={(e) => void updateSetting('localTempDir', e.target.value)}
                  />
                  <button type="button" className="btn btn-outline proc-btn-sm" onClick={() => void handleBrowseLocalTempDir()}>
                    <FolderOpen size={13} />
                    Browse
                  </button>
                  {settings.localTempDir && (
                    <button
                      type="button"
                      className="btn btn-ghost proc-btn-sm"
                      title="Reset to system temp directory"
                      onClick={() => void updateSetting('localTempDir', '')}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              )}
            </SettingRow>
          )}

          <SwitchRow
            label="Preserve original modified timestamp"
            help="Copies the original file's modified date onto the encoded output file."
            checked={settings.preserveOriginalTimestamp}
            onChange={(checked) => void updateSetting('preserveOriginalTimestamp', checked)}
          />
        </div>
      </section>

      {/* Queue & Size-Savings Flagging */}
      <section className="settings-subsection settings-section-divider">
        <h3 className="settings-subsection-title">Encoding Queue &amp; Size Flagging</h3>
        <div className="settings-card settings-card-grid">
          <SettingRow
            label="Flag encodes with savings below"
            help="Set to 0% to flag only outputs equal to or larger than the original. Raise to e.g. 10% to also flag negligible space savings."
          >
            {(id) => (
              <div className="flex-row">
                <input
                  id={id}
                  type="number"
                  min={0}
                  max={95}
                  value={settings.minSavingsPercent}
                  onChange={(e) => void updateSetting('minSavingsPercent', Math.max(0, Math.min(95, Number(e.target.value) || 0)))}
                  className="number-input"
                />
                <span>%</span>
              </div>
            )}
          </SettingRow>

          <SettingRow
            label="Concurrent encodes"
            help="1 is recommended for VideoToolbox / NVENC hardware encoders and disk throughput."
          >
            {(id) => (
              <select
                id={id}
                value={settings.maxConcurrency}
                onChange={(e) => void updateSetting('maxConcurrency', Number(e.target.value))}
              >
                <option value={1}>1 encode at a time (Recommended)</option>
                <option value={2}>2 encodes in parallel</option>
              </select>
            )}
          </SettingRow>

          <SwitchRow
            label="Auto-start queue when items are added"
            help="Starts encoding immediately upon queuing instead of waiting for you to click Start Queue."
            checked={settings.autoStartQueue}
            onChange={(checked) => void updateSetting('autoStartQueue', checked)}
          />
          <SwitchRow
            label="Clear queue when VideoCull exits"
            help="Removes finished and pending queue entries on shutdown."
            checked={settings.clearQueueOnExit}
            onChange={(checked) => void updateSetting('clearQueueOnExit', checked)}
          />
          <SwitchRow
            label="Notify when encoding queue finishes"
            help="Shows a desktop notification when all queued encodes complete."
            checked={settings.notifyOnQueueComplete}
            onChange={(checked) => void updateSetting('notifyOnQueueComplete', checked)}
          />
          <SwitchRow
            label="Play sound on completion"
            help="Plays the system notification sound when the queue finishes."
            checked={settings.playSoundOnComplete}
            onChange={(checked) => void updateSetting('playSoundOnComplete', checked)}
          />
        </div>
      </section>
    </div>
  );
}
