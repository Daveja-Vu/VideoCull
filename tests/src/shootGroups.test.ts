// @vitest-environment jsdom

import { beforeEach, describe, expect, test } from 'vitest';
import useStore from '../../src/store';
import { makeVideo } from '../helpers/videoFactory';

function getStoreApi() {
  return useStore as typeof useStore & {
    getInitialState: () => ReturnType<typeof useStore.getState>;
  };
}

describe('manual shoot group management', () => {
  beforeEach(() => {
    const store = getStoreApi();
    store.setState(store.getInitialState(), true);
  });

  test('addKeptPhotosToShoot creates a new manual shoot, clears Keep marks on photos only, and leaves videos kept', () => {
    const p1 = makeVideo('p1', { path: '/Photos/p1.jpg', filename: 'p1.jpg', durationSecs: 0, status: 'keep' });
    const p2 = makeVideo('p2', { path: '/Photos/p2.jpg', filename: 'p2.jpg', durationSecs: 0, status: 'keep' });
    const p3 = makeVideo('p3', { path: '/Photos/p3.jpg', filename: 'p3.jpg', durationSecs: 0, status: 'pending' });
    const v1 = makeVideo('v1', { path: '/Photos/v1.mp4', filename: 'v1.mp4', durationSecs: 12, status: 'keep' });
    useStore.setState({ videos: [p1, p2, p3, v1], filteredVideos: [p1, p2, p3, v1] });

    const res = useStore.getState().addKeptPhotosToShoot({ kind: 'new', name: 'Beach Sunset' });
    expect(res).not.toBeNull();
    expect(res?.count).toBe(2);
    expect(res?.groupName).toBe('Beach Sunset');

    const state = useStore.getState();
    expect(state.shootGroups).toHaveLength(1);
    expect(state.shootGroups[0]?.name).toBe('Beach Sunset');
    expect(state.shootGroups[0]?.isManual).toBe(true);
    expect(state.shootGroups[0]?.photoIds).toEqual(['p1', 'p2']);
    // Remaining session photo (p3) is placed in ungrouped, while videos are excluded
    expect(state.shootUngroupedIds).toEqual(['p3']);
    // Kept photos are cleared back to pending; kept video stays keep
    expect(state.videos.find((v) => v.id === 'p1')?.status).toBe('pending');
    expect(state.videos.find((v) => v.id === 'p2')?.status).toBe('pending');
    expect(state.videos.find((v) => v.id === 'v1')?.status).toBe('keep');
  });

  test('addKeptPhotosToShoot moves kept photos into an existing shoot and removes them from their old shoot', () => {
    const p1 = makeVideo('p1', { path: '/Photos/p1.jpg', filename: 'p1.jpg', durationSecs: 0, status: 'pending' });
    const p2 = makeVideo('p2', { path: '/Photos/p2.jpg', filename: 'p2.jpg', durationSecs: 0, status: 'pending' });
    const p3 = makeVideo('p3', { path: '/Photos/p3.jpg', filename: 'p3.jpg', durationSecs: 0, status: 'keep' });
    const p4 = makeVideo('p4', { path: '/Photos/p4.jpg', filename: 'p4.jpg', durationSecs: 0, status: 'pending' });
    useStore.setState({
      videos: [p1, p2, p3, p4],
      filteredVideos: [p1, p2, p3, p4],
      shootGroups: [
        { id: 's1', name: 'Shoot 1', suggestedFolderName: 'Shoot 1', photoIds: ['p1', 'p2'], avgSimilarity: 90, dateRange: null },
        { id: 's2', name: 'Shoot 2', suggestedFolderName: 'Shoot 2', photoIds: ['p3', 'p4'], avgSimilarity: 88, dateRange: null },
      ],
      shootUngroupedIds: [],
    });

    const res = useStore.getState().addKeptPhotosToShoot({ kind: 'existing', groupId: 's1' });
    expect(res?.count).toBe(1);
    expect(res?.groupId).toBe('s1');

    const state = useStore.getState();
    // s1 gains p3 and becomes manual; s2 had only 1 photo left (non-manual) so p4 moves to ungrouped
    expect(state.shootGroups).toHaveLength(1);
    expect(state.shootGroups[0]?.photoIds).toEqual(['p1', 'p2', 'p3']);
    expect(state.shootGroups[0]?.isManual).toBe(true);
    expect(state.shootUngroupedIds).toEqual(['p4']);
    expect(state.videos.find((v) => v.id === 'p3')?.status).toBe('pending');
  });

  test('applyShootGroupingResult preserves manual shoots by default and overwrites them when preserveManual is false', () => {
    const photos = ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) =>
      makeVideo(id, { path: `/Photos/${id}.jpg`, filename: `${id}.jpg`, durationSecs: 0 }),
    );
    useStore.setState({
      videos: photos,
      filteredVideos: photos,
      shootGroups: [
        { id: 'manual-1', name: 'My Custom Shoot', suggestedFolderName: 'My Custom Shoot', photoIds: ['p1', 'p2'], avgSimilarity: 100, dateRange: null, isManual: true },
      ],
      shootUngroupedIds: ['p3', 'p4', 'p5'],
    });

    const aiResult = {
      groups: [
        { id: 'ai-1', name: 'Shoot 1', suggestedFolderName: 'Shoot 1', photoIds: ['p1', 'p3', 'p4'], avgSimilarity: 91, dateRange: null },
        { id: 'ai-2', name: 'Shoot 2', suggestedFolderName: 'Shoot 2', photoIds: ['p2', 'p5'], avgSimilarity: 87, dateRange: null },
      ],
      ungroupedIds: [],
      usedAiModel: true,
    };

    // Default preserveManual: true -> manual-1 stays intact; p1 & p2 are stripped from AI groups (ai-1 keeps p3,p4; ai-2 dissolves p5 to ungrouped)
    useStore.getState().applyShootGroupingResult(aiResult, { openView: false, preserveManual: true });
    let state = useStore.getState();
    expect(state.shootGroups.map((g) => ({ id: g.id, photoIds: g.photoIds }))).toEqual([
      { id: 'manual-1', photoIds: ['p1', 'p2'] },
      { id: 'ai-1', photoIds: ['p3', 'p4'] },
    ]);
    expect(state.shootUngroupedIds).toEqual(['p5']);

    // preserveManual: false -> full redo from scratch
    useStore.getState().applyShootGroupingResult(aiResult, { openView: false, preserveManual: false });
    state = useStore.getState();
    expect(state.shootGroups.map((g) => ({ id: g.id, photoIds: g.photoIds }))).toEqual([
      { id: 'ai-1', photoIds: ['p1', 'p3', 'p4'] },
      { id: 'ai-2', photoIds: ['p2', 'p5'] },
    ]);
    expect(state.shootUngroupedIds).toEqual([]);
  });
});
