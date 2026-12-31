import { useEffect, useMemo, useState } from 'react';
import { X, AlertTriangle, Check, ArrowRight, Pencil } from 'lucide-react';
import useStore from '../store';
import type { Video } from '../types';
import ModalDialog from './ModalDialog';
import {
  buildBatchRenamePreview,
  type BatchRenameCase,
  type BatchRenameMode,
  type BatchRenameOptions,
  type BatchRenameSortOrder,
  type BatchRenameSpaceMode,
} from '../utils/batchRename';
import './BatchRenameModal.css';

const BATCH_RENAME_PREFS_KEY = 'videocull.batchRenamePrefs.v1';

interface BatchRenameModalProps {
  videos: Video[];
  shootName?: string;
  onClose: () => void;
}

const TOKEN_PILLS = [
  { token: '{name}', desc: 'Original filename' },
  { token: '{001}', desc: '3-digit counter' },
  { token: '{n}', desc: 'Counter (uses pad setting)' },
  { token: '{date}', desc: 'YYYY-MM-DD' },
  { token: '{datetime}', desc: 'YYYY-MM-DD_HH-mm-ss' },
  { token: '{folder}', desc: 'Parent folder name' },
  { token: '{res}', desc: 'Resolution / MP' },
] as const;

function loadSavedOptions(shootName?: string): BatchRenameOptions {
  const defaults: BatchRenameOptions = {
    mode: 'pattern',
    template: shootName ? `${shootName}_{001}` : '{name}_{001}',
    startNumber: 1,
    step: 1,
    padDigits: 3,
    sortOrder: 'view',
    findText: '',
    replaceText: '',
    caseSensitive: false,
    useRegex: false,
    prefix: '',
    suffix: '',
    caseTransform: 'keep',
    spaceMode: 'keep',
    autoDeduplicate: true,
    shootName,
  };
  try {
    const raw = window.localStorage.getItem(BATCH_RENAME_PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<BatchRenameOptions>;
    return {
      ...defaults,
      mode: parsed.mode === 'replace' || parsed.mode === 'affix' ? parsed.mode : 'pattern',
      template: shootName
        ? `${shootName}_{001}`
        : (typeof parsed.template === 'string' && parsed.template.trim() ? parsed.template : defaults.template),
      startNumber: typeof parsed.startNumber === 'number' && parsed.startNumber >= 0 ? parsed.startNumber : 1,
      step: typeof parsed.step === 'number' && parsed.step >= 1 ? parsed.step : 1,
      padDigits: typeof parsed.padDigits === 'number' && parsed.padDigits >= 1 && parsed.padDigits <= 6 ? parsed.padDigits : 3,
      sortOrder: parsed.sortOrder === 'name-asc' || parsed.sortOrder === 'date-asc' || parsed.sortOrder === 'date-desc'
        ? parsed.sortOrder
        : 'view',
      caseSensitive: Boolean(parsed.caseSensitive),
      useRegex: Boolean(parsed.useRegex),
      caseTransform: parsed.caseTransform === 'lower' || parsed.caseTransform === 'upper' || parsed.caseTransform === 'title'
        ? parsed.caseTransform
        : 'keep',
      spaceMode: parsed.spaceMode === '_' || parsed.spaceMode === '-' ? parsed.spaceMode : 'keep',
      autoDeduplicate: typeof parsed.autoDeduplicate === 'boolean' ? parsed.autoDeduplicate : true,
      shootName,
    };
  } catch {
    return defaults;
  }
}

export default function BatchRenameModal({ videos, shootName, onClose }: BatchRenameModalProps) {
  const allVideos = useStore((s) => s.videos);
  const batchRenameFiles = useStore((s) => s.batchRenameFiles);
  const pushToast = useStore((s) => s.pushToast);

  const [options, setOptions] = useState<BatchRenameOptions>(() => loadSavedOptions(shootName));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [busy, onClose]);

  useEffect(() => {
    try {
      const toSave: Partial<BatchRenameOptions> = {
        mode: options.mode,
        template: shootName ? undefined : options.template,
        startNumber: options.startNumber,
        step: options.step,
        padDigits: options.padDigits,
        sortOrder: options.sortOrder,
        caseSensitive: options.caseSensitive,
        useRegex: options.useRegex,
        caseTransform: options.caseTransform,
        spaceMode: options.spaceMode,
        autoDeduplicate: options.autoDeduplicate,
      };
      window.localStorage.setItem(BATCH_RENAME_PREFS_KEY, JSON.stringify(toSave));
    } catch {
      // Ignore storage errors
    }
  }, [options, shootName]);

  const preview = useMemo(
    () => buildBatchRenamePreview(videos, allVideos, options),
    [allVideos, options, videos],
  );

  const updateOpt = <K extends keyof BatchRenameOptions>(key: K, value: BatchRenameOptions[K]) => {
    setOptions((prev) => ({ ...prev, [key]: value }));
  };

  const insertToken = (token: string) => {
    setOptions((prev) => ({ ...prev, template: `${prev.template}${token}` }));
  };

  const canApply = !busy && preview.changedCount > 0 && preview.conflictCount === 0 && !preview.regexError;

  const handleApply = async () => {
    if (!canApply) return;
    setBusy(true);
    try {
      const payload = preview.rows
        .filter((r) => !r.unchanged && !r.conflict)
        .map((r) => ({ videoId: r.videoId, newName: r.newFilename }));
      const res = await batchRenameFiles(payload);
      if (!res.ok) {
        pushToast({
          title: 'Batch rename failed',
          detail: res.error || 'Could not rename selected files.',
          kind: 'error',
        });
        return;
      }

      const undoPayload = res.renamed.map((r) => ({ videoId: r.newId, newName: r.oldFilename }));
      pushToast({
        title: `Renamed ${res.renamedCount} ${res.renamedCount === 1 ? 'file' : 'files'}`,
        detail: res.renamed[0] ? `${res.renamed[0].oldFilename} → ${res.renamed[0].newFilename}${res.renamedCount > 1 ? ` (+${res.renamedCount - 1} more)` : ''}` : undefined,
        kind: 'success',
        actionLabel: undoPayload.length > 0 ? 'Undo' : undefined,
        action: undoPayload.length > 0 ? () => {
          void useStore.getState().batchRenameFiles(undoPayload).then((undoRes) => {
            if (undoRes.ok) {
              useStore.getState().pushToast({
                title: `Restored ${undoRes.renamedCount} original ${undoRes.renamedCount === 1 ? 'name' : 'names'}`,
                kind: 'info',
              });
            } else {
              useStore.getState().pushToast({
                title: 'Could not undo batch rename',
                detail: undoRes.error,
                kind: 'error',
              });
            }
          });
        } : undefined,
      });
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalDialog
      open
      onClose={() => { if (!busy) onClose(); }}
      ariaLabelledBy="batch-rename-title"
      className="batch-rename-modal"
      closeOnBackdrop={!busy}
      closeOnEscape={!busy}
    >
      <div className="dialog-header batch-rename-header">
        <div className="batch-rename-title">
          <Pencil size={15} />
          <h2 id="batch-rename-title">Batch Rename ({videos.length} {videos.length === 1 ? 'item' : 'items'})</h2>
        </div>
        <button type="button" className="dialog-close-btn" onClick={onClose} disabled={busy} aria-label="Close">
          <X size={16} />
        </button>
      </div>

      <div className="batch-rename-body">
          {/* Mode Tabs */}
          <div className="batch-rename-tabs" role="tablist">
            {(
              [
                { id: 'pattern', label: 'Pattern / Template' },
                { id: 'replace', label: 'Find & Replace' },
                { id: 'affix', label: 'Prefix / Suffix / Case' },
              ] as Array<{ id: BatchRenameMode; label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={options.mode === tab.id}
                className={`batch-rename-tab${options.mode === tab.id ? ' is-active' : ''}`}
                onClick={() => updateOpt('mode', tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Mode Controls */}
          <div className="batch-rename-controls">
            {options.mode === 'pattern' && (
              <>
                <div className="batch-rename-field">
                  <label htmlFor="br-template">Filename template (extension is preserved automatically)</label>
                  <input
                    id="br-template"
                    type="text"
                    className="batch-rename-input"
                    value={options.template}
                    onChange={(e) => updateOpt('template', e.target.value)}
                    placeholder="{name}_{001}"
                    autoFocus
                  />
                  <div className="batch-rename-tokens">
                    {TOKEN_PILLS.map((t) => (
                      <button
                        key={t.token}
                        type="button"
                        className="batch-rename-token-pill"
                        onClick={() => insertToken(t.token)}
                        title={t.desc}
                      >
                        {t.token}
                      </button>
                    ))}
                    {shootName && (
                      <button
                        type="button"
                        className="batch-rename-token-pill"
                        onClick={() => insertToken('{shoot}')}
                        title={`Shoot name (${shootName})`}
                      >
                        {'{shoot}'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="batch-rename-row-grid">
                  <div className="batch-rename-field">
                    <label htmlFor="br-start">Start at</label>
                    <input
                      id="br-start"
                      type="number"
                      min={0}
                      className="batch-rename-input"
                      value={options.startNumber}
                      onChange={(e) => updateOpt('startNumber', Math.max(0, Number(e.target.value) || 0))}
                    />
                  </div>
                  <div className="batch-rename-field">
                    <label htmlFor="br-step">Step</label>
                    <input
                      id="br-step"
                      type="number"
                      min={1}
                      className="batch-rename-input"
                      value={options.step}
                      onChange={(e) => updateOpt('step', Math.max(1, Number(e.target.value) || 1))}
                    />
                  </div>
                  <div className="batch-rename-field">
                    <label htmlFor="br-pad">Zero-pad ({'{n}'})</label>
                    <select
                      id="br-pad"
                      className="batch-rename-select"
                      value={options.padDigits}
                      onChange={(e) => updateOpt('padDigits', Number(e.target.value))}
                    >
                      <option value={1}>1 digit (1)</option>
                      <option value={2}>2 digits (01)</option>
                      <option value={3}>3 digits (001)</option>
                      <option value={4}>4 digits (0001)</option>
                    </select>
                  </div>
                  <div className="batch-rename-field">
                    <label htmlFor="br-order">Numbering order</label>
                    <select
                      id="br-order"
                      className="batch-rename-select"
                      value={options.sortOrder}
                      onChange={(e) => updateOpt('sortOrder', e.target.value as BatchRenameSortOrder)}
                    >
                      <option value="view">Current view order</option>
                      <option value="name-asc">Filename A → Z</option>
                      <option value="date-asc">Date oldest → newest</option>
                      <option value="date-desc">Date newest → oldest</option>
                    </select>
                  </div>
                </div>
              </>
            )}

            {options.mode === 'replace' && (
              <>
                <div className="batch-rename-row-grid batch-rename-row-grid-2">
                  <div className="batch-rename-field">
                    <label htmlFor="br-find">Find</label>
                    <input
                      id="br-find"
                      type="text"
                      className="batch-rename-input"
                      value={options.findText}
                      onChange={(e) => updateOpt('findText', e.target.value)}
                      placeholder="Text or regex pattern"
                      autoFocus
                    />
                  </div>
                  <div className="batch-rename-field">
                    <label htmlFor="br-replace">Replace with</label>
                    <input
                      id="br-replace"
                      type="text"
                      className="batch-rename-input"
                      value={options.replaceText}
                      onChange={(e) => updateOpt('replaceText', e.target.value)}
                      placeholder="Replacement text (leave blank to remove)"
                    />
                  </div>
                </div>
                <div className="batch-rename-checks">
                  <label className="batch-rename-check">
                    <input
                      type="checkbox"
                      checked={options.caseSensitive}
                      onChange={(e) => updateOpt('caseSensitive', e.target.checked)}
                    />
                    <span>Case-sensitive</span>
                  </label>
                  <label className="batch-rename-check">
                    <input
                      type="checkbox"
                      checked={options.useRegex}
                      onChange={(e) => updateOpt('useRegex', e.target.checked)}
                    />
                    <span>Use regular expression</span>
                  </label>
                </div>
                {preview.regexError && (
                  <div className="batch-rename-error">
                    <AlertTriangle size={13} />
                    <span>Regex error: {preview.regexError}</span>
                  </div>
                )}
              </>
            )}

            {options.mode === 'affix' && (
              <div className="batch-rename-row-grid">
                <div className="batch-rename-field">
                  <label htmlFor="br-prefix">Prefix</label>
                  <input
                    id="br-prefix"
                    type="text"
                    className="batch-rename-input"
                    value={options.prefix}
                    onChange={(e) => updateOpt('prefix', e.target.value)}
                    placeholder="e.g. 2026_"
                    autoFocus
                  />
                </div>
                <div className="batch-rename-field">
                  <label htmlFor="br-suffix">Suffix</label>
                  <input
                    id="br-suffix"
                    type="text"
                    className="batch-rename-input"
                    value={options.suffix}
                    onChange={(e) => updateOpt('suffix', e.target.value)}
                    placeholder="e.g. _final"
                  />
                </div>
                <div className="batch-rename-field">
                  <label htmlFor="br-case">Letter case</label>
                  <select
                    id="br-case"
                    className="batch-rename-select"
                    value={options.caseTransform}
                    onChange={(e) => updateOpt('caseTransform', e.target.value as BatchRenameCase)}
                  >
                    <option value="keep">Keep original</option>
                    <option value="lower">lowercase</option>
                    <option value="upper">UPPERCASE</option>
                    <option value="title">Title Case</option>
                  </select>
                </div>
                <div className="batch-rename-field">
                  <label htmlFor="br-spaces">Spaces</label>
                  <select
                    id="br-spaces"
                    className="batch-rename-select"
                    value={options.spaceMode}
                    onChange={(e) => updateOpt('spaceMode', e.target.value as BatchRenameSpaceMode)}
                  >
                    <option value="keep">Keep spaces</option>
                    <option value="_">Replace with _</option>
                    <option value="-">Replace with -</option>
                  </select>
                </div>
              </div>
            )}

            <label className="batch-rename-check">
              <input
                type="checkbox"
                checked={options.autoDeduplicate}
                onChange={(e) => updateOpt('autoDeduplicate', e.target.checked)}
              />
              <span>Auto-deduplicate collisions (append _2, _3…)</span>
            </label>
          </div>

          {/* Live Preview Table */}
          <div className="batch-rename-preview-wrap">
            <table className="batch-rename-preview-table">
              <thead>
                <tr>
                  <th className="br-col-num">#</th>
                  <th>Current Name</th>
                  <th className="br-col-arrow" />
                  <th>New Name</th>
                  <th className="br-col-status">Status</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((row, idx) => (
                  <tr
                    key={row.videoId}
                    className={
                      row.conflict ? 'is-conflict' :
                      row.unchanged ? 'is-unchanged' :
                      'is-changed'
                    }
                  >
                    <td className="br-col-num">{idx + 1}</td>
                    <td className="br-col-name" title={row.oldFilename}>{row.oldFilename}</td>
                    <td className="br-col-arrow"><ArrowRight size={12} /></td>
                    <td className="br-col-name br-col-new" title={row.newFilename}>{row.newFilename}</td>
                    <td className="br-col-status">
                      {row.conflict ? (
                        <span className="br-badge is-error" title={row.conflict}>
                          <AlertTriangle size={11} />
                          {row.conflict}
                        </span>
                      ) : row.unchanged ? (
                        <span className="br-badge is-muted">No change</span>
                      ) : (
                        <span className="br-badge is-ok">
                          <Check size={11} />
                          Ready
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="batch-rename-footer">
          <span className="batch-rename-summary">
            {preview.changedCount} of {preview.rows.length} {preview.rows.length === 1 ? 'file' : 'files'} will be renamed
            {preview.conflictCount > 0 ? ` · ${preview.conflictCount} ${preview.conflictCount === 1 ? 'conflict' : 'conflicts'}` : ''}
          </span>
          <div className="batch-rename-footer-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleApply()}
              disabled={!canApply}
            >
              {busy ? 'Renaming…' : `Rename ${preview.changedCount} ${preview.changedCount === 1 ? 'File' : 'Files'}`}
            </button>
          </div>
        </div>
    </ModalDialog>
  );
}
