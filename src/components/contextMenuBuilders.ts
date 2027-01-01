import type { DuplicateGroup, Video } from '../types';
import type { ContextMenuItem } from './ContextMenu';
import { fileManagerName } from '../utils';

type Action = () => void;

/** What "Reset everything" does, for its tooltip wherever it is offered. */
export const RESET_EVERYTHING_HINT = 'Sets the status to Pending and clears the bookmarks, plus the rating and favourite while those are shown';

function separator(key: string): ContextMenuItem {
  return { type: 'separator', key };
}

export function buildLibraryGridVideoMenu(actions: {
  onPlay: Action;
  onOpenExternal: Action;
  onReveal: Action;
  onRename?: Action;
  onBatchRename?: Action;
  batchRenameCount?: number;
  onSendToQueue?: Action;
  onResetPending: Action;
  onResetEverything: Action;
  onRegenerateThumbnails: Action;
  onCopyPath: Action;
}): ContextMenuItem[] {
  const items: ContextMenuItem[] = [
    { key: 'play', label: 'Play', onSelect: actions.onPlay },
    { key: 'external', label: 'Open in external player', onSelect: actions.onOpenExternal },
    { key: 'reveal', label: `Reveal in ${fileManagerName()}`, onSelect: actions.onReveal },
  ];
  if (actions.onBatchRename && (actions.batchRenameCount ?? 0) > 1) {
    items.push({ key: 'batch-rename', label: `Batch Rename (${actions.batchRenameCount} items)…`, onSelect: actions.onBatchRename });
  } else if (actions.onRename) {
    items.push({ key: 'rename', label: 'Rename…', onSelect: actions.onRename });
  }
  if (actions.onSendToQueue) {
    items.push({ key: 'send-to-queue', label: 'Send to Processing Queue…', onSelect: actions.onSendToQueue });
  }
  items.push(
    separator('sep-top'),
    { key: 'reset', label: 'Reset status', title: 'Sets the status to Pending', onSelect: actions.onResetPending, tone: 'secondary' },
    { key: 'reset-everything', label: 'Reset everything', title: RESET_EVERYTHING_HINT, onSelect: actions.onResetEverything, tone: 'danger' },
    { key: 'thumbs', label: 'Regenerate thumbnails and metadata', onSelect: actions.onRegenerateThumbnails },
    separator('sep-bottom'),
    { key: 'copy', label: 'Copy full path', onSelect: actions.onCopyPath, tone: 'secondary' },
  );
  return items;
}

export function buildDuplicateVideoMenu(actions: {
  onPlay: Action;
  onOpenExternal: Action;
  onReveal: Action;
  onMarkDelete: Action;
  onMarkKeep: Action;
  onResetPending: Action;
  /** Group actions; a partial clip row has no group and leaves them out. */
  onExcludeFromGroup?: Action;
  onSetSelectedKeeper?: Action;
  onCopyPath: Action;
}): ContextMenuItem[] {
  const items: ContextMenuItem[] = [
    { key: 'play', label: 'Play', onSelect: actions.onPlay },
    { key: 'external', label: 'Open in external player', onSelect: actions.onOpenExternal },
    { key: 'reveal', label: `Reveal in ${fileManagerName()}`, onSelect: actions.onReveal },
    separator('sep-top'),
    { key: 'delete', label: 'Mark Delete', onSelect: actions.onMarkDelete, tone: 'danger' },
    { key: 'keep', label: 'Mark Keep', onSelect: actions.onMarkKeep },
    { key: 'reset', label: 'Reset pending', onSelect: actions.onResetPending, tone: 'secondary' },
  ];
  if (actions.onExcludeFromGroup) items.push({ key: 'exclude', label: 'Exclude from this group', onSelect: actions.onExcludeFromGroup, tone: 'secondary' });
  if (actions.onSetSelectedKeeper) items.push({ key: 'keeper', label: 'Mark as selected keeper', onSelect: actions.onSetSelectedKeeper });
  items.push(separator('sep-bottom'), { key: 'copy', label: 'Copy full path', onSelect: actions.onCopyPath, tone: 'secondary' });
  return items;
}

export function buildDuplicateGroupHeaderMenu(args: {
  group: DuplicateGroup;
  canPlaySelectedKeeper: boolean;
  onDismissGroup: Action;
  onSelectSuggestedDeletions: Action;
  onClearManualKeeperOverride: Action;
  onPlaySelectedKeeper: Action;
}): ContextMenuItem[] {
  const items: ContextMenuItem[] = [
    { key: 'dismiss', label: 'Dismiss group', onSelect: args.onDismissGroup, tone: 'danger' },
    { key: 'select', label: 'Select suggested deletions', onSelect: args.onSelectSuggestedDeletions },
    separator('sep-main'),
  ];
  if (args.group.manualSuggestedKeeperId) {
    items.push({
      key: 'clear-keeper',
      label: 'Clear manual keeper override',
      onSelect: args.onClearManualKeeperOverride,
      tone: 'secondary',
    });
  }
  items.push({
    key: 'play-keeper',
    label: 'Play selected keeper',
    onSelect: args.onPlaySelectedKeeper,
    disabled: !args.canPlaySelectedKeeper,
  });
  return items;
}

export function buildReviewVideoMenu(actions: {
  onOpenExternal: Action;
  onReveal: Action;
  onRename?: Action;
  onCopyPath: Action;
  onResetEverything: Action;
}): ContextMenuItem[] {
  const items: ContextMenuItem[] = [
    { key: 'external', label: 'Open in external player', onSelect: actions.onOpenExternal },
    { key: 'reveal', label: `Reveal in ${fileManagerName()}`, onSelect: actions.onReveal },
  ];
  if (actions.onRename) {
    items.push({ key: 'rename', label: 'Rename…', onSelect: actions.onRename });
  }
  items.push(
    separator('sep-main'),
    { key: 'reset-everything', label: 'Reset everything', title: RESET_EVERYTHING_HINT, onSelect: actions.onResetEverything, tone: 'danger' },
    { key: 'copy', label: 'Copy full path', onSelect: actions.onCopyPath, tone: 'secondary' },
  );
  return items;
}

export function buildFolderHeaderMenu(actions: {
  onReviewFolder: Action;
  onFilterToFolder: Action;
  onRenameFolder?: Action;
  onRevealFolder: Action;
  onCopyFolderPath: Action;
  onMarkKeep: Action;
  onMarkDelete: Action;
  onResetPending: Action;
  onResetEverything: Action;
  onRegenerateThumbnails: Action;
}): ContextMenuItem[] {
  const items: ContextMenuItem[] = [
    { key: 'review', label: 'Review this folder', onSelect: actions.onReviewFolder },
    { key: 'filter', label: 'Filter to this folder', onSelect: actions.onFilterToFolder },
  ];
  if (actions.onRenameFolder) {
    items.push({ key: 'rename-folder', label: 'Rename folder…', onSelect: actions.onRenameFolder });
  }
  items.push(
    { key: 'reveal', label: `Reveal folder in ${fileManagerName()}`, onSelect: actions.onRevealFolder },
    { key: 'copy', label: 'Copy folder path', onSelect: actions.onCopyFolderPath, tone: 'secondary' },
    separator('sep-main'),
    { key: 'keep', label: 'Mark all in folder as Keep', onSelect: actions.onMarkKeep },
    { key: 'delete', label: 'Mark all in folder as Delete', onSelect: actions.onMarkDelete, tone: 'danger' },
    { key: 'reset', label: 'Reset status of all items in folder', title: 'Sets the status to Pending', onSelect: actions.onResetPending, tone: 'secondary' },
    { key: 'reset-everything', label: 'Reset everything for all items in folder', title: RESET_EVERYTHING_HINT, onSelect: actions.onResetEverything, tone: 'danger' },
    { key: 'thumbs', label: 'Regenerate thumbnails and metadata for folder', onSelect: actions.onRegenerateThumbnails },
  );
  return items;
}

export function buildRecentFolderMenu(args: {
  /** The recent session's folders. */
  folders: string[];
  loadedDirectories: string[];
  onOpen: Action;
  onAddToSession: Action;
  onReveal: Action;
  onCopyPath: Action;
  onRemove?: Action;
}): ContextMenuItem[] {
  const loaded = new Set(args.loadedDirectories.map(normalizePath));
  const alreadyLoaded = args.folders.every((folder) => loaded.has(normalizePath(folder)));
  return [
    { key: 'open', label: 'Open', onSelect: args.onOpen },
    { key: 'add', label: 'Add to session', onSelect: args.onAddToSession, disabled: alreadyLoaded },
    separator('sep-main'),
    { key: 'reveal', label: `Reveal in ${fileManagerName()}`, onSelect: args.onReveal },
    { key: 'copy', label: 'Copy path', onSelect: args.onCopyPath, tone: 'secondary' },
    ...(args.onRemove ? [
      separator('sep-remove'),
      { key: 'remove', label: 'Remove from recent folders', onSelect: args.onRemove, tone: 'secondary' as const },
    ] : []),
  ];
}

export function normalizePath(value: string): string {
  return value.replace(/[\\/]+/g, '\\').toLowerCase();
}

export function buildCopyPathSuccessDetail(pathValue: string): string {
  const trimmed = pathValue.trim();
  return trimmed.length > 80 ? `Copied ${trimmed.slice(0, 77)}...` : `Copied ${trimmed}`;
}

export function canPlayDuplicateGroupKeeper(group: DuplicateGroup, videosById: Map<string, Video>): boolean {
  return Boolean(group.suggestedKeeperId && videosById.get(group.suggestedKeeperId));
}
