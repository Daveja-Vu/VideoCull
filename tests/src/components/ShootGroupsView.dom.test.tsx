// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ShootGroupsView from '../../../src/components/ShootGroupsView';
import useStore from '../../../src/store';
import type { Video } from '../../../src/types';

function makePhoto(id: string, filename: string): Video {
  return {
    id,
    filename,
    path: `/Photos/${filename}`,
    sizeBytes: 2_000_000,
    date: 1_700_000_000_000,
    durationSecs: 0,
    duplicateHash: null,
    status: 'pending',
    thumbnails: [`/cache/${id}.jpg`],
    rating: 0,
    favorite: false,
    compatible: true,
    videoCodec: null,
    audioCodec: null,
    containerFormat: 'jpg',
    width: 4000,
    height: 3000,
    fps: null,
  };
}

describe('ShootGroupsView', () => {
  beforeEach(() => {
    const p1 = makePhoto('p1', '001.jpg');
    const p2 = makePhoto('p2', '002.jpg');
    const p3 = makePhoto('p3', '003.jpg');
    const p4 = makePhoto('p4', '004.jpg');
    const p5 = makePhoto('p5', '005.jpg');

    useStore.setState({
      directory: '/Photos',
      directories: ['/Photos'],
      includeSubfolders: true,
      videos: [p1, p2, p3, p4, p5],
      filteredVideos: [p1, p2, p3, p4, p5],
      shootGroupsMode: true,
      shootModelAvailable: false,
      shootGroupingUsedAiModel: false,
      shootGroupingTightness: 0.5,
      isGroupingShoots: false,
      shootGroupingProgress: null,
      reviewMode: false,
      reviewScopeIds: null,
      undoStack: [],
      shootGroups: [
        {
          id: 'shoot-1',
          name: 'Shoot 1',
          suggestedFolderName: 'Shoot_01',
          photoIds: ['p1', 'p2'],
          avgSimilarity: 92,
          dateRange: null,
        },
        {
          id: 'shoot-2',
          name: 'Shoot 2',
          suggestedFolderName: 'Shoot_02',
          photoIds: ['p3', 'p4'],
          avgSimilarity: 88,
          dateRange: null,
        },
      ],
      shootUngroupedIds: ['p5'],
    });
  });

  it('opens Review mode scoped to a shoot set and allows live tightness reclustering', () => {
    const onRecluster = vi.fn();
    render(
      <ShootGroupsView
        onRunShootGrouping={vi.fn()}
        onDownloadAndRunAi={vi.fn()}
        onRecluster={onRecluster}
        onCancelShootGrouping={vi.fn()}
      />,
    );

    expect(screen.getByText(/2 sets · 4 grouped · 1 ungrouped/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Download SigLIP 2 Base/i })).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Shoot grouping strictness'), { target: { value: '70' } });
    expect(onRecluster).toHaveBeenCalledWith(0.7, true);

    const reviewButtons = screen.getAllByRole('button', { name: /Review Set/i });
    fireEvent.click(reviewButtons[0]!);
    expect(useStore.getState().reviewMode).toBe(true);
    expect(useStore.getState().reviewScopeIds).toEqual(['p1', 'p2']);
  });

  it('moves a verified shoot set into a new subdirectory with Undo support', async () => {
    const moveVideosToFolder = vi.fn(async (filePaths: string[], targetFolder: string) => (
      filePaths.map((filePath) => {
        const name = filePath.split('/').pop()!;
        return {
          path: filePath,
          newPath: `${targetFolder}/${name}`,
          newId: `moved-${name}`,
          success: true,
        };
      })
    ));
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      ...(window.electronAPI ?? {}),
      saveReviewState: vi.fn(async () => true),
      moveVideosToFolder,
    };

    render(
      <ShootGroupsView
        onRunShootGrouping={vi.fn()}
        onDownloadAndRunAi={vi.fn()}
        onRecluster={vi.fn()}
        onCancelShootGrouping={vi.fn()}
      />,
    );

    const moveButtons = screen.getAllByRole('button', { name: /Move to Subfolder/i });
    fireEvent.click(moveButtons[0]!);

    const subfolderInput = screen.getByPlaceholderText('e.g. Shoot_01');
    fireEvent.change(subfolderInput, { target: { value: 'Beach_Session' } });
    fireEvent.click(screen.getByRole('button', { name: /Move 2 Photos/i }));

    await waitFor(() => {
      expect(moveVideosToFolder).toHaveBeenCalledWith(
        ['/Photos/001.jpg', '/Photos/002.jpg'],
        '/Photos/Beach_Session',
      );
      expect(useStore.getState().shootGroups.map((g) => g.id)).toEqual(['shoot-2']);
      expect(useStore.getState().undoStack.length).toBe(1);
    });
  });

  it('allows clearing and typing spaces when renaming a shoot, and marks an entire shoot for deletion', () => {
    render(
      <ShootGroupsView
        onRunShootGrouping={vi.fn()}
        onDownloadAndRunAi={vi.fn()}
        onRecluster={vi.fn()}
        onCancelShootGrouping={vi.fn()}
      />,
    );

    const nameInput = screen.getByLabelText('Shoot set name for Shoot 1') as HTMLInputElement;
    // Clear completely without getting stuck on the first character
    fireEvent.change(nameInput, { target: { value: '' } });
    expect(nameInput.value).toBe('');

    // Type a name with spaces (including trailing space while typing)
    fireEvent.change(nameInput, { target: { value: 'Beach ' } });
    expect(nameInput.value).toBe('Beach ');
    fireEvent.change(nameInput, { target: { value: 'Beach Sunset' } });
    fireEvent.blur(nameInput);
    expect(useStore.getState().shootGroups[0]?.name).toBe('Beach Sunset');
    expect(useStore.getState().shootGroups[0]?.suggestedFolderName).toBe('Beach Sunset');

    // Mark entire shoot for deletion, then toggle back to pending
    const deleteButtons = screen.getAllByRole('button', { name: /Mark Delete/i });
    fireEvent.click(deleteButtons[0]!);
    expect(useStore.getState().videos.find((v) => v.id === 'p1')?.status).toBe('delete');
    expect(useStore.getState().videos.find((v) => v.id === 'p2')?.status).toBe('delete');
    expect(useStore.getState().videos.find((v) => v.id === 'p3')?.status).toBe('pending');

    fireEvent.click(screen.getByRole('button', { name: /Unmark Delete/i }));
    expect(useStore.getState().videos.find((v) => v.id === 'p1')?.status).toBe('pending');
    expect(useStore.getState().videos.find((v) => v.id === 'p2')?.status).toBe('pending');
  });
});
