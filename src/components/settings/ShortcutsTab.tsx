import { FolderOpen, RotateCcw, X } from 'lucide-react';
import { FOLDER_HOTKEY_SLOTS, type AppSettings, type FolderHotkeySlot } from '../../types';
import { ALL_SHORTCUTS, describeShortcut, findConflict, type Keybind, type KeybindSettingKey, type ShortcutGroup } from '../../keybinds';
import { DEFAULT_KEYBINDS } from '../../keybind-defaults';
import { modKeyName } from '../../utils';
import KeybindInput from '../KeybindInput';

const KEYBIND_GROUPS: ShortcutGroup[] = ['Review mode', 'Compare', 'Global'];

interface ShortcutsTabProps {
  localSettings: AppSettings;
  currentBinds: Record<KeybindSettingKey, Keybind>;
  onChange: (key: keyof AppSettings, value: unknown) => void;
  onKeybind: (id: KeybindSettingKey, bind: Keybind) => void;
  onResetKeybinds: () => void;
}

export default function ShortcutsTab({
  localSettings,
  currentBinds,
  onChange,
  onKeybind,
  onResetKeybinds,
}: ShortcutsTabProps) {
  return (
    <div className="settings-form">
      <div className="keybind-header-row">
        <span className="help-text">Click a key to record a new shortcut. Escape cancels recording.</span>
        <button className="btn-reset-keybinds" onClick={onResetKeybinds} title="Reset all keybinds to defaults">
          <RotateCcw size={13} />
          Reset defaults
        </button>
      </div>

      {KEYBIND_GROUPS.map((group) => {
        const shortcuts = ALL_SHORTCUTS.filter((s) => s.group === group);
        if (shortcuts.length === 0) return null;
        const sections = [...new Set(shortcuts.map((s) => s.section))];
        return (
          <section key={group} className="settings-subsection">
            <h3 className="settings-subsection-title">{group}</h3>
            {sections.map((section) => (
              <div key={section} className="keybind-group">
                <h4 className="keybind-group-title">{section}</h4>
                {shortcuts.filter((s) => s.section === section).map((shortcut) => {
                  const bind = (localSettings[shortcut.id] ?? DEFAULT_KEYBINDS[shortcut.id]) as Keybind;
                  const conflict = findConflict(shortcut.id, bind, currentBinds, localSettings.seekStepSecs);
                  return (
                    <div key={shortcut.id} className="form-group row keybind-row">
                      <label className="keybind-label">
                        {describeShortcut(shortcut.description, localSettings.seekStepSecs)}
                        {shortcut.context === 'not-playing' && (
                          <span className="keybind-context-tag">not playing</span>
                        )}
                      </label>
                      <KeybindInput
                        value={bind}
                        onChange={(newBind) => onKeybind(shortcut.id, newBind)}
                        conflict={conflict}
                      />
                      {conflict && (
                        <span className="help-text keybind-conflict-text">
                          Conflicts with {conflict}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </section>
        );
      })}

      <section className="settings-subsection settings-section-divider">
        <h3 className="settings-subsection-title">Folder Hotkeys (1–9, 0)</h3>
        <span className="help-text" style={{ display: 'block', marginBottom: 10 }}>
          Press a number key (1–9, 0) in Review mode or while items are selected or hovered in Grid mode to move files directly into the assigned folder. Undo restores moved files.
        </span>
        <div className="folder-hotkeys-list">
          {FOLDER_HOTKEY_SLOTS.map((slot: FolderHotkeySlot) => {
            const entry = localSettings.folderHotkeys?.[slot];
            const folderPath = entry?.folderPath ?? '';
            const label = entry?.label ?? '';
            const defaultLabel = folderPath
              ? (folderPath.split(/[/\\]/).filter(Boolean).slice(-1)[0] || folderPath)
              : 'Label (e.g. Portraits)';
            return (
              <div key={slot} className="folder-hotkey-row">
                <kbd className="folder-hotkey-badge">{slot}</kbd>
                <input
                  type="text"
                  className="folder-hotkey-label-input"
                  placeholder={defaultLabel}
                  value={label}
                  disabled={!folderPath}
                  aria-label={`Folder hotkey ${slot} label`}
                  onChange={(e) => {
                    const nextLabel = e.target.value;
                    const nextHotkeys = { ...(localSettings.folderHotkeys ?? {}) };
                    if (folderPath) {
                      nextHotkeys[slot] = nextLabel.trim()
                        ? { folderPath, label: nextLabel }
                        : { folderPath };
                      onChange('folderHotkeys', nextHotkeys);
                    }
                  }}
                />
                <span className="folder-hotkey-path" title={folderPath || 'No folder assigned'}>
                  {folderPath || 'No folder assigned'}
                </span>
                <div className="folder-hotkey-actions">
                  <button
                    type="button"
                    className="btn-browse-folder"
                    onClick={async () => {
                      const picked = await window.electronAPI?.selectDirectory();
                      if (!picked) return;
                      const nextHotkeys = { ...(localSettings.folderHotkeys ?? {}) };
                      const existingLabel = nextHotkeys[slot]?.label?.trim();
                      nextHotkeys[slot] = existingLabel
                        ? { folderPath: picked, label: existingLabel }
                        : { folderPath: picked };
                      onChange('folderHotkeys', nextHotkeys);
                    }}
                  >
                    <FolderOpen size={13} />
                    <span>{folderPath ? 'Change' : 'Choose folder'}</span>
                  </button>
                  {folderPath && (
                    <button
                      type="button"
                      className="btn-clear-folder-hotkey"
                      title={`Clear folder for key ${slot}`}
                      aria-label={`Clear folder for key ${slot}`}
                      onClick={() => {
                        const nextHotkeys = { ...(localSettings.folderHotkeys ?? {}) };
                        delete nextHotkeys[slot];
                        onChange('folderHotkeys', nextHotkeys);
                      }}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <p className="help-text" style={{ marginTop: 12 }}>
        <strong>Note:</strong> Esc always closes/stops. System shortcuts ({modKeyName()}+O, F5, etc.) cannot be rebound here.
      </p>
    </div>
  );
}
