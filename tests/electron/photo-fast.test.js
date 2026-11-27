const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mediaProcess = require('../../electron/media-process');
const photoFast = require('../../electron/photo-fast');
const { __test: processorTest } = require('../../electron/processor');

function makePngBuffer(width, height) {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeJpegWithExif(width, height, { orientation = 1, dateTimeOriginal = null } = {}) {
  // Build a minimal little-endian TIFF payload inside APP1
  const tiff = Buffer.alloc(256);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4); // IFD0 offset

  const ifd0Entries = dateTimeOriginal ? 2 : 1;
  tiff.writeUInt16LE(ifd0Entries, 8);
  // Entry 0: Orientation (0x0112), SHORT (3), count 1
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientation, 18);

  let tiffLen = 10 + ifd0Entries * 12 + 4;
  if (dateTimeOriginal) {
    const exifIfdOffset = 64;
    // Entry 1: ExifIFDPointer (0x8769), LONG (4), count 1
    tiff.writeUInt16LE(0x8769, 22);
    tiff.writeUInt16LE(4, 24);
    tiff.writeUInt32LE(1, 26);
    tiff.writeUInt32LE(exifIfdOffset, 30);

    // Exif SubIFD at offset 64: 1 entry (DateTimeOriginal 0x9003)
    const strOffset = 96;
    const strBytes = Buffer.from(`${dateTimeOriginal}\0`, 'ascii');
    tiff.writeUInt16LE(1, exifIfdOffset);
    tiff.writeUInt16LE(0x9003, exifIfdOffset + 2);
    tiff.writeUInt16LE(2, exifIfdOffset + 4); // ASCII
    tiff.writeUInt32LE(strBytes.length, exifIfdOffset + 6);
    tiff.writeUInt32LE(strOffset, exifIfdOffset + 10);
    strBytes.copy(tiff, strOffset);
    tiffLen = strOffset + strBytes.length;
  }

  const app1Payload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff.subarray(0, tiffLen)]);
  const app1Header = Buffer.alloc(4);
  app1Header[0] = 0xFF;
  app1Header[1] = 0xE1;
  app1Header.writeUInt16BE(app1Payload.length + 2, 2);

  // SOF0 marker
  const sof0 = Buffer.alloc(11);
  sof0[0] = 0xFF;
  sof0[1] = 0xC0;
  sof0.writeUInt16BE(9, 2);
  sof0[4] = 8; // precision
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 3; // components

  return Buffer.concat([
    Buffer.from([0xFF, 0xD8]),
    app1Header,
    app1Payload,
    sof0,
    Buffer.from([0xFF, 0xD9]),
  ]);
}

function makeWebpVp8xBuffer(width, height) {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xFF;
  buf[25] = (w >> 8) & 0xFF;
  buf[26] = (w >> 16) & 0xFF;
  buf[27] = h & 0xFF;
  buf[28] = (h >> 8) & 0xFF;
  buf[29] = (h >> 16) & 0xFF;
  return buf;
}

function makeGifBuffer(width, height) {
  const buf = Buffer.alloc(10);
  buf.write('GIF89a', 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makeBmpBuffer(width, height) {
  const buf = Buffer.alloc(26);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(40, 14); // BITMAPINFOHEADER
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(-height, 22); // top-down negative height
  return buf;
}

test('probePhotoFast parses PNG, WebP, GIF, BMP, and JPEG (including EXIF date and rotated orientation) without ffprobe', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'videocull-photofast-'));
  const originalProbe = mediaProcess.probe;
  let ffprobeCalls = 0;
  mediaProcess.probe = async () => {
    ffprobeCalls += 1;
    throw new Error('ffprobe should not be called for fast-parsed photos');
  };

  try {
    const pngPath = path.join(tempDir, 'banner.png');
    await fs.writeFile(pngPath, makePngBuffer(1920, 1080));
    const pngMeta = await processorTest.getVideoMetadata(pngPath);
    assert.equal(pngMeta.width, 1920);
    assert.equal(pngMeta.height, 1080);
    assert.equal(pngMeta.videoCodec, 'png');
    assert.equal(pngMeta.duration, 0);

    // Portrait JPEG with EXIF orientation 6 (90° CW): raw 4032x3024 -> displayed 3024x4032
    const jpgPath = path.join(tempDir, 'portrait.jpg');
    await fs.writeFile(jpgPath, makeJpegWithExif(4032, 3024, {
      orientation: 6,
      dateTimeOriginal: '2026:05:10 09:15:30',
    }));
    const jpgMeta = await processorTest.getVideoMetadata(jpgPath);
    assert.equal(jpgMeta.width, 3024);
    assert.equal(jpgMeta.height, 4032);
    assert.equal(jpgMeta.videoCodec, 'mjpeg');
    assert.equal(jpgMeta.creationTime, new Date('2026-05-10T09:15:30').getTime());

    const webpPath = path.join(tempDir, 'photo.webp');
    await fs.writeFile(webpPath, makeWebpVp8xBuffer(2560, 1440));
    const webpMeta = await processorTest.getVideoMetadata(webpPath);
    assert.equal(webpMeta.width, 2560);
    assert.equal(webpMeta.height, 1440);
    assert.equal(webpMeta.videoCodec, 'webp');

    const gifPath = path.join(tempDir, 'anim.gif');
    await fs.writeFile(gifPath, makeGifBuffer(640, 480));
    const gifMeta = await processorTest.getVideoMetadata(gifPath);
    assert.equal(gifMeta.width, 640);
    assert.equal(gifMeta.height, 480);
    assert.equal(gifMeta.videoCodec, 'gif');

    const bmpPath = path.join(tempDir, 'raw.bmp');
    await fs.writeFile(bmpPath, makeBmpBuffer(800, 600));
    const bmpMeta = await processorTest.getVideoMetadata(bmpPath);
    assert.equal(bmpMeta.width, 800);
    assert.equal(bmpMeta.height, 600);
    assert.equal(bmpMeta.videoCodec, 'bmp');

    assert.equal(ffprobeCalls, 0);
  } finally {
    mediaProcess.probe = originalProbe;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('probePhotoFast returns null for HEIC/TIFF and invalid headers so ffprobe fallback runs', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'videocull-photofast-fallback-'));
  try {
    const heicPath = path.join(tempDir, 'iphone.heic');
    await fs.writeFile(heicPath, 'not-parsed-in-process');
    assert.equal(await photoFast.probePhotoFast(heicPath), null);

    const corruptJpg = path.join(tempDir, 'corrupt.jpg');
    await fs.writeFile(corruptJpg, 'not-a-jpeg');
    assert.equal(await photoFast.probePhotoFast(corruptJpg), null);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('generatePhotoThumbnailFast resizes via nativeImage and falls back to FFmpeg for rotated EXIF JPEGs', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'videocull-photofast-thumb-'));
  try {
    const landscapePath = path.join(tempDir, 'landscape.jpg');
    await fs.writeFile(landscapePath, makeJpegWithExif(4000, 3000, { orientation: 1 }));

    const rotatedPath = path.join(tempDir, 'rotated.jpg');
    await fs.writeFile(rotatedPath, makeJpegWithExif(4000, 3000, { orientation: 6 }));

    const resizeCalls = [];
    const mockNativeImage = {
      createFromPath: () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 4000, height: 3000 }),
        resize: (opts) => {
          resizeCalls.push(opts);
          return { toJPEG: () => Buffer.from('mock-jpeg-thumb') };
        },
        toJPEG: () => Buffer.from('mock-jpeg-original'),
      }),
    };

    const outPath = path.join(tempDir, 'thumb_01.jpg');
    const ok = await photoFast.generatePhotoThumbnailFast(landscapePath, outPath, { nativeImage: mockNativeImage });
    assert.equal(ok, true);
    assert.deepEqual(resizeCalls, [{ width: 1280, quality: 'good' }]);
    assert.equal(await fs.readFile(outPath, 'utf8'), 'mock-jpeg-thumb');

    // Rotated EXIF JPEG (orientation 6) defers to FFmpeg for accurate rotation
    const rotatedOk = await photoFast.generatePhotoThumbnailFast(rotatedPath, outPath, { nativeImage: mockNativeImage });
    assert.equal(rotatedOk, false);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
