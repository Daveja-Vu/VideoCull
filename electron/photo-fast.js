const fs = require('fs/promises');
const path = require('path');

const INITIAL_HEADER_BYTES = 65536;
const EXTENDED_HEADER_BYTES = 262144;
const PHOTO_THUMB_MAX_WIDTH = 1280;
const PHOTO_THUMB_JPEG_QUALITY = 85;

// Formats that Electron's nativeImage decodes reliably without FFmpeg.
const NATIVE_IMAGE_THUMB_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif']);

function parseExifDateString(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\0+$/, '').trim();
  if (!cleaned) return null;
  const normalized = cleaned.replace(/^(\d{4}):(\d{2}):(\d{2})\s+/, '$1-$2-$3T');
  const parsed = new Date(normalized).getTime();
  return !Number.isNaN(parsed) && parsed !== 0 ? parsed : null;
}

function readUInt16(buf, offset, littleEndian) {
  return littleEndian ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
}

function readUInt32(buf, offset, littleEndian) {
  return littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
}

function readAsciiExifString(buf, tiffStart, entryOffset, count, littleEndian) {
  if (count <= 0 || count > 128) return null;
  const valueOffset = count <= 4
    ? entryOffset + 8
    : tiffStart + readUInt32(buf, entryOffset + 8, littleEndian);
  if (valueOffset < tiffStart || valueOffset + count > buf.length) return null;
  return buf.toString('ascii', valueOffset, valueOffset + count);
}

/**
 * Parse EXIF orientation (1..8) and capture date (DateTimeOriginal > DateTimeDigitized > DateTime)
 * from a TIFF header inside a JPEG APP1 segment.
 */
function parseTiffExif(buf, tiffStart, segmentEnd) {
  if (tiffStart + 8 > segmentEnd) return { orientation: 1, creationTime: null };
  const byteOrder = buf.toString('ascii', tiffStart, tiffStart + 2);
  let littleEndian;
  if (byteOrder === 'II') littleEndian = true;
  else if (byteOrder === 'MM') littleEndian = false;
  else return { orientation: 1, creationTime: null };

  if (readUInt16(buf, tiffStart + 2, littleEndian) !== 42) {
    return { orientation: 1, creationTime: null };
  }

  const ifd0Offset = readUInt32(buf, tiffStart + 4, littleEndian);
  const ifd0Start = tiffStart + ifd0Offset;
  if (ifd0Start + 2 > segmentEnd) return { orientation: 1, creationTime: null };

  let orientation = 1;
  let dateTime = null;
  let dateTimeOriginal = null;
  let dateTimeDigitized = null;
  let exifIfdOffset = null;

  const entryCount = readUInt16(buf, ifd0Start, littleEndian);
  for (let i = 0; i < entryCount; i++) {
    const entryOffset = ifd0Start + 2 + i * 12;
    if (entryOffset + 12 > segmentEnd) break;
    const tag = readUInt16(buf, entryOffset, littleEndian);
    const type = readUInt16(buf, entryOffset + 2, littleEndian);
    const count = readUInt32(buf, entryOffset + 4, littleEndian);

    if (tag === 0x0112 && type === 3 && count >= 1) {
      const val = readUInt16(buf, entryOffset + 8, littleEndian);
      if (val >= 1 && val <= 8) orientation = val;
    } else if (tag === 0x0132 && type === 2) {
      dateTime = parseExifDateString(readAsciiExifString(buf, tiffStart, entryOffset, count, littleEndian));
    } else if (tag === 0x8769 && type === 4 && count >= 1) {
      exifIfdOffset = readUInt32(buf, entryOffset + 8, littleEndian);
    }
  }

  if (exifIfdOffset !== null) {
    const exifStart = tiffStart + exifIfdOffset;
    if (exifStart + 2 <= segmentEnd) {
      const subCount = readUInt16(buf, exifStart, littleEndian);
      for (let i = 0; i < subCount; i++) {
        const entryOffset = exifStart + 2 + i * 12;
        if (entryOffset + 12 > segmentEnd) break;
        const tag = readUInt16(buf, entryOffset, littleEndian);
        const type = readUInt16(buf, entryOffset + 2, littleEndian);
        const count = readUInt32(buf, entryOffset + 4, littleEndian);

        if (tag === 0x9003 && type === 2) {
          dateTimeOriginal = parseExifDateString(readAsciiExifString(buf, tiffStart, entryOffset, count, littleEndian));
        } else if (tag === 0x9004 && type === 2) {
          dateTimeDigitized = parseExifDateString(readAsciiExifString(buf, tiffStart, entryOffset, count, littleEndian));
        }
      }
    }
  }

  return {
    orientation,
    creationTime: dateTimeOriginal ?? dateTimeDigitized ?? dateTime,
  };
}

function isSofMarker(marker) {
  return (
    (marker >= 0xC0 && marker <= 0xC3) ||
    (marker >= 0xC5 && marker <= 0xC7) ||
    (marker >= 0xC9 && marker <= 0xCB) ||
    (marker >= 0xCD && marker <= 0xCF)
  );
}

function parseJpegHeader(buf) {
  if (buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null;

  let offset = 2;
  let width = null;
  let height = null;
  let orientation = 1;
  let creationTime = null;
  let sawExif = false;

  while (offset + 4 <= buf.length) {
    // Skip fill bytes (0xFF)
    while (offset < buf.length && buf[offset] === 0xFF) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset++;

    // Standalone markers without length
    if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue;
    // EOI or SOS (start of compressed image data)
    if (marker === 0xD9 || marker === 0xDA) break;

    if (offset + 2 > buf.length) break;
    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2) break;
    const segmentEnd = offset + segmentLength;

    if (marker === 0xE1 && !sawExif && segmentEnd <= buf.length && segmentLength >= 10) {
      if (buf.toString('ascii', offset + 2, offset + 8) === 'Exif\0\0') {
        sawExif = true;
        const exif = parseTiffExif(buf, offset + 8, segmentEnd);
        orientation = exif.orientation;
        creationTime = exif.creationTime;
      }
    } else if (isSofMarker(marker) && offset + 7 <= buf.length) {
      height = buf.readUInt16BE(offset + 3);
      width = buf.readUInt16BE(offset + 5);
      break;
    }

    offset = segmentEnd;
  }

  if (!width || !height) return null;

  // EXIF orientations 5, 6, 7, 8 rotate 90°/270°, swapping width and height
  const rotated = orientation >= 5 && orientation <= 8;
  return {
    width: rotated ? height : width,
    height: rotated ? width : height,
    orientation,
    creationTime,
    videoCodec: 'mjpeg',
    containerFormat: 'image2',
  };
}

function parsePngHeader(buf) {
  if (
    buf.length < 24 ||
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4E || buf[3] !== 0x47 ||
    buf[4] !== 0x0D || buf[5] !== 0x0A || buf[6] !== 0x1A || buf[7] !== 0x0A
  ) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;

  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!width || !height) return null;

  return {
    width,
    height,
    orientation: 1,
    creationTime: null,
    videoCodec: 'png',
    containerFormat: 'png_pipe',
  };
}

function parseWebpHeader(buf) {
  if (
    buf.length < 30 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WEBP'
  ) return null;

  const chunkType = buf.toString('ascii', 12, 16);
  let width = null;
  let height = null;

  if (chunkType === 'VP8X' && buf.length >= 30) {
    width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
  } else if (chunkType === 'VP8 ' && buf.length >= 30) {
    // Lossy VP8 bitstream: 3-byte frame tag + 0x9D 0x01 0x2A start code
    if (buf[23] === 0x9D && buf[24] === 0x01 && buf[25] === 0x2A) {
      width = buf.readUInt16LE(26) & 0x3FFF;
      height = buf.readUInt16LE(28) & 0x3FFF;
    }
  } else if (chunkType === 'VP8L' && buf.length >= 25) {
    // Lossless VP8L bitstream: 0x2F signature byte followed by 28-bit packed width/height
    if (buf[20] === 0x2F) {
      const bits = buf.readUInt32LE(21);
      width = (bits & 0x3FFF) + 1;
      height = ((bits >> 14) & 0x3FFF) + 1;
    }
  }

  if (!width || !height) return null;
  return {
    width,
    height,
    orientation: 1,
    creationTime: null,
    videoCodec: 'webp',
    containerFormat: 'webp_pipe',
  };
}

function parseGifHeader(buf) {
  if (buf.length < 10) return null;
  const sig = buf.toString('ascii', 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;

  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (!width || !height) return null;

  return {
    width,
    height,
    orientation: 1,
    creationTime: null,
    videoCodec: 'gif',
    containerFormat: 'gif',
  };
}

function parseBmpHeader(buf) {
  if (buf.length < 26 || buf[0] !== 0x42 || buf[1] !== 0x4D) return null;
  const dibSize = buf.readUInt32LE(14);
  let width = null;
  let height = null;
  if (dibSize === 12) {
    width = buf.readUInt16LE(18);
    height = buf.readUInt16LE(20);
  } else if (dibSize >= 40) {
    width = buf.readInt32LE(18);
    height = Math.abs(buf.readInt32LE(22));
  }
  if (!width || width <= 0 || !height || height <= 0) return null;

  return {
    width,
    height,
    orientation: 1,
    creationTime: null,
    videoCodec: 'bmp',
    containerFormat: 'bmp_pipe',
  };
}

function parsePhotoHeader(buf, ext) {
  switch (ext) {
    case '.jpg':
    case '.jpeg':
      return parseJpegHeader(buf);
    case '.png':
      return parsePngHeader(buf);
    case '.webp':
      return parseWebpHeader(buf);
    case '.gif':
      return parseGifHeader(buf);
    case '.bmp':
      return parseBmpHeader(buf);
    default:
      return null;
  }
}

async function readPrefix(filePath, maxBytes) {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Fast in-process photo header probe (JPEG/PNG/WebP/GIF/BMP) without spawning ffprobe.
 * Returns null if the format is unsupported or the header cannot be parsed cleanly,
 * allowing callers to fall back to ffprobe.
 */
async function probePhotoFast(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!NATIVE_IMAGE_THUMB_EXTS.has(ext)) return null;

  try {
    const prefix = await readPrefix(filePath, INITIAL_HEADER_BYTES);
    let parsed = parsePhotoHeader(prefix, ext);
    // Large EXIF/ICC/XMP metadata blocks in JPEGs can push the SOF marker past 64 KB.
    if (!parsed && (ext === '.jpg' || ext === '.jpeg') && prefix.length === INITIAL_HEADER_BYTES) {
      const extended = await readPrefix(filePath, EXTENDED_HEADER_BYTES);
      parsed = parsePhotoHeader(extended, ext);
    }
    return parsed;
  } catch {
    return null;
  }
}

function getElectronNativeImage() {
  try {
    const electron = require('electron');
    return electron?.nativeImage ?? null;
  } catch {
    return null;
  }
}

/**
 * Fast in-process photo thumbnail generation using Electron's nativeImage.
 * Skips JPEGs with non-default EXIF orientation (> 1) so FFmpeg handles lossless
 * auto-rotation accurately, and returns false on any unsupported format or decode error
 * so the caller transparently falls back to FFmpeg.
 */
async function generatePhotoThumbnailFast(filePath, outputPath, options = {}) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!NATIVE_IMAGE_THUMB_EXTS.has(ext)) return false;

  const nativeImage = options.nativeImage ?? getElectronNativeImage();
  if (!nativeImage || typeof nativeImage.createFromPath !== 'function') return false;

  if (ext === '.jpg' || ext === '.jpeg') {
    const header = options.parsedHeader !== undefined ? options.parsedHeader : await probePhotoFast(filePath);
    if (!header || header.orientation !== 1) return false;
  }

  try {
    const img = nativeImage.createFromPath(filePath);
    if (!img || img.isEmpty()) return false;
    const size = img.getSize();
    if (!size || size.width <= 0 || size.height <= 0) return false;

    const maxWidth = options.maxWidth ?? PHOTO_THUMB_MAX_WIDTH;
    const outputImage = size.width > maxWidth
      ? img.resize({ width: maxWidth, quality: 'good' })
      : img;
    const jpegBuffer = outputImage.toJPEG(options.quality ?? PHOTO_THUMB_JPEG_QUALITY);
    if (!jpegBuffer || jpegBuffer.length === 0) return false;

    await fs.writeFile(outputPath, jpegBuffer);
    return true;
  } catch {
    return false;
  }
}

const MAX_SINGLE_READ_PHOTO_BYTES = 64 * 1024 * 1024;

/**
 * Single-read fast path for web-native photos: reads the file once into memory,
 * extracts dimensions + EXIF metadata from that buffer, and (when EXIF orientation === 1)
 * decodes/resizes the thumbnail with nativeImage.createFromBuffer — cutting 3 SMB opens down to 1.
 * Returns `{ header, thumbGenerated }` so callers can still reuse `header` even if FFmpeg is needed
 * for rotated JPEGs or unsupported formats.
 */
async function probeAndGeneratePhotoThumbnailFast(filePath, outputPath, options = {}) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!NATIVE_IMAGE_THUMB_EXTS.has(ext)) {
    return { header: null, thumbGenerated: false };
  }

  let buf;
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SINGLE_READ_PHOTO_BYTES) {
      return { header: null, thumbGenerated: false };
    }
    buf = await fs.readFile(filePath);
  } catch {
    return { header: null, thumbGenerated: false };
  }

  const header = parsePhotoHeader(buf, ext);
  if ((ext === '.jpg' || ext === '.jpeg') && (!header || header.orientation !== 1)) {
    return { header, thumbGenerated: false };
  }

  const nativeImage = options.nativeImage ?? getElectronNativeImage();
  if (!nativeImage || typeof nativeImage.createFromBuffer !== 'function') {
    return { header, thumbGenerated: false };
  }

  try {
    const img = nativeImage.createFromBuffer(buf);
    if (!img || img.isEmpty()) return { header, thumbGenerated: false };
    const size = img.getSize();
    if (!size || size.width <= 0 || size.height <= 0) return { header, thumbGenerated: false };

    const maxWidth = options.maxWidth ?? PHOTO_THUMB_MAX_WIDTH;
    const outputImage = size.width > maxWidth
      ? img.resize({ width: maxWidth, quality: 'good' })
      : img;
    const jpegBuffer = outputImage.toJPEG(options.quality ?? PHOTO_THUMB_JPEG_QUALITY);
    if (!jpegBuffer || jpegBuffer.length === 0) return { header, thumbGenerated: false };

    await fs.writeFile(outputPath, jpegBuffer);
    const resolvedHeader = header || {
      width: size.width,
      height: size.height,
      orientation: 1,
      creationTime: null,
      format: ext.replace(/^\./, '').toUpperCase().replace('JPG', 'JPEG'),
    };
    return { header: resolvedHeader, thumbGenerated: true };
  } catch {
    return { header, thumbGenerated: false };
  }
}

module.exports = {
  probePhotoFast,
  generatePhotoThumbnailFast,
  probeAndGeneratePhotoThumbnailFast,
  __test: {
    parsePhotoHeader,
    parseJpegHeader,
    parsePngHeader,
    parseWebpHeader,
    parseGifHeader,
    parseBmpHeader,
    parseTiffExif,
    parseExifDateString,
  },
};
