import { describe, it, expect } from 'vitest';
import { computePhotoPairAffinity, clusterPhotosIntoShoots, sanitizeFolderName } from '../../electron/shoot-clustering.js';
import { computeColorHistogram, l2Normalize, INPUT_SIZE } from '../../electron/shoot-embeddings.js';

function makeUnitVec(dim, activeRangeStart, activeRangeEnd, noiseSeed = 0) {
  const vec = new Float32Array(dim);
  for (let i = activeRangeStart; i < activeRangeEnd; i++) {
    vec[i] = 1 + ((i * 17 + noiseSeed * 13) % 7) * 0.03;
  }
  return l2Normalize(vec);
}

function makeSolidRgb224(r, g, b) {
  const rgb = new Uint8Array(INPUT_SIZE * INPUT_SIZE * 3);
  for (let i = 0; i < rgb.length; i += 3) {
    rgb[i] = r;
    rgb[i + 1] = g;
    rgb[i + 2] = b;
  }
  return rgb;
}

describe('shoot-clustering & embeddings', () => {
  it('groups interleaved photos from two distinct shoots without EXIF metadata using embeddings', () => {
    const embA = () => makeUnitVec(32, 0, 10, 1);
    const embB = () => makeUnitVec(32, 16, 26, 2);
    const embSingleton = makeUnitVec(32, 26, 32, 3);
    const colorA = makeUnitVec(16, 0, 4, 1);
    const colorB = makeUnitVec(16, 8, 12, 2);
    const colorSingleton = makeUnitVec(16, 12, 16, 3);

    // Interleaved filenames, zero EXIF dates
    const items = [
      { id: 'a1', filename: '001.jpg', embedding: embA(), colorHist: colorA, metadataDate: null },
      { id: 'b1', filename: '002.jpg', embedding: embB(), colorHist: colorB, metadataDate: null },
      { id: 'a2', filename: '003.jpg', embedding: embA(), colorHist: colorA, metadataDate: null },
      { id: 's1', filename: '004.jpg', embedding: embSingleton, colorHist: colorSingleton, metadataDate: null },
      { id: 'b2', filename: '005.jpg', embedding: embB(), colorHist: colorB, metadataDate: null },
      { id: 'a3', filename: '006.jpg', embedding: embA(), colorHist: colorA, metadataDate: null },
      { id: 'b3', filename: '007.jpg', embedding: embB(), colorHist: colorB, metadataDate: null },
    ];

    const result = clusterPhotosIntoShoots(items, { tightness: 0.5 });
    expect(result.groups).toHaveLength(2);
    expect(result.ungroupedIds).toEqual(['s1']);

    const sets = result.groups.map((g) => new Set(g.photoIds));
    expect(sets.some((s) => s.has('a1') && s.has('a2') && s.has('a3') && s.size === 3)).toBe(true);
    expect(sets.some((s) => s.has('b1') && s.has('b2') && s.has('b3') && s.size === 3)).toBe(true);
    expect(result.groups[0].avgSimilarity).toBeGreaterThanOrEqual(85);
  });

  it('applies EXIF timestamp affinity only when both photos have capture dates', () => {
    const emb = makeUnitVec(16, 0, 8, 1);
    const col = makeUnitVec(16, 0, 4, 1);
    const baseTime = Date.UTC(2026, 6, 15, 14, 0, 0);

    const noExifA = { id: '1', embedding: emb, colorHist: col, metadataDate: null };
    const noExifB = { id: '2', embedding: emb, colorHist: col, metadataDate: null };
    const closeA = { id: '3', embedding: emb, colorHist: col, metadataDate: baseTime };
    const closeB = { id: '4', embedding: emb, colorHist: col, metadataDate: baseTime + 5 * 60 * 1000 };
    const farB = { id: '5', embedding: emb, colorHist: col, metadataDate: baseTime + 48 * 60 * 60 * 1000 };

    // Use slightly orthogonal embeddings so we're not clamped at 1.0
    const partialEmb = makeUnitVec(16, 4, 12, 2);
    noExifB.embedding = partialEmb;
    closeB.embedding = partialEmb;
    farB.embedding = partialEmb;

    const simNoExif = computePhotoPairAffinity(noExifA, noExifB);
    const simClose = computePhotoPairAffinity(closeA, closeB);
    const simFar = computePhotoPairAffinity(closeA, farB);

    expect(simClose).toBeGreaterThan(simNoExif);
    expect(simFar).toBeLessThan(simNoExif);
  });

  it('distinguishes warm vs cool scenes via computeColorHistogram and groups without ONNX embeddings', () => {
    const warmHist1 = computeColorHistogram(makeSolidRgb224(230, 120, 60));
    const warmHist2 = computeColorHistogram(makeSolidRgb224(225, 115, 55));
    const coolHist1 = computeColorHistogram(makeSolidRgb224(40, 110, 220));
    const coolHist2 = computeColorHistogram(makeSolidRgb224(45, 115, 215));

    const items = [
      { id: 'w1', filename: 'img_01.jpg', embedding: null, colorHist: warmHist1 },
      { id: 'c1', filename: 'img_02.jpg', embedding: null, colorHist: coolHist1 },
      { id: 'w2', filename: 'img_03.jpg', embedding: null, colorHist: warmHist2 },
      { id: 'c2', filename: 'img_04.jpg', embedding: null, colorHist: coolHist2 },
    ];

    const result = clusterPhotosIntoShoots(items, { tightness: 0.5 });
    expect(result.groups).toHaveLength(2);
    const sets = result.groups.map((g) => new Set(g.photoIds));
    expect(sets.some((s) => s.has('w1') && s.has('w2') && s.size === 2)).toBe(true);
    expect(sets.some((s) => s.has('c1') && s.has('c2') && s.size === 2)).toBe(true);
  });

  it('sanitizes suggested folder names safely', () => {
    expect(sanitizeFolderName('2026-08-14 / Beach: Sunset?')).toBe('2026-08-14 _ Beach_ Sunset_');
  });

  it('fuses two unit embeddings proportionally for Hybrid mode', async () => {
    const { fuseEmbeddings } = await import('../../electron/shoot-grouping.js');
    const a1 = makeUnitVec(8, 0, 4, 1);
    const b1 = makeUnitVec(8, 0, 4, 2);
    const a2 = makeUnitVec(8, 0, 4, 1);
    const b2 = makeUnitVec(8, 4, 8, 3); // orthogonal on B

    const f1 = fuseEmbeddings(a1, b1, 0.55, 0.45);
    const f2 = fuseEmbeddings(a2, b2, 0.55, 0.45);
    expect(f1.length).toBe(16);
    // Dot product of identical A (weight 0.55) + orthogonal B (weight 0.45) should be ~0.55
    let dot = 0;
    for (let i = 0; i < f1.length; i++) dot += f1[i] * f2[i];
    expect(dot).toBeCloseTo(0.55, 2);
  });
});
