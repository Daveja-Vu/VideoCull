// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps, ReactNode } from 'react';
import { vi } from 'vitest';
import ReviewMode from '../../../src/components/ReviewMode';
import CommandPalette from '../../../src/components/CommandPalette';
import { finishOutboundFileDrag } from '../../../src/fileDrag';
import useStore from '../../../src/store';
import { resetPerfDevMock } from '../../helpers/perfDevMock';
import { makeVideo } from '../../helpers/videoFactory';

const videoSkinTogglePlayback = vi.hoisted(() => vi.fn());
const videoSkinRender = vi.hoisted(() => vi.fn());
const playerHotkeyRender = vi.hoisted(() => vi.fn((_props: { disabled?: boolean }) => null));

vi.mock('@videojs/react', () => ({ Hotkey: playerHotkeyRender }));

vi.mock('@videojs/react/video', () => ({
  VideoPlayer: ({ children }: { children: ReactNode }) => {
    videoSkinRender();
    return children;
  },
  NeutralVideoSkin: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div
      className={className}
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key.toLowerCase() === 'k' && !event.defaultPrevented) {
          event.preventDefault();
          videoSkinTogglePlayback();
        }
      }}
    >
      {children}
    </div>
  ),
  Video: (props: ComponentProps<'video'>) => <video {...props} />,
}));

vi.mock('../../../src/components/ThumbnailStrip', () => ({
  default: () => <div data-testid="thumbnail-strip">thumbs</div>,
}));

vi.mock('../../../src/perf-dev', async () => await import('../../helpers/perfDevMock'));

function installElectronApiMock() {
  const electronAPI = {
    openVideo: vi.fn().mockResolvedValue(true),
    openInExplorer: vi.fn().mockResolvedValue(true),
    setPhotoFullscreen: vi.fn().mockResolvedValue(true),
    startFileDrag: vi.fn(),
    saveReviewState: vi.fn().mockResolvedValue(true),
    getCommands: vi.fn().mockResolvedValue([]),
    moveVideosToFolder: vi.fn().mockImplementation(async (filePaths: string[], targetFolder: string) =>
      filePaths.map((p, idx) => ({
        path: p,
        newPath: `${targetFolder}\\moved-${idx}.mp4`,
        newId: `moved-${idx}`,
        success: true,
      })),
    ),
  };
  Object.assign(window, { electronAPI });
  return electronAPI;
}

function getStoreApi() {
  return useStore as typeof useStore & {
    getInitialState: () => ReturnType<typeof useStore.getState>;
  };
}

describe('ReviewMode behavior', () => {
  beforeEach(() => {
    videoSkinTogglePlayback.mockReset();
    videoSkinRender.mockReset();
    playerHotkeyRender.mockClear();
    installElectronApiMock();
    resetPerfDevMock();
    const store = getStoreApi();
    store.setState(store.getInitialState(), true);
  });

  afterEach(() => {
    finishOutboundFileDrag();
    vi.restoreAllMocks();
  });

  test('marks the current video as keep and advances to the next review item', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    const beta = makeVideo('beta', { path: 'D:\\Media\\beta.mp4' });
    useStore.setState({
      videos: [alpha, beta],
      filteredVideos: [alpha, beta],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha', 'beta'],
    });

    render(<ReviewMode />);

    expect(screen.getByText('alpha.mp4')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /^Keep/ }));

    await waitFor(() => {
      expect(useStore.getState().videos.find((video) => video.id === 'alpha')?.status).toBe('keep');
      expect(screen.getByText('beta.mp4')).toBeTruthy();
    });
  });

  test('undo reverts the newest edit and returns Review to the video it changed', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    const beta = makeVideo('beta', { path: 'D:\\Media\\beta.mp4' });
    useStore.setState({
      videos: [alpha, beta],
      filteredVideos: [alpha, beta],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha', 'beta'],
    });

    render(<ReviewMode />);
    await userEvent.click(screen.getByRole('button', { name: /^Keep/ }));
    await waitFor(() => expect(screen.getByText('beta.mp4')).toBeTruthy());

    await userEvent.click(screen.getByRole('button', { name: /^Undo/ }));

    await waitFor(() => expect(screen.getByText('alpha.mp4')).toBeTruthy());
    expect(useStore.getState().videos[0].status).toBe('pending');
    expect(useStore.getState().redoStack.map((entry) => entry.label)).toEqual(['Keep · alpha.mp4']);
  });

  test('shows the decision as a labelled badge only on decided videos', () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4', status: 'delete' });
    const beta = makeVideo('beta', { path: 'D:\\Media\\beta.mp4' });
    useStore.setState({
      videos: [alpha, beta],
      filteredVideos: [alpha, beta],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha', 'beta'],
    });

    const { container } = render(<ReviewMode />);
    expect(container.querySelector('.review-status-badge')?.textContent).toBe('Delete');

    act(() => useStore.getState().setReviewIndex(1));
    expect(container.querySelector('.review-status-badge')).toBeNull();
  });

  test('names the folder it reviews, also when filtered to a folder and its subfolders', () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\Trips\\alpha.mp4' });
    const beta = makeVideo('beta', { path: 'D:\\Media\\Clips\\beta.mp4' });
    useStore.setState({
      videos: [alpha, beta],
      filteredVideos: [alpha],
      folderFilter: { path: 'D:\\Media\\Trips', includeSubfolders: true },
      reviewMode: true,
      // Past the last video: the finished screen, headed with the scope.
      reviewIndex: 1,
    });

    render(<ReviewMode />);
    expect(screen.getByRole('heading', { name: 'Trips' })).toBeTruthy();
  });

  test('opens the file in the external player when the video cannot play in review', async () => {
    const electronAPI = installElectronApiMock();
    const unsupportedVideo = makeVideo('legacy', {
      path: 'D:\\Media\\legacy.avi',
      compatible: false,
    });
    useStore.setState({
      videos: [unsupportedVideo],
      filteredVideos: [unsupportedVideo],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['legacy'],
    });

    render(<ReviewMode />);

    await userEvent.click(screen.getByRole('button', { name: /^Open External/ }));

    await waitFor(() => {
      expect(electronAPI.openVideo).toHaveBeenCalledWith('D:\\Media\\legacy.avi');
    });
  });

  test('marks the current video for deletion and advances to the next review item', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    const beta = makeVideo('beta', { path: 'D:\\Media\\beta.mp4' });
    useStore.setState({
      videos: [alpha, beta],
      filteredVideos: [alpha, beta],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha', 'beta'],
    });

    render(<ReviewMode />);

    expect(screen.getByText('alpha.mp4')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /^Delete/ }));

    await waitFor(() => {
      expect(useStore.getState().videos.find((video) => video.id === 'alpha')?.status).toBe('delete');
      expect(screen.getByText('beta.mp4')).toBeTruthy();
    });
  });

  test('supports keep, delete, and skip shortcuts through to review completion', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    const beta = makeVideo('beta', { path: 'D:\\Media\\beta.mp4' });
    const gamma = makeVideo('gamma', { path: 'D:\\Media\\gamma.mp4' });
    useStore.setState({
      videos: [alpha, beta, gamma],
      filteredVideos: [alpha, beta, gamma],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha', 'beta', 'gamma'],
    });

    render(<ReviewMode />);

    fireEvent.keyDown(window, { key: 'k' });
    await waitFor(() => {
      expect(useStore.getState().videos.find((video) => video.id === 'alpha')?.status).toBe('keep');
      expect(screen.getByText('beta.mp4')).toBeTruthy();
    });

    fireEvent.keyDown(window, { key: 'd' });
    await waitFor(() => {
      expect(useStore.getState().videos.find((video) => video.id === 'beta')?.status).toBe('delete');
      expect(screen.getByText('gamma.mp4')).toBeTruthy();
    });

    fireEvent.keyDown(window, { key: 's' });
    await waitFor(() => {
      expect(useStore.getState().videos.find((video) => video.id === 'gamma')?.status).toBe('skipped');
      expect(screen.getByText('Review complete')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Back to Grid' })).toBeTruthy();
    });
  });

  test('falls back to the current filtered list when review scope ids are not set', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    const beta = makeVideo('beta', { path: 'D:\\Media\\beta.mp4' });
    useStore.setState({
      videos: [alpha, beta],
      filteredVideos: [beta],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: null,
    });

    render(<ReviewMode />);

    expect(screen.getByText('beta.mp4')).toBeTruthy();
    expect(screen.queryByText('alpha.mp4')).toBeNull();
  });

  test('the palette changes the scope of an already mounted Review player', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const videos = ['alpha', 'beta', 'gamma'].map((id) => makeVideo(id));
    useStore.setState({
      videos, filteredVideos: videos, reviewMode: true, reviewIndex: 0,
      reviewScopeIds: ['beta', 'gamma'], duplicateGroupsMode: true,
    });
    const { container } = render(<>
      <ReviewMode />
      <CommandPalette initialQuery="@alpha" onClose={vi.fn()} />
    </>);
    expect(container.querySelector('.review-filename')?.textContent).toBe('beta.mp4');

    await act(async () => fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter', ctrlKey: true }));
    expect(container.querySelector('.review-filename')?.textContent).toBe('alpha.mp4');
    expect(useStore.getState().activeReviewVideoPath).toBe(videos[0].path);
    expect(useStore.getState().reviewPosition).toEqual({ index: 0, total: 3 });
  });

  test('an unscoped Review keeps its snapshot when filters change after a decision', () => {
    const videos = ['alpha', 'beta'].map((id) => makeVideo(id));
    useStore.setState({ videos, filteredVideos: videos, statusFilter: 'pending', reviewMode: true, reviewScopeIds: null });
    render(<ReviewMode />);

    act(() => useStore.getState().setVideoStatus('alpha', 'keep'));
    expect(useStore.getState().filteredVideos.map((video) => video.id)).toEqual(['beta']);
    expect(screen.getByText('alpha.mp4')).toBeTruthy();
    expect(useStore.getState().reviewPosition).toEqual({ index: 0, total: 2 });
  });

  test('uses centered preview layout until playback starts', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    useStore.setState({
      videos: [alpha],
      filteredVideos: [alpha],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha'],
    });

    const { container } = render(<ReviewMode />);
    const root = container.querySelector('.review-mode');

    expect(root?.classList.contains('review-preview')).toBe(true);
    expect(root?.classList.contains('review-playing')).toBe(false);

    await userEvent.click(screen.getByRole('button', { name: /^Play/ }));

    expect(root?.classList.contains('review-playing')).toBe(true);
    expect(root?.classList.contains('review-preview')).toBe(false);
    expect(root?.classList.contains('review-controls-persistent')).toBe(false);
  });

  test('Space pauses and resumes in place, and Enter, Esc or the button returns to the thumbnails', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    useStore.setState({
      videos: [alpha],
      filteredVideos: [alpha],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha'],
    });
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { configurable: true, value: true });
      this.dispatchEvent(new Event('pause'));
    });
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { configurable: true, value: false });
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    });

    const { container } = render(<ReviewMode />);
    const root = container.querySelector('.review-mode');
    await userEvent.click(screen.getByRole('button', { name: /^Play/ }));
    const player = container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(player, 'paused', { configurable: true, value: false });
    player.currentTime = 12;

    await act(async () => fireEvent.keyDown(window, { key: ' ' }));
    expect(pause).toHaveBeenCalledTimes(1);
    expect(container.querySelector('video')).toBe(player);
    expect(player.currentTime).toBe(12);
    expect(root?.classList.contains('review-playing')).toBe(true);
    expect(screen.getByRole('button', { name: /^Play/ })).toBeTruthy();

    await act(async () => fireEvent.keyDown(window, { key: ' ' }));
    expect(play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /^Pause/ })).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: /^Thumbnails/ }));
    expect(root?.classList.contains('review-preview')).toBe(true);
    expect(screen.getByRole('button', { name: /^Play/ })).toBeTruthy();

    await act(async () => fireEvent.keyDown(window, { key: 'Enter' }));
    expect(root?.classList.contains('review-playing')).toBe(true);
    expect(pause).toHaveBeenCalledTimes(1);
    await act(async () => fireEvent.keyDown(window, { key: 'Enter' }));
    expect(root?.classList.contains('review-preview')).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: /^Play/ }));
    await act(async () => fireEvent.keyDown(window, { key: 'Escape' }));
    expect(root?.classList.contains('review-preview')).toBe(true);
    expect(useStore.getState().reviewMode).toBe(true);
  });

  test('keeps Review playback controls visible when the preference is enabled', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    const current = useStore.getState();
    useStore.setState({
      videos: [alpha],
      filteredVideos: [alpha],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha'],
      settings: {
        ...current.settings,
        keepReviewControlsVisible: true,
      },
    });

    const { container } = render(<ReviewMode />);
    const root = container.querySelector('.review-mode');

    expect(root?.classList.contains('review-controls-persistent')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: /^Play/ }));
    expect(root?.classList.contains('review-controls-persistent')).toBe(true);
  });

  test('the favorite key toggles the favorite like a click, and does nothing while the feature is hidden', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    const current = useStore.getState();
    useStore.setState({
      videos: [alpha],
      filteredVideos: [alpha],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha'],
    });
    render(<ReviewMode />);

    await act(async () => fireEvent.keyDown(window, { key: 'v' }));
    expect(useStore.getState().videos[0].favorite).toBe(true);
    await act(async () => fireEvent.keyDown(window, { key: 'v' }));
    expect(useStore.getState().videos[0].favorite).toBeFalsy();

    useStore.setState({ settings: { ...current.settings, features: { ...current.settings.features, favorites: false } } });
    const event = new KeyboardEvent('keydown', { key: 'v', cancelable: true });
    await act(async () => { window.dispatchEvent(event); });
    expect(useStore.getState().videos[0].favorite).toBeFalsy();
    expect(event.defaultPrevented).toBe(false);
  });

  test('the rating keys raise and lower one star, stop at both ends, and do nothing while ratings are hidden', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    const current = useStore.getState();
    useStore.setState({
      videos: [alpha],
      filteredVideos: [alpha],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha'],
    });
    render(<ReviewMode />);
    const rating = () => useStore.getState().videos[0].rating ?? 0;
    const press = async (key: string) => act(async () => fireEvent.keyDown(window, { key }));

    await press('-');
    expect(rating()).toBe(0);
    for (const expected of [1, 2, 3, 4, 5, 5]) {
      await press('=');
      expect(rating()).toBe(expected);
    }
    await press('-');
    expect(rating()).toBe(4);
    for (let i = 0; i < 5; i += 1) await press('-');
    expect(rating()).toBe(0);

    await press('=');
    useStore.setState({ settings: { ...current.settings, features: { ...current.settings.features, ratings: false } } });
    const event = new KeyboardEvent('keydown', { key: '=', cancelable: true });
    await act(async () => { window.dispatchEvent(event); });
    expect(rating()).toBe(1);
    expect(event.defaultPrevented).toBe(false);
  });

  test('seeks by the configured step with the app keys and the player hotkeys', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    const current = useStore.getState();
    useStore.setState({
      videos: [alpha],
      filteredVideos: [alpha],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha'],
      settings: { ...current.settings, seekStepSecs: 15 },
    });

    const { container } = render(<ReviewMode />);
    await userEvent.click(screen.getByRole('button', { name: /^Play/ }));
    const video = container.querySelector('video')!;
    video.currentTime = 20;

    await act(async () => fireEvent.keyDown(window, { key: 'ArrowRight' }));
    expect(video.currentTime).toBe(35);
    await act(async () => fireEvent.keyDown(window, { key: 'ArrowLeft' }));
    expect(video.currentTime).toBe(20);

    const hotkeyValues = Object.fromEntries(
      playerHotkeyRender.mock.calls
        .map(([props]) => props as { keys: string; action: string; value?: number })
        .filter((props) => props.action === 'seekStep')
        .map((props) => [props.keys, props.value]),
    );
    expect(hotkeyValues).toEqual({ ArrowRight: 15, l: 15, ArrowLeft: -15, j: -15 });
  });

  test('keeps review shortcuts active after the video player receives focus', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    const beta = makeVideo('beta', { path: 'D:\\Media\\beta.mp4' });
    useStore.setState({
      videos: [alpha, beta],
      filteredVideos: [alpha, beta],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha', 'beta'],
    });

    const { container } = render(<ReviewMode />);
    await userEvent.click(screen.getByRole('button', { name: /^Play/ }));

    const player = container.querySelector<HTMLElement>('.review-video-skin')!;
    player.focus();
    fireEvent.keyDown(player, { key: 'k' });

    await waitFor(() => {
      expect(useStore.getState().videos.find((video) => video.id === 'alpha')?.status).toBe('keep');
      expect(screen.getByText('beta.mp4')).toBeTruthy();
    });
    expect(videoSkinTogglePlayback).not.toHaveBeenCalled();
  });

  test('updates bookmarks without rerendering the active player', async () => {
    const alpha = makeVideo('alpha');
    useStore.setState({
      videos: [alpha],
      filteredVideos: [alpha],
      reviewScopeIds: ['alpha'],
    });
    const { container, rerender } = render(<ReviewMode />);
    await userEvent.click(screen.getByRole('button', { name: /^Play/ }));
    const video = container.querySelector('video')!;
    const initialRenders = videoSkinRender.mock.calls.length;

    video.currentTime = 3;
    fireEvent.timeUpdate(video);
    await userEvent.click(screen.getByTitle('Bookmark current position (B)'));
    expect(useStore.getState().videos[0].bookmarks).toEqual([3]);
    expect(container.querySelector('video')).toBe(video);
    expect(videoSkinRender).toHaveBeenCalledTimes(initialRenders);

    await userEvent.click(screen.getByTitle('Remove bookmark'));
    expect(useStore.getState().videos[0].bookmarks).toEqual([]);
    expect(videoSkinRender).toHaveBeenCalledTimes(initialRenders);

    rerender(<ReviewMode keyboardBlocked />);
    expect(playerHotkeyRender.mock.lastCall?.[0].disabled).toBe(true);
    expect(videoSkinRender).toHaveBeenCalledTimes(initialRenders);
    expect(container.querySelector('video')).toBe(video);
    rerender(<ReviewMode />);
    expect(playerHotkeyRender.mock.lastCall?.[0].disabled).toBe(false);
    expect(videoSkinRender).toHaveBeenCalledTimes(initialRenders);
  });

  test('scrubs with wheel over the video, coalesces while seeking, ignores controls/modifiers, and respects wheelSeek setting', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    useStore.setState({
      videos: [alpha],
      filteredVideos: [alpha],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha'],
    });
    const { container } = render(<ReviewMode />);
    await userEvent.click(screen.getByRole('button', { name: /^Play/ }));

    const skin = container.querySelector<HTMLElement>('.review-video-skin')!;
    const video = skin.querySelector('video')!;
    let seeking = false;
    Object.defineProperty(video, 'duration', { value: 120, configurable: true });
    Object.defineProperty(video, 'seeking', { get: () => seeking, configurable: true });
    video.currentTime = 20;

    // 100px = 2.5s at 1x sensitivity
    const forward = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 });
    skin.dispatchEvent(forward);
    expect(forward.defaultPrevented).toBe(true);
    expect(video.currentTime).toBe(22.5);

    // Clamps to duration and 0
    skin.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 10000 }));
    expect(video.currentTime).toBe(120);
    skin.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -10000 }));
    expect(video.currentTime).toBe(0);

    // Sensitivity scaling
    act(() => {
      const current = useStore.getState();
      useStore.setState({ settings: { ...current.settings, wheelSeekSensitivity: 2 } });
    });
    video.currentTime = 30;
    skin.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 }));
    expect(video.currentTime).toBe(35);

    // Alt speeds up 4x (+20s at 2x sensitivity) and Shift slows to 0.1x (+/-0.5s, including deltaX)
    const fastWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100, altKey: true });
    skin.dispatchEvent(fastWheel);
    expect(fastWheel.defaultPrevented).toBe(true);
    expect(video.currentTime).toBe(55);

    const fineWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100, shiftKey: true });
    skin.dispatchEvent(fineWheel);
    expect(fineWheel.defaultPrevented).toBe(true);
    expect(video.currentTime).toBeCloseTo(55.5);

    const fineHorizontalWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: -100, deltaY: 0, shiftKey: true });
    skin.dispatchEvent(fineHorizontalWheel);
    expect(fineHorizontalWheel.defaultPrevented).toBe(true);
    expect(video.currentTime).toBeCloseTo(55);

    video.currentTime = 35;

    // Coalesces multiple wheel events while seeking is in flight and applies latest on seeked
    seeking = true;
    skin.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 })); // +5 -> 40 queued
    skin.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 })); // +5 -> 45 queued
    expect(video.currentTime).toBe(35);
    seeking = false;
    fireEvent(video, new Event('seeked'));
    expect(video.currentTime).toBe(45);

    // A seek made elsewhere drops the queued wheel step, and the next step counts from there
    seeking = true;
    skin.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 })); // 50 queued
    video.currentTime = 10;
    fireEvent(video, new Event('seeking'));
    seeking = false;
    fireEvent(video, new Event('seeked'));
    expect(video.currentTime).toBe(10);
    seeking = true;
    video.currentTime = 40;
    fireEvent(video, new Event('seeking'));
    skin.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 }));
    seeking = false;
    fireEvent(video, new Event('seeked'));
    expect(video.currentTime).toBe(45);

    // Ignores ctrlKey / metaKey zoom gestures
    const ctrlWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100, ctrlKey: true });
    skin.dispatchEvent(ctrlWheel);
    expect(ctrlWheel.defaultPrevented).toBe(false);
    expect(video.currentTime).toBe(45);

    // Ignores wheel over controls / menu
    const controls = document.createElement('div');
    controls.className = 'video-controls-content';
    skin.appendChild(controls);
    const controlsWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 });
    controls.dispatchEvent(controlsWheel);
    expect(controlsWheel.defaultPrevented).toBe(false);
    expect(video.currentTime).toBe(45);

    // Ignores wheel events outside the player skin
    const outsideWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 });
    container.querySelector('.review-mode')!.dispatchEvent(outsideWheel);
    expect(outsideWheel.defaultPrevented).toBe(false);
    expect(video.currentTime).toBe(45);

    // Does nothing when disabled
    act(() => {
      const current = useStore.getState();
      useStore.setState({ settings: { ...current.settings, wheelSeek: false } });
    });
    const disabledWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 });
    skin.dispatchEvent(disabledWheel);
    expect(disabledWheel.defaultPrevented).toBe(false);
    expect(video.currentTime).toBe(45);
  });

  test('syncs video.loop on loopPlayback changes without rerendering the active player', async () => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    useStore.setState({
      videos: [alpha],
      filteredVideos: [alpha],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha'],
    });
    const { container } = render(<ReviewMode />);
    await userEvent.click(screen.getByRole('button', { name: /^Play/ }));
    const video = container.querySelector('video')!;
    const initialRenders = videoSkinRender.mock.calls.length;

    expect(video.loop).toBe(false);
    act(() => {
      const current = useStore.getState();
      useStore.setState({ settings: { ...current.settings, loopPlayback: true } });
    });

    expect(video.loop).toBe(true);
    expect(container.querySelector('video')).toBe(video);
    expect(videoSkinRender).toHaveBeenCalledTimes(initialRenders);
  });

  test.each([
    ['keep', 'review-keep'],
    ['delete', 'review-delete'],
    ['skipped', 'review-skip'],
  ] as const)('shows the %s decision hue when reopening a decided video', (status, expectedClass) => {
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4', status });
    useStore.setState({
      videos: [alpha],
      filteredVideos: [alpha],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha'],
    });

    const { container } = render(<ReviewMode />);

    expect(container.querySelector('.review-mode')?.classList.contains(expectedClass)).toBe(true);
  });

  test('pressing folder hotkeys 1 and 2 moves the current item and advances to the next item', async () => {
    const electronAPI = installElectronApiMock();
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.jpg', filename: 'alpha.jpg' });
    const beta = makeVideo('beta', { path: 'D:\\Media\\beta.jpg', filename: 'beta.jpg' });
    const gamma = makeVideo('gamma', { path: 'D:\\Media\\gamma.jpg', filename: 'gamma.jpg' });
    const current = useStore.getState();
    useStore.setState({
      directory: 'D:\\Media',
      directories: ['D:\\Media'],
      videos: [alpha, beta, gamma],
      filteredVideos: [alpha, beta, gamma],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha', 'beta', 'gamma'],
      settings: {
        ...current.settings,
        folderHotkeys: {
          '1': { folderPath: 'D:\\Sorted\\Folder1', label: 'Keepers' },
          '2': { folderPath: 'D:\\Sorted\\Folder2', label: 'Selects' },
        },
      },
    });

    render(<ReviewMode />);
    expect(screen.getByText('alpha.jpg')).toBeTruthy();

    // Even if a button has focus, pressing '1' moves the current file and advances to beta.jpg
    const deleteButton = screen.getByRole('button', { name: /^Delete/ });
    deleteButton.focus();
    fireEvent.keyDown(deleteButton, { key: '1', code: 'Digit1' });

    await waitFor(() => {
      expect(electronAPI.moveVideosToFolder).toHaveBeenCalledWith(['D:\\Media\\alpha.jpg'], 'D:\\Sorted\\Folder1');
      expect(screen.getByText('beta.jpg')).toBeTruthy();
    });

    // Pressing '2' moves beta.jpg to Folder2 and advances to gamma.jpg
    fireEvent.keyDown(window, { key: '2', code: 'Digit2' });

    await waitFor(() => {
      expect(electronAPI.moveVideosToFolder).toHaveBeenCalledWith(['D:\\Media\\beta.jpg'], 'D:\\Sorted\\Folder2');
      expect(screen.getByText('gamma.jpg')).toBeTruthy();
    });
  });

  test('preloads and decodes adjacent photos in Review mode while skipping videos', async () => {
    const preloadedSrcs: string[] = [];
    const decodeSpy = vi.fn().mockResolvedValue(undefined);
    const OriginalImage = window.Image;
    class MockImage {
      decoding = '';
      private _src = '';
      get src() { return this._src; }
      set src(value: string) {
        this._src = value;
        preloadedSrcs.push(value);
      }
      decode = decodeSpy;
    }
    vi.stubGlobal('Image', MockImage);

    try {
      const p0 = makeVideo('p0', { path: '/Photos/p0.jpg', filename: 'p0.jpg', durationSecs: 0 });
      const p1 = makeVideo('p1', { path: '/Photos/p1.png', filename: 'p1.png', durationSecs: 0 });
      const v2 = makeVideo('v2', { path: '/Photos/v2.mp4', filename: 'v2.mp4', durationSecs: 10 });
      const p3 = makeVideo('p3', { path: '/Photos/p3.heic', filename: 'p3.heic', durationSecs: 0, thumbnails: ['/cache/p3/thumb_01.jpg'] });
      const p4 = makeVideo('p4', { path: '/Photos/p4.webp', filename: 'p4.webp', durationSecs: 0 });
      useStore.setState({
        videos: [p0, p1, v2, p3, p4],
        filteredVideos: [p0, p1, v2, p3, p4],
        reviewMode: true,
        reviewIndex: 0,
        reviewScopeIds: ['p0', 'p1', 'v2', 'p3', 'p4'],
      });

      render(<ReviewMode />);

      // At index 0: preloads +1 (p1.png) and +3 (p3.heic via thumb fallback), skips +2 (v2.mp4) and +4 (out of window)
      expect(preloadedSrcs).toEqual([
        `video://local/${encodeURIComponent('/Photos/p1.png')}`,
        `thumb://local/${encodeURIComponent('/cache/p3/thumb_01.jpg')}`,
      ]);
      expect(decodeSpy).toHaveBeenCalledTimes(2);

      // Advance to index 1: p4.webp enters the +3 window and p0.jpg enters the -1 window
      fireEvent.keyDown(window, { key: 'ArrowRight' });
      await waitFor(() => {
        expect(preloadedSrcs).toContain(`video://local/${encodeURIComponent('/Photos/p4.webp')}`);
        expect(preloadedSrcs).toContain(`video://local/${encodeURIComponent('/Photos/p0.jpg')}`);
      });
    } finally {
      vi.stubGlobal('Image', OriginalImage);
    }
  });

  test('supports click-to-zoom focus check, Esc reset, and zoom reset on photo navigation', async () => {
    const p1 = makeVideo('p1', { path: '/Photos/p1.jpg', filename: 'p1.jpg', durationSecs: 0, width: 4000, height: 3000 });
    const p2 = makeVideo('p2', { path: '/Photos/p2.jpg', filename: 'p2.jpg', durationSecs: 0, width: 4000, height: 3000 });
    useStore.setState({
      videos: [p1, p2],
      filteredVideos: [p1, p2],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['p1', 'p2'],
    });

    const { container } = render(<ReviewMode />);
    const frame = container.querySelector<HTMLElement>('.review-photo-frame')!;
    const img = container.querySelector<HTMLImageElement>('.review-photo-full')!;
    expect(frame.classList.contains('is-zoomed')).toBe(false);
    expect(screen.getByRole('button', { name: 'Fit' })).toBeTruthy();

    // Click photo frame to toggle 100% focus-check zoom
    fireEvent.click(frame, { clientX: 200, clientY: 150 });
    expect(frame.classList.contains('is-zoomed')).toBe(true);
    expect(img.style.transform).toContain('scale(');

    // Pressing Esc resets zoom to Fit without closing Review mode
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(frame.classList.contains('is-zoomed')).toBe(false);
    expect(useStore.getState().reviewMode).toBe(true);
    expect(screen.getByRole('button', { name: 'Fit' })).toBeTruthy();

    // Zoom in with the zoom button, then advance to p2 — zoom resets to Fit
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(frame.classList.contains('is-zoomed')).toBe(true);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(screen.getByText('p2.jpg')).toBeTruthy();
      expect(frame.classList.contains('is-zoomed')).toBe(false);
    });
  });

  it('displays actual photo resolution percentage (100% at 1:1 focus check) instead of Fit multiplier', () => {
    const portrait = makeVideo('portrait', {
      path: '/Photos/portrait.jpg',
      filename: 'portrait.jpg',
      durationSecs: 0,
      width: 2316,
      height: 3088,
    });
    useStore.setState({
      videos: [portrait],
      filteredVideos: [portrait],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['portrait'],
    });

    const { container } = render(<ReviewMode />);
    const frame = container.querySelector<HTMLElement>('.review-photo-frame')!;
    const img = container.querySelector<HTMLImageElement>('.review-photo-full')!;
    Object.defineProperty(frame, 'clientWidth', { configurable: true, value: 1950 });
    Object.defineProperty(frame, 'clientHeight', { configurable: true, value: 1240 });
    frame.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 1950,
      height: 1240,
      right: 1950,
      bottom: 1240,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Click to focus-check: CSS scale is ~2.49x Fit, which equals 100% actual resolution
    fireEvent.click(frame, { clientX: 975, clientY: 620 });
    expect(img.style.transform).toContain('scale(2.49)');
    expect(screen.getByRole('button', { name: '100%' })).toBeTruthy();

    // Clicking Zoom in (+1.5x) advances to 150% actual resolution
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(screen.getByRole('button', { name: '150%' })).toBeTruthy();
  });

  test('Space toggles built-in fullscreen photo viewer by default and Esc exits fullscreen before closing Review', async () => {
    const electronAPI = installElectronApiMock();
    const p1 = makeVideo('p1', { path: '/Photos/p1.jpg', filename: 'p1.jpg', durationSecs: 0, width: 4000, height: 3000 });
    const v2 = makeVideo('v2', { path: '/Photos/v2.mp4', filename: 'v2.mp4', durationSecs: 10 });
    useStore.setState({
      videos: [p1, v2],
      filteredVideos: [p1, v2],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['p1', 'v2'],
    });

    const { container } = render(<ReviewMode />);
    const root = container.querySelector<HTMLElement>('.review-mode')!;
    expect(root.classList.contains('is-photo-fullscreen')).toBe(false);

    // Space enters built-in fullscreen instead of opening external viewer
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    await waitFor(() => {
      expect(root.classList.contains('is-photo-fullscreen')).toBe(true);
    });
    expect(electronAPI.setPhotoFullscreen).toHaveBeenCalledWith(true);
    expect(electronAPI.openVideo).not.toHaveBeenCalled();

    // Esc exits fullscreen without closing Review mode
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(root.classList.contains('is-photo-fullscreen')).toBe(false);
    });
    expect(electronAPI.setPhotoFullscreen).toHaveBeenCalledWith(false);
    expect(useStore.getState().reviewMode).toBe(true);

    // Re-enter fullscreen and advance to a video — fullscreen exits automatically
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    await waitFor(() => {
      expect(root.classList.contains('is-photo-fullscreen')).toBe(true);
    });
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(screen.getByText('v2.mp4')).toBeTruthy();
      expect(root.classList.contains('is-photo-fullscreen')).toBe(false);
    });
  });

  test('Space opens external viewer for photos when photoSpacebarAction is set to external', () => {
    const electronAPI = installElectronApiMock();
    const p1 = makeVideo('p1', { path: '/Photos/p1.jpg', filename: 'p1.jpg', durationSecs: 0 });
    useStore.setState((state) => ({
      videos: [p1],
      filteredVideos: [p1],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['p1'],
      settings: {
        ...state.settings,
        photoSpacebarAction: 'external',
      },
    }));

    const { container } = render(<ReviewMode />);
    const root = container.querySelector<HTMLElement>('.review-mode')!;

    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(electronAPI.openVideo).toHaveBeenCalledWith('/Photos/p1.jpg');
    expect(electronAPI.setPhotoFullscreen).not.toHaveBeenCalled();
    expect(root.classList.contains('is-photo-fullscreen')).toBe(false);
  });

  test('exiting Review mode requests grid scroll to the last evaluated photo', async () => {
    const p1 = makeVideo('p1', { path: '/Photos/p1.jpg', filename: 'p1.jpg', durationSecs: 0 });
    const p2 = makeVideo('p2', { path: '/Photos/p2.jpg', filename: 'p2.jpg', durationSecs: 0 });
    const p3 = makeVideo('p3', { path: '/Photos/p3.jpg', filename: 'p3.jpg', durationSecs: 0 });
    useStore.setState({
      videos: [p1, p2, p3],
      filteredVideos: [p1, p2, p3],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['p1', 'p2', 'p3'],
    });

    render(<ReviewMode />);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(screen.getByText('p3.jpg')).toBeTruthy();
    });

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useStore.getState().reviewMode).toBe(false);
    expect(useStore.getState().gridVideoJump?.videoId).toBe('p3');
  });

  test('dims the review center when the video belongs to an offline folder', () => {
    const away = makeVideo('away', { path: 'D:\\Media\\Share\\away.mp4', offline: true });
    useStore.setState({
      videos: [away],
      filteredVideos: [away],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['away'],
    });

    const { container } = render(<ReviewMode />);

    expect(container.querySelector('.review-mode')?.classList.contains('review-offline')).toBe(true);
  });

  test('drags the active video from review preview and playing video without dragging player controls or rerendering', async () => {
    const startFileDrag = vi.mocked(window.electronAPI!.startFileDrag);
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4', thumbnails: ['C:\\Cache\\alpha_01.jpg'] });
    const offline = makeVideo('offline', { path: 'D:\\Media\\offline.mp4', offline: true });

    useStore.setState({
      videos: [alpha, offline],
      filteredVideos: [alpha, offline],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha', 'offline'],
    });

    const { container } = render(<ReviewMode />);
    const thumbs = container.querySelector('.review-thumbs')!;
    expect(thumbs.getAttribute('draggable')).toBe('true');

    const previewDrag = new Event('dragstart', { bubbles: true, cancelable: true });
    thumbs.dispatchEvent(previewDrag);
    expect(previewDrag.defaultPrevented).toBe(true);
    expect(startFileDrag).toHaveBeenCalledWith({
      filePaths: [alpha.path],
      thumbnailPath: 'C:\\Cache\\alpha_01.jpg',
    });

    startFileDrag.mockClear();
    await userEvent.click(screen.getByRole('button', { name: /^Play/ }));
    const initialRenders = videoSkinRender.mock.calls.length;
    const videoEl = container.querySelector('video')!;
    const skin = container.querySelector('.review-video-skin')!;
    expect(videoEl.draggable).toBe(true);
    expect(thumbs.getAttribute('draggable')).toBe('false');

    const videoDrag = new Event('dragstart', { bubbles: true, cancelable: true });
    videoEl.dispatchEvent(videoDrag);
    expect(videoDrag.defaultPrevented).toBe(true);
    expect(startFileDrag).toHaveBeenCalledWith({
      filePaths: [alpha.path],
      thumbnailPath: 'C:\\Cache\\alpha_01.jpg',
    });
    expect(videoSkinRender).toHaveBeenCalledTimes(initialRenders);

    // Dragging inside player controls must not trigger file drag.
    startFileDrag.mockClear();
    const controls = document.createElement('div');
    controls.className = 'video-controls-content';
    skin.appendChild(controls);
    const controlsDrag = new Event('dragstart', { bubbles: true, cancelable: true });
    controls.dispatchEvent(controlsDrag);
    expect(controlsDrag.defaultPrevented).toBe(false);
    expect(startFileDrag).not.toHaveBeenCalled();

    // Offline videos cannot be dragged out in preview mode.
    await userEvent.keyboard('{Escape}');
    await userEvent.click(container.querySelector('.review-nav-right')!);
    expect(container.querySelector('.review-thumbs')?.getAttribute('draggable')).toBe('false');
    fireEvent.dragStart(container.querySelector('.review-thumbs')!);
    expect(startFileDrag).not.toHaveBeenCalled();
  });

  test('reveals the active video in the file manager from the Review action bar across platforms and disables when offline', async () => {
    const openInExplorer = vi.mocked(window.electronAPI!.openInExplorer);
    const alpha = makeVideo('alpha', { path: 'D:\\Media\\alpha.mp4' });
    const offline = makeVideo('offline', { path: 'D:\\Media\\offline.mp4', offline: true });

    useStore.setState({
      videos: [alpha, offline],
      filteredVideos: [alpha, offline],
      reviewMode: true,
      reviewIndex: 0,
      reviewScopeIds: ['alpha', 'offline'],
    });

    const platformCases = [
      { platform: 'win32', label: 'Reveal in Explorer', shortcut: 'Ctrl+E' },
      { platform: 'darwin', label: 'Reveal in Finder', shortcut: 'Cmd+E' },
      { platform: 'linux', label: 'Reveal in File Manager', shortcut: 'Ctrl+E' },
    ] as const;

    for (const { platform, label, shortcut } of platformCases) {
      Object.assign(window.electronAPI!, { platform });
      const { unmount } = render(<ReviewMode />);
      const revealBtn = screen.getByRole('button', { name: label });
      expect(revealBtn.getAttribute('title')).toBe(`${label} (${shortcut})`);
      expect(revealBtn.querySelector('kbd')?.textContent).toBe(shortcut);
      expect((revealBtn as HTMLButtonElement).disabled).toBe(false);

      await userEvent.click(revealBtn);
      expect(openInExplorer).toHaveBeenCalledWith(alpha.path);
      openInExplorer.mockClear();
      unmount();
    }

    // Works while playing and disables on offline videos.
    Object.assign(window.electronAPI!, { platform: 'win32' });
    const { container } = render(<ReviewMode />);
    await userEvent.click(screen.getByRole('button', { name: /^Play/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Reveal in Explorer' }));
    expect(openInExplorer).toHaveBeenCalledWith(alpha.path);
    openInExplorer.mockClear();

    await userEvent.keyboard('{Escape}');
    await userEvent.click(container.querySelector('.review-nav-right')!);
    const offlineRevealBtn = screen.getByRole('button', { name: 'Reveal in Explorer' }) as HTMLButtonElement;
    expect(offlineRevealBtn.disabled).toBe(true);
    await userEvent.click(offlineRevealBtn);
    expect(openInExplorer).not.toHaveBeenCalled();
  });
});
