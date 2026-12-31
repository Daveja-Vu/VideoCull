// @ts-check
// Two-phase, cycle-safe batch file rename engine with conflict validation and rollback.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const INVALID_FILENAME_RE = /[<>:"/\\|?*\x00-\x1F]/;

/**
 * @typedef {{
 *   oldPath: string,
 *   newName: string,
 * }} BatchRenameInputItem
 *
 * @typedef {{
 *   oldPath: string,
 *   newPath: string,
 *   newFilename: string,
 *   unchanged: boolean,
 *   isCaseOnly: boolean,
 * }} BatchRenamePlanItem
 */

/**
 * Normalizes a filesystem path for case-insensitive conflict detection within a directory.
 * @param {string} p
 * @returns {string}
 */
function pathKey(p) {
  return path.resolve(p).toLowerCase();
}

/**
 * Validates a batch rename request and computes exact destination paths and conflicts.
 * @param {BatchRenameInputItem[]} items
 * @param {(p: string) => boolean} [existsFn]
 * @returns {{
 *   ok: boolean,
 *   plans: BatchRenamePlanItem[],
 *   conflicts: Array<{ oldPath: string, newFilename: string, reason: string }>,
 * }}
 */
function planBatchRename(items, existsFn = (p) => fs.existsSync(p)) {
  /** @type {BatchRenamePlanItem[]} */
  const plans = [];
  /** @type {Array<{ oldPath: string, newFilename: string, reason: string }>} */
  const conflicts = [];

  if (!Array.isArray(items) || items.length === 0) {
    return { ok: true, plans: [], conflicts: [] };
  }

  /** @type {Set<string>} */
  const sourceKeys = new Set();
  for (const item of items) {
    if (item?.oldPath) sourceKeys.add(pathKey(item.oldPath));
  }

  /** @type {Map<string, string>} */
  const seenTargets = new Map();

  for (const item of items) {
    const oldPath = item?.oldPath;
    const rawName = typeof item?.newName === 'string' ? item.newName.trim() : '';
    const parsed = path.parse(oldPath || '');
    const origExt = parsed.ext;

    if (!oldPath || !rawName || rawName === '.' || rawName === '..' || INVALID_FILENAME_RE.test(rawName)) {
      conflicts.push({
        oldPath: oldPath || '',
        newFilename: rawName,
        reason: 'Invalid filename (empty or contains illegal characters).',
      });
      continue;
    }

    const finalFilename = origExt && rawName.toLowerCase().endsWith(origExt.toLowerCase())
      ? rawName
      : `${rawName}${origExt}`;
    const newPath = path.join(parsed.dir, finalFilename);
    const unchanged = path.resolve(newPath) === path.resolve(oldPath);
    const isCaseOnly = !unchanged && pathKey(newPath) === pathKey(oldPath);
    const targetKey = pathKey(newPath);

    if (seenTargets.has(targetKey)) {
      conflicts.push({
        oldPath,
        newFilename: finalFilename,
        reason: `Duplicate target name "${finalFilename}" in this batch.`,
      });
      continue;
    }
    seenTargets.set(targetKey, oldPath);

    // If destination exists on disk and is NOT one of the sources being moved/renamed in this batch, block.
    if (!unchanged && !isCaseOnly && !sourceKeys.has(targetKey) && existsFn(newPath)) {
      conflicts.push({
        oldPath,
        newFilename: finalFilename,
        reason: `A file named "${finalFilename}" already exists in this folder.`,
      });
      continue;
    }

    plans.push({
      oldPath,
      newPath,
      newFilename: finalFilename,
      unchanged,
      isCaseOnly,
    });
  }

  return {
    ok: conflicts.length === 0,
    plans,
    conflicts,
  };
}

/**
 * Executes a validated batch rename plan using a two-phase temp-name strategy
 * so cycles (A->B, B->A), shifts (01->02, 02->03), and case-only renames succeed cleanly,
 * with best-effort rollback if any filesystem error occurs mid-batch.
 * @param {BatchRenamePlanItem[]} plans
 * @param {{
 *   renameFn?: (from: string, to: string) => Promise<void>,
 *   statFn?: (p: string) => Promise<import('fs').Stats>,
 *   makeIdFn?: (p: string, size: number) => string,
 * }} [deps]
 * @returns {Promise<{
 *   ok: boolean,
 *   renamed: Array<{ oldPath: string, newPath: string, newFilename: string, newId: string, fileIdentity: { dev: number, ino: number, size: number, mtimeMs: number } }>,
 *   error?: string,
 *   rolledBack?: boolean,
 * }>}
 */
async function executeBatchRename(plans, deps = {}) {
  const renameFn = deps.renameFn || ((from, to) => fsp.rename(from, to));
  const statFn = deps.statFn || ((p) => fsp.stat(p));
  const makeIdFn = deps.makeIdFn || ((p, size) => `${p}::${size}`);

  const active = plans.filter((p) => !p.unchanged);
  if (active.length === 0) {
    return { ok: true, renamed: [] };
  }

  const activeSourceKeys = new Set(active.map((p) => pathKey(p.oldPath)));
  const nonce = crypto.randomBytes(4).toString('hex');

  // Determine which items need two-phase temp staging:
  // any item whose target is another active source, any case-only rename, or any source that another item targets.
  const activeTargetKeys = new Set(active.map((p) => pathKey(p.newPath)));
  /** @param {BatchRenamePlanItem} p */
  const needsTwoPhase = (p) => (
    p.isCaseOnly
    || activeSourceKeys.has(pathKey(p.newPath))
    || activeTargetKeys.has(pathKey(p.oldPath))
  );

  /** @type {Array<{ plan: BatchRenamePlanItem, tempPath: string }>} */
  const staged = [];
  /** @type {Array<{ from: string, to: string }>} */
  const completedMoves = [];

  try {
    // Phase 1: Move cycle/swap/case-only items to unique temp names in their own directory
    for (let i = 0; i < active.length; i += 1) {
      const plan = active[i];
      if (!needsTwoPhase(plan)) continue;
      const parsed = path.parse(plan.oldPath);
      const tempPath = path.join(parsed.dir, `.__vc_ren_${nonce}_${i}${parsed.ext}`);
      await renameFn(plan.oldPath, tempPath);
      staged.push({ plan, tempPath });
      completedMoves.push({ from: plan.oldPath, to: tempPath });
    }

    // Phase 2: Move staged items to their final names, and direct items straight across
    const stagedMap = new Map(staged.map((s) => [s.plan.oldPath, s.tempPath]));
    for (const plan of active) {
      const currentFrom = stagedMap.get(plan.oldPath) || plan.oldPath;
      await renameFn(currentFrom, plan.newPath);
      completedMoves.push({ from: currentFrom, to: plan.newPath });
    }

    // Collect updated stats + IDs
    const renamed = [];
    for (const plan of active) {
      const stat = await statFn(plan.newPath);
      renamed.push({
        oldPath: plan.oldPath,
        newPath: plan.newPath,
        newFilename: plan.newFilename,
        newId: makeIdFn(plan.newPath, stat.size),
        fileIdentity: {
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        },
      });
    }

    return { ok: true, renamed };
  } catch (err) {
    // Best-effort rollback in exact reverse order
    let rolledBack = true;
    for (let i = completedMoves.length - 1; i >= 0; i -= 1) {
      const move = completedMoves[i];
      try {
        await renameFn(move.to, move.from);
      } catch {
        rolledBack = false;
      }
    }
    return {
      ok: false,
      renamed: [],
      error: err instanceof Error ? err.message : String(err),
      rolledBack,
    };
  }
}

module.exports = {
  planBatchRename,
  executeBatchRename,
};
