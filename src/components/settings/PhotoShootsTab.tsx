import { Trash2 } from 'lucide-react';
import type { ShootGroupingSettings, ShootModelStatus } from '../../types';
import { DEFAULT_SHOOT_GROUPING_SETTINGS } from '../../keybind-defaults';
import { SettingRow, SwitchRow } from '../SettingRow';
import { DuplicateSection } from './shared';

const SINGLE_SHOOT_MODELS = [
  { id: 'siglip2-base-patch16-384', label: 'SigLIP 2 Base 384 (Recommended · ~110 MB)' },
  { id: 'siglip2-so400m-patch14-384', label: 'SigLIP 2 SO400M 384 (High Accuracy · ~440 MB)' },
  { id: 'siglip-base-patch16-384', label: 'SigLIP Base 384 (~110 MB)' },
  { id: 'dinov2-large', label: 'DINOv2 Large (~310 MB)' },
  { id: 'dinov2-base', label: 'DINOv2 Base (~90 MB)' },
  { id: 'dinov2-small', label: 'DINOv2 Small (Fast · ~25 MB)' },
] as const;

interface PhotoShootsTabProps {
  shootGrouping: ShootGroupingSettings;
  shootModels: ShootModelStatus[];
  shootEmbeddingCache: { count: number; sizeBytes: number } | null;
  deletingShootModelId: string | null;
  clearingShootEmbeddings: boolean;
  onShootGroupingChange: <K extends keyof ShootGroupingSettings>(key: K, value: ShootGroupingSettings[K]) => void;
  onHybridModelSlotChange: (slot: 0 | 1, modelId: string) => void;
  onDeleteShootModel: (modelId: string, label: string, precision?: 'q8' | 'fp16') => Promise<void>;
  onClearShootEmbeddingCache: () => Promise<void>;
}

export default function PhotoShootsTab({
  shootGrouping,
  shootModels,
  shootEmbeddingCache,
  deletingShootModelId,
  clearingShootEmbeddings,
  onShootGroupingChange,
  onHybridModelSlotChange,
  onDeleteShootModel,
  onClearShootEmbeddingCache,
}: PhotoShootsTabProps) {
  const hybridPair = shootGrouping.hybridModels ?? DEFAULT_SHOOT_GROUPING_SETTINGS.hybridModels;

  return (
    <div className="settings-form duplicates-settings">
      <DuplicateSection
        title="Vision model & clustering"
        note="Controls how Group into Shoots clusters photos from the same session into sets."
      >
        <div className="settings-card">
          <SettingRow
            label="Default vision model"
            help="Choose which offline ONNX vision model is selected by default when grouping photos. Models download on demand on first use."
          >
            {(id) => (
              <select
                id={id}
                value={shootGrouping.defaultModelId}
                onChange={(e) => onShootGroupingChange('defaultModelId', e.target.value)}
              >
                {SINGLE_SHOOT_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
                <option value="hybrid-siglip2-dinov2">Hybrid Ensemble (Combine any two models)</option>
                <option value="color-exif-v1">Color &amp; EXIF only (No AI)</option>
              </select>
            )}
          </SettingRow>
          <SettingRow
            label="Default grouping strictness"
            help="Higher values require stronger visual similarity and split shoots more strictly. You can also adjust this live in Photo Shoot Sets."
          >
            {(id) => (
              <div className="range-input-row" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <input
                  id={id}
                  type="range"
                  min={0}
                  max={100}
                  step={5}
                  value={Math.round(shootGrouping.defaultTightness * 100)}
                  onChange={(e) => onShootGroupingChange('defaultTightness', Number(e.target.value) / 100)}
                />
                <span style={{ minWidth: 36, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                  {Math.round(shootGrouping.defaultTightness * 100)}%
                </span>
              </div>
            )}
          </SettingRow>
          <SwitchRow
            label="Use EXIF capture timestamps when available"
            help="Photos taken within the same time window get a similarity boost. Turn off if your files have unreliable or modified camera dates."
            checked={shootGrouping.useExifDates}
            onChange={(checked) => onShootGroupingChange('useExifDates', checked)}
          />
          <SwitchRow
            label="Use GPU acceleration (WebGPU + FP16)"
            help="Runs FP16 vision models on your GPU via cross-platform WebGPU (Metal on macOS, DirectX 12 on Windows, Vulkan on Linux) with automatic CPU fallback. Roughly 2.5–3× faster for large folders, at ~2× larger model download size."
            checked={Boolean(shootGrouping.useGpuAcceleration)}
            onChange={(checked) => onShootGroupingChange('useGpuAcceleration', checked)}
          />
        </div>
      </DuplicateSection>

      <DuplicateSection
        title="Hybrid ensemble pair"
        note="Choose any two models to blend (55% primary + 45% secondary) when Hybrid mode is selected. Each model caches its own embeddings separately."
      >
        <div className="settings-card">
          <SettingRow
            label="Primary model (55% weight)"
            help="Tip: Pair a semantic model (SigLIP 2 Base or SO400M) with a visual/lighting model (DINOv2 Base or Large) for the best balance."
          >
            {(id) => (
              <select
                id={id}
                value={hybridPair[0]}
                onChange={(e) => onHybridModelSlotChange(0, e.target.value)}
              >
                {SINGLE_SHOOT_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
            )}
          </SettingRow>
          <SettingRow label="Secondary model (45% weight)">
            {(id) => (
              <select
                id={id}
                value={hybridPair[1]}
                onChange={(e) => onHybridModelSlotChange(1, e.target.value)}
              >
                {SINGLE_SHOOT_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
            )}
          </SettingRow>
        </div>
      </DuplicateSection>

      <DuplicateSection
        title="Downloaded AI vision models"
        note="Models are stored locally in your VideoCull data folder and run completely offline via ONNX Runtime."
      >
        <div className="settings-card">
          {shootModels.some((m) => !m.isHybrid && (m.q8Available || m.fp16Available || m.available)) ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {shootModels
                .filter((m) => !m.isHybrid)
                .flatMap((model) => {
                  const rows: Array<{ key: string; label: string; badge: string; sizeMb: number; precision: 'q8' | 'fp16' }> = [];
                  if (model.q8Available || (!model.fp16Available && model.available)) {
                    const bytes = model.q8SizeBytes || model.sizeBytes;
                    rows.push({
                      key: `${model.modelId}:q8`,
                      label: model.label || model.modelId,
                      badge: 'INT8 · CPU',
                      sizeMb: Math.round(bytes / (1024 * 1024)),
                      precision: 'q8',
                    });
                  }
                  if (model.fp16Available) {
                    rows.push({
                      key: `${model.modelId}:fp16`,
                      label: model.label || model.modelId,
                      badge: 'FP16 · GPU',
                      sizeMb: Math.round((model.fp16SizeBytes || 0) / (1024 * 1024)),
                      precision: 'fp16',
                    });
                  }
                  return rows.map((row) => (
                    <div
                      key={row.key}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '6px 10px',
                        borderRadius: 6,
                        background: 'var(--bg-card)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <span style={{ fontSize: 12.5 }}>
                        <strong>{row.label}</strong>{' '}
                        <span className="help-text">[{row.badge} · {row.sizeMb} MB]</span>
                      </span>
                      <button
                        type="button"
                        className="duplicates-clear-btn"
                        disabled={deletingShootModelId === row.key}
                        onClick={() => void onDeleteShootModel(model.modelId, `${model.shortLabel || model.modelId} (${row.badge})`, row.precision)}
                      >
                        <Trash2 size={12} /> {deletingShootModelId === row.key ? 'Removing...' : 'Delete'}
                      </button>
                    </div>
                  ));
                })}
            </div>
          ) : (
            <span className="help-text">No AI vision models downloaded yet. Open Photo Shoot Sets to download a model on demand.</span>
          )}
        </div>
      </DuplicateSection>

      <DuplicateSection
        title="Embedding cache"
        note="Cached photo vectors are automatically pruned when photos are moved, deleted, or when you clear a folder's cache (capped at 50,000 entries)."
      >
        <div className="settings-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <span style={{ fontSize: 12.5 }}>
              {shootEmbeddingCache
                ? `${(shootEmbeddingCache.sizeBytes / (1024 * 1024)).toFixed(1)} MB · ${shootEmbeddingCache.count.toLocaleString()} cached embeddings`
                : 'Loading cache stats...'}
            </span>
            <button
              type="button"
              className="duplicates-clear-btn"
              disabled={clearingShootEmbeddings || (shootEmbeddingCache?.count ?? 0) === 0}
              onClick={() => void onClearShootEmbeddingCache()}
            >
              <Trash2 size={12} /> {clearingShootEmbeddings ? 'Clearing...' : 'Clear Embedding Cache'}
            </button>
          </div>
        </div>
      </DuplicateSection>
    </div>
  );
}
