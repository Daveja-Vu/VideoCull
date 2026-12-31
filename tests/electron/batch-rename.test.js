import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { planBatchRename, executeBatchRename } = require('../../electron/batch-rename');

describe('batch-rename backend', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-batch-rename-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects duplicate targets, existing disk conflicts, and invalid filenames', () => {
    const a = path.join(tmpDir, 'a.jpg');
    const b = path.join(tmpDir, 'b.jpg');
    const existing = path.join(tmpDir, 'taken.jpg');
    fs.writeFileSync(a, 'A');
    fs.writeFileSync(b, 'B');
    fs.writeFileSync(existing, 'X');

    const dupPlan = planBatchRename([
      { oldPath: a, newName: 'same' },
      { oldPath: b, newName: 'same' },
    ]);
    expect(dupPlan.ok).toBe(false);
    expect(dupPlan.conflicts).toHaveLength(1);
    expect(dupPlan.conflicts[0].reason).toMatch(/Duplicate target/);

    const diskPlan = planBatchRename([
      { oldPath: a, newName: 'taken' },
    ]);
    expect(diskPlan.ok).toBe(false);
    expect(diskPlan.conflicts[0].reason).toMatch(/already exists/);

    const badPlan = planBatchRename([
      { oldPath: a, newName: 'bad/name' },
    ]);
    expect(badPlan.ok).toBe(false);
    expect(badPlan.conflicts[0].reason).toMatch(/Invalid filename/);
  });

  it('handles overlapping shifts (01->02, 02->03) and swaps (A<->B) cleanly via two-phase rename', async () => {
    const f1 = path.join(tmpDir, '01.mp4');
    const f2 = path.join(tmpDir, '02.mp4');
    fs.writeFileSync(f1, 'content-1');
    fs.writeFileSync(f2, 'content-2');

    const plan = planBatchRename([
      { oldPath: f1, newName: '02' },
      { oldPath: f2, newName: '03' },
    ]);
    expect(plan.ok).toBe(true);

    const res = await executeBatchRename(plan.plans);
    expect(res.ok).toBe(true);
    expect(res.renamed).toHaveLength(2);
    expect(fs.existsSync(f1)).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, '02.mp4'), 'utf8')).toBe('content-1');
    expect(fs.readFileSync(path.join(tmpDir, '03.mp4'), 'utf8')).toBe('content-2');

    // Now swap 02 <-> 03
    const swapPlan = planBatchRename([
      { oldPath: path.join(tmpDir, '02.mp4'), newName: '03' },
      { oldPath: path.join(tmpDir, '03.mp4'), newName: '02' },
    ]);
    expect(swapPlan.ok).toBe(true);
    const swapRes = await executeBatchRename(swapPlan.plans);
    expect(swapRes.ok).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, '02.mp4'), 'utf8')).toBe('content-2');
    expect(fs.readFileSync(path.join(tmpDir, '03.mp4'), 'utf8')).toBe('content-1');
  });

  it('rolls back completed moves if a mid-batch rename fails', async () => {
    const f1 = path.join(tmpDir, 'one.jpg');
    const f2 = path.join(tmpDir, 'two.jpg');
    fs.writeFileSync(f1, '1');
    fs.writeFileSync(f2, '2');

    const plan = planBatchRename([
      { oldPath: f1, newName: 'alpha' },
      { oldPath: f2, newName: 'beta' },
    ]);
    expect(plan.ok).toBe(true);

    let callCount = 0;
    const res = await executeBatchRename(plan.plans, {
      renameFn: async (from, to) => {
        callCount += 1;
        if (callCount === 2) throw new Error('Simulated EACCES');
        await fs.promises.rename(from, to);
      },
    });
    expect(res.ok).toBe(false);
    expect(res.rolledBack).toBe(true);
    expect(fs.readFileSync(f1, 'utf8')).toBe('1');
    expect(fs.readFileSync(f2, 'utf8')).toBe('2');
  });
});

import { buildBatchRenamePreview } from '../../src/utils/batchRename';

describe('batch-rename preview engine', () => {
  const sampleVideos = [
    {
      id: 'v1',
      path: '/photos/Beach/IMG_0010.jpg',
      filename: 'IMG_0010.jpg',
      width: 4000,
      height: 3000,
      date: new Date(2026, 6, 15, 14, 30, 0).getTime(),
    },
    {
      id: 'v2',
      path: '/photos/Beach/IMG_0002.jpg',
      filename: 'IMG_0002.jpg',
      width: 4000,
      height: 3000,
      date: new Date(2026, 6, 15, 14, 25, 0).getTime(),
    },
  ];

  const baseOpts = {
    mode: 'pattern',
    template: '{shoot}_{001}_{res}',
    startNumber: 1,
    step: 1,
    padDigits: 3,
    sortOrder: 'name-asc',
    findText: '',
    replaceText: '',
    caseSensitive: false,
    useRegex: false,
    prefix: '',
    suffix: '',
    caseTransform: 'keep',
    spaceMode: 'keep',
    autoDeduplicate: false,
    shootName: 'Sunset',
  };

  it('expands pattern tokens and respects numbering sort order', () => {
    const preview = buildBatchRenamePreview(sampleVideos, sampleVideos, baseOpts);
    expect(preview.conflictCount).toBe(0);
    expect(preview.changedCount).toBe(2);
    // name-asc puts IMG_0002 before IMG_0010
    expect(preview.rows[0].oldFilename).toBe('IMG_0002.jpg');
    expect(preview.rows[0].newFilename).toBe('Sunset_001_12MP.jpg');
    expect(preview.rows[1].newFilename).toBe('Sunset_002_12MP.jpg');
  });

  it('supports regex Find & Replace and auto-deduplication of collisions', () => {
    const replacePreview = buildBatchRenamePreview(sampleVideos, sampleVideos, {
      ...baseOpts,
      mode: 'replace',
      findText: '^IMG_\\d+',
      replaceText: 'Beach',
      useRegex: true,
      autoDeduplicate: true,
    });
    expect(replacePreview.conflictCount).toBe(0);
    expect(replacePreview.rows.map((r) => r.newFilename)).toEqual(['Beach.jpg', 'Beach_2.jpg']);
  });

  it('flags collisions with other existing library files when auto-deduplicate is off', () => {
    const extraLoaded = [
      ...sampleVideos,
      { id: 'v3', path: '/photos/Beach/Sunset_001_12MP.jpg', filename: 'Sunset_001_12MP.jpg', width: 4000, height: 3000, modifiedAt: 0 },
    ];
    const preview = buildBatchRenamePreview(sampleVideos, extraLoaded, { ...baseOpts, autoDeduplicate: false });
    expect(preview.conflictCount).toBe(1);
    expect(preview.rows[0].conflict).toMatch(/Already exists/);
  });
});
