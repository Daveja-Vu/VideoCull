<div align="center">

<h1 align="center"><sub><img src="src/assets/videocull-icon.png" alt="" width="36" height="36" /></sub> VideoCull — Photo Support Fork</h1>

<p align="center">A proof-of-concept fork of <a href="https://github.com/StippieDot/VideoCull">VideoCull</a> exploring photo culling, offline AI photo shoot grouping, external video encoding &amp; comparison queues, and keyboard-first media organization.</p>

<p align="center">
  <a href="#about-this-fork">About This Fork</a> ·
  <a href="#whats-different-in-this-fork">What's Different</a> ·
  <a href="#building-from-source">Build from Source</a> ·
  <a href="#upstream-videocull">Upstream Project</a> ·
  <a href="#license">License</a>
</p>

</div>

---

## About This Fork

This repository is a **proof-of-concept fork** built on top of **[VideoCull](https://github.com/StippieDot/VideoCull)** (currently synced with upstream **v2.8.1**).

Huge thanks to the original author, **[StippieDot](https://github.com/StippieDot)**, for creating and maintaining VideoCull. All of the core video culling, duplicate detection, partial-clip analysis, safe-delete workflow, and desktop architecture come from upstream. If you are looking for the official, supported VideoCull releases, installers, or documentation, head to the upstream project:

- **Upstream Repository:** [StippieDot/VideoCull](https://github.com/StippieDot/VideoCull)
- **Website & Docs:** [videocull.app](https://videocull.app/) · [docs.videocull.app](https://docs.videocull.app/)
- **Support the Original Author:** [Microsoft Store](https://apps.microsoft.com/detail/9NG9Z0CL73PC) · [GitHub Sponsors](https://github.com/sponsors/StippieDot) · [PayPal](https://paypal.me/stippiedot)

### Why This Fork Exists

Upstream VideoCull is focused on local video collections. This fork explores extending the same fast, local-first culling workflow to **photos alongside videos**—adding native photo scanning and EXIF thumbnailing, full-resolution focus-check zoom and edge-to-edge fullscreen viewing, offline ONNX vision clustering to group photos by shoot, and faster keyboard/sidebar tools for organizing kept files into folders.

> [!NOTE]
> **Platform Support:** This fork is developed and primarily tested on **macOS** (Apple Silicon). Pre-built Windows and Linux packages are generated via GitHub Actions for convenience, but they receive limited hands-on testing and may experience platform-specific quirks or issues.

---

## What's Different in This Fork

In addition to everything in upstream VideoCull v2.8.1, this fork adds and changes the following:

### Photo Culling & Media Mode
- **Photo format support:** Scans, thumbnails, reviews, sorts, and finds duplicates across `.jpg`, `.jpeg`, `.png`, `.webp`, `.heic`, `.avif`, `.gif`, `.bmp`, and `.tiff` alongside videos.
- **Media mode selector:** Switch between **Videos only**, **Photos only**, and **Both** on the start screen or in the sidebar (saved per recent session; single-media scans preserve cached entries of the other media type).
- **Fast in-process photo probing, single-read thumbnailing & viewport priority:** Reads web-native photos once into memory to extract dimensions, EXIF capture dates, and orientation and generate thumbnails with Electron's `nativeImage` (cutting SMB/NAS file opens by 3×, falling back to FFmpeg for rotated JPEGs, HEIC, AVIF, TIFF, or decode errors). A live viewport priority queue probes and thumbnails currently visible screens first in a single pass—reprioritizing immediately as you scroll or switch folders—while the rest completes in the background.
- **Photo metadata, counts, and sorting:** Displays dimensions (`width × height`), megapixel badges (`12 MP`), and format badges (`JPEG`, `PNG`, `WEBP`, `HEIC`, etc.), separate `XX Photos, YY Videos` counts, and dedicated **Photos** sort controls (`Name`, `Size`, `Resolution`, `Date`, `Rating`).
- **Single-frame photo duplicate comparison:** Stores and compares a single fingerprint frame for photos (~3× less cache and comparison work) and ranks keeper candidates by pixel area (`width × height`).
- **Mark Short Videos skips photos:** Batch short-video deletion never marks photos or counts them as unknown-duration videos.

### Photo Review, Zoom & Built-In Fullscreen Viewer
- **Full-resolution photo viewing & preloading:** Opens photos full-frame in Review mode (with automatic thumbnail fallback for non-browser-native formats like HEIC and TIFF) and preloads/decodes adjacent photos (3 ahead, 1 behind) for flicker-free navigation.
- **100% focus-check zoom & pan:** Click a photo to toggle 1:1 (100% actual resolution) zoom centered on the click point, scroll to zoom further, drag to pan while zoomed, use the floating zoom pill (`Fit` / `%`), or press `Esc` to reset to Fit.
- **Built-in fullscreen photo lightbox (`Space`):** Pressing `Space` on a photo in Review mode snaps into a pure-black, edge-to-edge fullscreen lightbox (using zero-animation simple fullscreen on macOS) with all culling, navigation, zoom/pan, and folder hotkeys active, and `Esc` to return to Review mode.
- **Configurable Spacebar behavior:** Choose between **Built-in fullscreen viewer** (default) and **External viewer** under **Settings → Grid & review → Review** (`Ctrl+Enter` opens the external viewer anytime).

### Offline AI Photo Shoot Grouping
- **Group photos by shoot locally:** Clusters photos from the same shoot even when filenames are interleaved or EXIF metadata is stripped, using on-demand Hugging Face ONNX vision models via `onnxruntime-node` on cached thumbnails.
- **Model choices:** Supports **SigLIP 2 Base 384** (default), **SigLIP 2 SO400M 384**, **SigLIP Base 384**, **DINOv2 Large / Base / Small**, a **Custom 2-Model Hybrid Ensemble** (55% / 45%), and a zero-download **Color & EXIF** fallback.
- **Optional GPU acceleration (WebGPU + FP16):** Cross-platform GPU toggle (Metal / DirectX 12 / Vulkan) with automatic CPU INT8 fallback.
- **Persistent embedding cache:** Per-model SQLite cache with automatic pruning on move/delete/Clear Cache and a 50,000-row LRU cap.
- **Shoot management UI:** Dedicated **Settings → Photo Shoot Grouping** tab, live tightness re-clustering slider, uncropped shoot thumbnails, shoot renaming, per-shoot **Review**, **Mark Delete** for an entire shoot, and **Move to Subfolder** with full Undo support.

### Processing & Encoding Queue (HandBrakeCLI & FFmpeg)
- **Decoupled external tools:** Auto-detects Homebrew and system installations of `HandBrakeCLI`, `ffmpeg`, and `ffprobe` (with custom binary path overrides and optional bundled FFmpeg fallback) under **Settings → Processing → External Encoding Tools**, behind a pluggable `ProcessingTool` adapter interface.
- **Encoding profiles & HandBrake preset import:** Ships with built-in starter profiles (HEVC 10-bit HW, AV1 10-bit, H.264 MP4 HW, HEVC + Original Audio, Lossless Remux / Cut), a custom profile editor, direct import of exported HandBrake `.json` preset files, and portable JSON profile import/export across machines (macOS VideoToolbox ↔ Windows NVENC).
- **Multi-Clip Editor, Auto-Detect & Combine in Review Mode:** Mark multiple In (`I`) / Out (`O`) segments with frame-accurate stepping (`,` / `.`), **Auto-Detect** scene breaks (Black Frames + optional audio silence, or Hard Cuts via `scdet`), colored clip overlays directly on the video player seek bar, **Merge with Next**, clip reordering, **Preview Combined**, **Invert Ranges**, and **From Bookmarks**. Export clips as **Separate** files (named directly from your custom clip labels) or **Combined** into a single video with optional chapter markers, compare clips cued to their exact In point, and **Keep Clip** / **Keep All Clips** into the Library without overwriting the original.
- **Queue workspace (`Queue` tab):** Send videos from the Sidebar **Keep** card (**Encode** button) or Library right-click menu (**Send to Processing Queue…**) with pre-flight *"Skip already-HEVC/AV1"* filtering. Supports Auto-Start, Start/Pause/Resume/Cancel, drag-and-drop and Up/Down/Top reordering, batch progress, live FPS/speed/ETA telemetry, per-job encoder logs, macOS Dock badge, and desktop notifications.
- **Flexible output, NAS staging & size flagging:** Side-by-side or fixed output folders (+ subfolder preservation), configurable `{name}/{codec}/{profile}/{ext}` naming, conflict/overwrite policy, atomic temp writes, optional **local temp staging** for fast and reliable SMB/NAS encoding, and configurable `%` size-savings flagging (pro-rated for clips, suppressed for lossless remuxes) to catch oversized or low-savings encodes.
- **Side-by-side Compare, 10s sample preview & bulk replacement:** Preview any profile with a **Test 10s Sample** or **Compare** completed encodes (Original vs. Encoded) directly inside `CompareView`, then apply **Keep Encoded · Trash Original** individually or via **Bulk Keep Encoded** (with size-criteria filtering, optional rename to original stem, rating/favorite handoff, `Keep` → `Pending` reset, and automatic thumbnail regeneration).

### File Organization & Desktop Workflow
- **In-app single & batch file rename:** Click a filename or press `F2` in Review Mode to rename inline without losing your playback timestamp or paused state, or select multiple files in Grid/List Mode (or click **Rename Files…** on any Photo Shoot) to **Batch Rename** using templates (`{name}`, `{001}`, `{date}`, `{folder}`, `{res}`, `{shoot}`), Find & Replace (with regex), or Prefix/Suffix/Case transforms—with live preview, two-phase cycle-safe execution, automatic thumbnail cache migration, and one-click Undo.
- **Folder hotkeys (`1`–`9`, `0`):** Map number keys to destination folders with optional tag labels under **Settings → Keyboard shortcuts → Folder Hotkeys**. Press a key (or click its pill) in Review mode to move the current file across volumes and advance, or in Grid mode to batch-move selected items—with full Undo (`Z` / `Ctrl+Z`).
- **Collapsible folder headers & subfolder rename:** Collapse/expand individual folders (or **Collapse all / Expand all** in one click) in Grid and List views with per-folder **Keep / Delete / Done** badges and red highlighting when a whole folder is marked for deletion. Rename subfolders in place from the folder header or right-click menu with instant local thumbnail cache migration and one-click Undo.
- **Move / Copy Kept files:** When items are marked **Keep**, a Keep action card in the Sidebar footer lets you **Move** (with Undo) or **Copy** all kept files to a destination folder in one click, with an option to **preserve subfolder structure** when kept items span subfolders.
- **OS "Open With" / Dock drop / CLI folder opening:** Right-click a folder (**Open With → VideoCull**), drop a folder onto the Dock icon, or pass a folder path via CLI to scan it directly. If another folder is already open, VideoCull focuses the window and asks whether to **Open as new**, **Add to session**, or **Cancel**.
- **Remember window size and position:** Persists and restores window bounds and maximized state across launches under **Settings → General → Startup**.

For the full chronological list of fork and upstream changes, see [CHANGELOG.md](CHANGELOG.md).

---

## Building from Source

Requires Node.js 24 LTS and npm 11.19.0 or newer. `npm ci` downloads the pinned FFmpeg and FFprobe binaries for your platform into `vendor/ffmpeg/<platform>-<arch>`.

```bash
git clone https://github.com/Daveja-Vu/VideoCull.git
cd VideoCull
npm ci
npm run dev
```

| Command | Description |
|---------|-------------|
| `npm run dev` | Vite + Electron with hot reload |
| `npm run check:ipc` | Verify preload/main/TypeScript IPC contract parity |
| `npm test` | Run the full unit and DOM test suite |
| `npm run build` | Build the production renderer bundle |
| `npm run package` | Full build + Windows installer (NSIS) |
| `npm run package:mac` | Full build + macOS disk images (run on a Mac) |
| `npm run package:linux` | Full build + Linux AppImage, `.deb`, and `.rpm` (run on Linux) |

Development sessions use a separate `VideoCull-dev` profile so local settings and cache stay isolated from packaged builds.

---

## Upstream VideoCull

For full documentation on core VideoCull features (Grid View, Review Mode, Duplicate Detection, Partial Clips, Safe Deletion, Cache Management, and Keyboard Shortcuts), see the upstream [VideoCull Documentation](https://docs.videocull.app/) or open **Help → Documentation** inside the app.

---

## License

[GNU Affero General Public License v3.0](LICENSE), with an [additional permission for extensions](EXTENSION-PERMISSION.md).

VideoCull bundles FFmpeg and FFprobe, licensed under the GNU GPL version 3 or later, built from source in [VideoCull-FFmpeg](https://github.com/StippieDot/VideoCull-FFmpeg). **Settings › About › Third-party notices** lists every bundled component and its license.
