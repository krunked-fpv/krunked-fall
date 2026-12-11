#!/usr/bin/env node
// ============================================================================
// KRUNKEDFALL — Deterministic 1x Pixel-Grid Art Quantizer & Atlas Packer
// ============================================================================
// Reads the 6 operator-approved clean-room raster sprite sheets from
// `--input-dir` (default: `C:\Users\alexg\Downloads`), snaps every sheet onto
// its exact native logical pixel block grid (zero bilinear smear, hard binary
// alpha `< 128 -> 0, >= 128 -> 255`), segments sprites by empty transparent
// gutters, preserves crisp dark ink outlines across cohesive palette variants,
// generates integer-pixel animation strips, packs all frames with 2 px
// transparent padding, and outputs:
//   - public/art/builtin-raster-0.png
//   - public/art/builtin-raster-vista.png
//   - public/art/builtin-overworld-act1.png
//   - public/art/builtin-overworld-act2.png
//   - public/art/builtin-overworld-act3.png
//   - public/art/builtin-raster-manifest.json
//
// Zero npm dependencies: pure Node.js PNG decode/encode using `node:zlib`.
// For JPEG vista input (`kf1x-title-vista.jpeg`), streams raw RGB bytes via
// Python Pillow (or decodes `kf1x-title-vista.png` natively when present).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = process.cwd();
const DEFAULT_INPUT_DIR = path.join(os.homedir(), 'Downloads');
const DEFAULT_OUT_DIR = path.join(ROOT, 'public', 'art');
const PAD_PX = 2;
const ATLAS_WIDTH = 1024;
const ALPHA_CUTOFF = 128;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BANNED_BRAND_RE = new RegExp(['o', 'd', 'i', 'n'].join(''), 'i');

// ----------------------------------------------------------------------------
// CRC32 + Pure Node PNG Decoder / Encoder
// ----------------------------------------------------------------------------

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error(`Invalid PNG signature: ${filePath}`);
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts = [];
  let offset = 8;

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk ${type} in ${filePath}`);
    }
    const chunk = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      const interlace = chunk[12];
      if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2) || interlace !== 0) {
        throw new Error(
          `Unsupported PNG format in ${filePath}: depth=${bitDepth}, colorType=${colorType}, interlace=${interlace}`,
        );
      }
    } else if (type === 'IDAT') {
      idatParts.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatParts));
  const raw = new Uint8Array(height * stride);
  let srcOff = 0;

  for (let y = 0; y < height; y++) {
    const filter = inflated[srcOff++];
    const rowStart = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = inflated[srcOff++];
      const a = i >= bpp ? raw[rowStart + i - bpp] : 0;
      const b = y > 0 ? raw[rowStart - stride + i] : 0;
      const c = y > 0 && i >= bpp ? raw[rowStart - stride + i - bpp] : 0;
      let val = x;
      if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (x + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error(`Unknown PNG filter ${filter} in ${filePath}`);
      raw[rowStart + i] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (bpp === 4) {
    rgba.set(raw);
  } else {
    for (let p = 0, s = 0, d = 0; p < width * height; p++, s += 3, d += 4) {
      rgba[d] = raw[s];
      rgba[d + 1] = raw[s + 1];
      rgba[d + 2] = raw[s + 2];
      rgba[d + 3] = 255;
    }
  }
  return { width, height, data: rgba };
}

function decodeImageAuto(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return decodePng(filePath);
  if (ext === '.jpg' || ext === '.jpeg') {
    const pyCode = [
      'import sys, struct',
      'from PIL import Image',
      'im = Image.open(sys.argv[1]).convert("RGBA")',
      'sys.stdout.buffer.write(struct.pack(">II", im.width, im.height))',
      'sys.stdout.buffer.write(im.tobytes())',
    ].join('; ');
    const out = execFileSync('python', ['-c', pyCode, filePath], {
      maxBuffer: 64 * 1024 * 1024,
    });
    const width = out.readUInt32BE(0);
    const height = out.readUInt32BE(4);
    const data = new Uint8Array(out.buffer, out.byteOffset + 8, width * height * 4);
    return { width, height, data: new Uint8Array(data) };
  }
  throw new Error(`Unsupported image extension: ${filePath}`);
}

function makePngChunk(type, payload) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(payload.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, payload])), 0);
  return Buffer.concat([lenBuf, typeBuf, payload, crcBuf]);
}

function encodePng(surface) {
  const { width, height, data } = surface;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // non-interlaced

  const stride = width * 4;
  const scanlines = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + stride);
    scanlines[rowOff] = 1; // Sub filter compresses crisp pixel art very well
    const srcOff = y * stride;
    for (let i = 0; i < stride; i++) {
      const left = i >= 4 ? data[srcOff + i - 4] : 0;
      scanlines[rowOff + 1 + i] = (data[srcOff + i] - left) & 0xff;
    }
  }
  const compressed = zlib.deflateSync(scanlines, { level: 9 });
  return Buffer.concat([
    PNG_SIG,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ----------------------------------------------------------------------------
// Surface Helpers & Exact Pixel-Grid Quantization
// ----------------------------------------------------------------------------

function createSurface(width, height) {
  return { width, height, data: new Uint8Array(width * height * 4) };
}

function medianSorted(values) {
  values.sort((a, b) => a - b);
  return values[values.length >> 1];
}

/**
 * Snaps an upscaled pixel-art sheet (`src.width x src.height`) onto its exact
 * logical pixel grid (`gridW x gridH`) by sampling a 3x3 inner patch centered
 * inside each logical cell (avoiding inter-block edge transitions and JPEG
 * ringing), taking median alpha with hard binary cutoff `< 128 -> 0`,
 * `>= 128 -> 255`, and median RGB over the opaque patch samples.
 */
function snapToLogicalGrid(src, gridW, gridH, opaqueOnly = false) {
  const dst = createSurface(gridW, gridH);
  const stepX = src.width / gridW;
  const stepY = src.height / gridH;
  const offsets = [-0.22, 0, 0.22];

  for (let gy = 0; gy < gridH; gy++) {
    const cy = (gy + 0.5) * stepY;
    for (let gx = 0; gx < gridW; gx++) {
      const cx = (gx + 0.5) * stepX;
      const alphas = [];
      const rs = [];
      const gs = [];
      const bs = [];

      for (const oy of offsets) {
        const sy = Math.max(0, Math.min(src.height - 1, Math.floor(cy + oy * stepY)));
        const rowOff = sy * src.width * 4;
        for (const ox of offsets) {
          const sx = Math.max(0, Math.min(src.width - 1, Math.floor(cx + ox * stepX)));
          const idx = rowOff + sx * 4;
          const a = src.data[idx + 3];
          alphas.push(a);
          if (opaqueOnly || a >= ALPHA_CUTOFF) {
            rs.push(src.data[idx]);
            gs.push(src.data[idx + 1]);
            bs.push(src.data[idx + 2]);
          }
        }
      }

      const dIdx = (gy * gridW + gx) * 4;
      const medA = opaqueOnly ? 255 : medianSorted(alphas);
      if (medA < ALPHA_CUTOFF || rs.length === 0) {
        dst.data[dIdx] = 0;
        dst.data[dIdx + 1] = 0;
        dst.data[dIdx + 2] = 0;
        dst.data[dIdx + 3] = 0;
      } else {
        dst.data[dIdx] = medianSorted(rs);
        dst.data[dIdx + 1] = medianSorted(gs);
        dst.data[dIdx + 2] = medianSorted(bs);
        dst.data[dIdx + 3] = 255;
      }
    }
  }
  return dst;
}

/**
 * Strips any opaque backdrop flood-filled from border corners when a source
 * sheet happens to be exported flat without transparency.
 */
function stripCornerBackdropIfOpaque(surf) {
  const { width, height, data } = surf;
  const corners = [
    0,
    (width - 1) * 4,
    (height - 1) * width * 4,
    (height * width - 1) * 4,
  ];
  const allOpaque = corners.every((idx) => data[idx + 3] >= ALPHA_CUTOFF);
  if (!allOpaque) return surf;

  const br = data[0];
  const bg = data[1];
  const bb = data[2];
  const matchesBg = (p) => {
    const i = p * 4;
    if (data[i + 3] < ALPHA_CUTOFF) return false;
    return (
      Math.abs(data[i] - br) <= 10 &&
      Math.abs(data[i + 1] - bg) <= 10 &&
      Math.abs(data[i + 2] - bb) <= 10
    );
  };

  const visited = new Uint8Array(width * height);
  const stack = [];
  for (let x = 0; x < width; x++) {
    stack.push(x, (height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    stack.push(y * width, y * width + width - 1);
  }
  while (stack.length > 0) {
    const p = stack.pop();
    if (visited[p]) continue;
    visited[p] = 1;
    if (!matchesBg(p)) continue;
    const i = p * 4;
    data[i] = 0;
    data[i + 1] = 0;
    data[i + 2] = 0;
    data[i + 3] = 0;
    const x = p % width;
    const y = (p - x) / width;
    if (x > 0) stack.push(p - 1);
    if (x + 1 < width) stack.push(p + 1);
    if (y > 0) stack.push(p - width);
    if (y + 1 < height) stack.push(p + width);
  }
  return surf;
}

function findSpans(occupied, minGap = 2) {
  const raw = [];
  let start = -1;
  for (let i = 0; i < occupied.length; i++) {
    if (occupied[i] && start === -1) start = i;
    else if (!occupied[i] && start !== -1) {
      raw.push([start, i - 1]);
      start = -1;
    }
  }
  if (start !== -1) raw.push([start, occupied.length - 1]);

  const merged = [];
  for (const span of raw) {
    if (merged.length > 0 && span[0] - merged[merged.length - 1][1] - 1 < minGap) {
      merged[merged.length - 1][1] = span[1];
    } else {
      merged.push([...span]);
    }
  }
  return merged;
}

function cropTrimmed(surf, x0, y0, x1, y1) {
  let minX = x1 + 1;
  let maxX = x0 - 1;
  let minY = y1 + 1;
  let maxY = y0 - 1;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (surf.data[(y * surf.width + x) * 4 + 3] >= ALPHA_CUTOFF) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (minX > maxX || minY > maxY) {
    throw new Error(`Empty sprite crop in (${x0},${y0})..(${x1},${y1})`);
  }
  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  const out = createSurface(w, h);
  for (let y = 0; y < h; y++) {
    const sOff = ((minY + y) * surf.width + minX) * 4;
    const dOff = y * w * 4;
    out.data.set(surf.data.subarray(sOff, sOff + w * 4), dOff);
  }
  return out;
}

function segmentGridByGutters(surf, expectedRows, expectedCols, label) {
  const rowOcc = new Array(surf.height).fill(false);
  for (let y = 0; y < surf.height; y++) {
    for (let x = 0; x < surf.width; x++) {
      if (surf.data[(y * surf.width + x) * 4 + 3] >= ALPHA_CUTOFF) {
        rowOcc[y] = true;
        break;
      }
    }
  }
  const rowSpans = findSpans(rowOcc, 2);
  if (rowSpans.length !== expectedRows) {
    throw new Error(
      `${label}: expected ${expectedRows} row bands, found ${rowSpans.length}: ${JSON.stringify(rowSpans)}`,
    );
  }

  const grid = [];
  for (let r = 0; r < rowSpans.length; r++) {
    const [ry0, ry1] = rowSpans[r];
    const colOcc = new Array(surf.width).fill(false);
    for (let x = 0; x < surf.width; x++) {
      for (let y = ry0; y <= ry1; y++) {
        if (surf.data[(y * surf.width + x) * 4 + 3] >= ALPHA_CUTOFF) {
          colOcc[x] = true;
          break;
        }
      }
    }
    const colSpans = findSpans(colOcc, 2);
    if (colSpans.length !== expectedCols) {
      throw new Error(
        `${label} row ${r}: expected ${expectedCols} sprite spans, found ${colSpans.length}: ${JSON.stringify(colSpans)}`,
      );
    }
    grid.push(colSpans.map(([cx0, cx1]) => cropTrimmed(surf, cx0, ry0, cx1, ry1)));
  }
  return grid;
}

function flipHorizontal(surf) {
  const out = createSurface(surf.width, surf.height);
  for (let y = 0; y < surf.height; y++) {
    for (let x = 0; x < surf.width; x++) {
      const sOff = (y * surf.width + (surf.width - 1 - x)) * 4;
      const dOff = (y * surf.width + x) * 4;
      out.data[dOff] = surf.data[sOff];
      out.data[dOff + 1] = surf.data[sOff + 1];
      out.data[dOff + 2] = surf.data[sOff + 2];
      out.data[dOff + 3] = surf.data[sOff + 3];
    }
  }
  return out;
}

function scaleInteger(surf, factor) {
  if (factor === 1) {
    return { width: surf.width, height: surf.height, data: new Uint8Array(surf.data) };
  }
  const out = createSurface(surf.width * factor, surf.height * factor);
  for (let y = 0; y < surf.height; y++) {
    for (let x = 0; x < surf.width; x++) {
      const sOff = (y * surf.width + x) * 4;
      const r = surf.data[sOff];
      const g = surf.data[sOff + 1];
      const b = surf.data[sOff + 2];
      const a = surf.data[sOff + 3];
      for (let dy = 0; dy < factor; dy++) {
        const dRow = (y * factor + dy) * out.width * 4;
        for (let dx = 0; dx < factor; dx++) {
          const dOff = dRow + (x * factor + dx) * 4;
          out.data[dOff] = r;
          out.data[dOff + 1] = g;
          out.data[dOff + 2] = b;
          out.data[dOff + 3] = a;
        }
      }
    }
  }
  return out;
}

/**
 * Downsamples a crisp 1x logical pixel sprite to exact `(targetW, targetH)`
 * with nearest-neighbor sampling while biasing exterior opaque rim pixels
 * toward dark ink outline samples inside their mapped source footprint so 1 px
 * borders never break during slight Golden-Ruler prop calibration.
 */
function scalePropNearestOutlineSafe(surf, targetW, targetH) {
  const out = createSurface(targetW, targetH);
  const scaleX = surf.width / targetW;
  const scaleY = surf.height / targetH;
  const isOpaque = (x, y) =>
    x >= 0 && y >= 0 && x < surf.width && y < surf.height && surf.data[(y * surf.width + x) * 4 + 3] >= ALPHA_CUTOFF;

  const isSourceEdgeDark = (sx, sy) => {
    const i = (sy * surf.width + sx) * 4;
    if (surf.data[i + 3] < ALPHA_CUTOFF) return false;
    const lum = 0.299 * surf.data[i] + 0.587 * surf.data[i + 1] + 0.114 * surf.data[i + 2];
    if (lum > 72) return false;
    return !isOpaque(sx - 1, sy) || !isOpaque(sx + 1, sy) || !isOpaque(sx, sy - 1) || !isOpaque(sx, sy + 1);
  };

  for (let ty = 0; ty < targetH; ty++) {
    const sy0 = Math.floor(ty * scaleY);
    const sy1 = Math.min(surf.height - 1, Math.max(sy0, Math.floor((ty + 1) * scaleY - 1e-6)));
    const syCenter = Math.min(surf.height - 1, Math.floor((ty + 0.5) * scaleY));
    for (let tx = 0; tx < targetW; tx++) {
      const sx0 = Math.floor(tx * scaleX);
      const sx1 = Math.min(surf.width - 1, Math.max(sx0, Math.floor((tx + 1) * scaleX - 1e-6)));
      const sxCenter = Math.min(surf.width - 1, Math.floor((tx + 0.5) * scaleX));

      let pickIdx = (syCenter * surf.width + sxCenter) * 4;
      let darkEdgeIdx = -1;
      let darkestLum = 999;
      let opaqueCount = 0;
      let totalCount = 0;

      for (let sy = sy0; sy <= sy1; sy++) {
        for (let sx = sx0; sx <= sx1; sx++) {
          totalCount++;
          const i = (sy * surf.width + sx) * 4;
          if (surf.data[i + 3] >= ALPHA_CUTOFF) {
            opaqueCount++;
            if (isSourceEdgeDark(sx, sy)) {
              const lum = 0.299 * surf.data[i] + 0.587 * surf.data[i + 1] + 0.114 * surf.data[i + 2];
              if (lum < darkestLum) {
                darkestLum = lum;
                darkEdgeIdx = i;
              }
            }
          }
        }
      }

      const dOff = (ty * targetW + tx) * 4;
      if (darkEdgeIdx !== -1 && (opaqueCount >= Math.ceil(totalCount * 0.5) || tx === 0 || tx === targetW - 1 || ty === 0 || ty === targetH - 1)) {
        out.data[dOff] = surf.data[darkEdgeIdx];
        out.data[dOff + 1] = surf.data[darkEdgeIdx + 1];
        out.data[dOff + 2] = surf.data[darkEdgeIdx + 2];
        out.data[dOff + 3] = 255;
      } else if (surf.data[pickIdx + 3] >= ALPHA_CUTOFF) {
        out.data[dOff] = surf.data[pickIdx];
        out.data[dOff + 1] = surf.data[pickIdx + 1];
        out.data[dOff + 2] = surf.data[pickIdx + 2];
        out.data[dOff + 3] = 255;
      }
    }
  }
  return out;
}

function blit(dst, src, dx, dy) {
  for (let y = 0; y < src.height; y++) {
    const ty = dy + y;
    if (ty < 0 || ty >= dst.height) continue;
    for (let x = 0; x < src.width; x++) {
      const tx = dx + x;
      if (tx < 0 || tx >= dst.width) continue;
      const sOff = (y * src.width + x) * 4;
      if (src.data[sOff + 3] < ALPHA_CUTOFF) continue;
      const dOff = (ty * dst.width + tx) * 4;
      dst.data[dOff] = src.data[sOff];
      dst.data[dOff + 1] = src.data[sOff + 1];
      dst.data[dOff + 2] = src.data[sOff + 2];
      dst.data[dOff + 3] = 255;
    }
  }
}

function makeShiftStrip(base, cellW, cellH, footBottomY, shifts) {
  const baseX = Math.floor((cellW - base.width) / 2);
  const baseY = footBottomY - base.height + 1;
  return shifts.map(([dx, dy]) => {
    const frame = createSurface(cellW, cellH);
    blit(frame, base, baseX + dx, baseY + dy);
    return frame;
  });
}

// ----------------------------------------------------------------------------
// Outline-Preserving Palette Transforms (Enemies, Weapons, Gold, Shrine Pulse)
// ----------------------------------------------------------------------------

function clampByte(n) {
  return n < 0 ? 0 : n > 255 ? 255 : Math.round(n);
}

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) * 0.5;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h * 60, s, l];
}

function hslToRgb(h, s, l) {
  const hn = (((h % 360) + 360) % 360) / 360;
  if (s <= 0) {
    const v = clampByte(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t) => {
    let tn = t;
    if (tn < 0) tn += 1;
    if (tn > 1) tn -= 1;
    if (tn < 1 / 6) return p + (q - p) * 6 * tn;
    if (tn < 1 / 2) return q;
    if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
    return p;
  };
  return [
    clampByte(hue2rgb(hn + 1 / 3) * 255),
    clampByte(hue2rgb(hn) * 255),
    clampByte(hue2rgb(hn - 1 / 3) * 255),
  ];
}

function remapPalette(surf, opts) {
  const {
    hueShift = 0,
    satMult = 1,
    lumMult = 1,
    tint = null,
    tintMix = 0,
    preserveDarkLum = 0.14,
    preserveBrightLum = 0.91,
    preserveHotEyes = false,
  } = opts;
  const out = createSurface(surf.width, surf.height);
  for (let i = 0; i < surf.data.length; i += 4) {
    const a = surf.data[i + 3];
    if (a < ALPHA_CUTOFF) continue;
    const r = surf.data[i];
    const g = surf.data[i + 1];
    const b = surf.data[i + 2];
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

    if (lum < preserveDarkLum || lum > preserveBrightLum) {
      out.data[i] = r;
      out.data[i + 1] = g;
      out.data[i + 2] = b;
      out.data[i + 3] = 255;
      continue;
    }

    const [h, s, l] = rgbToHsl(r, g, b);
    if (preserveHotEyes && s > 0.72 && l > 0.42 && (h < 22 || h > 338)) {
      out.data[i] = r;
      out.data[i + 1] = g;
      out.data[i + 2] = b;
      out.data[i + 3] = 255;
      continue;
    }

    let [nr, ng, nb] = hslToRgb(
      h + hueShift,
      Math.max(0, Math.min(1, s * satMult)),
      Math.max(0.08, Math.min(0.95, l * lumMult)),
    );
    if (tint && tintMix > 0) {
      const shade = 0.45 + lum * 0.92;
      nr = clampByte(nr * (1 - tintMix) + tint[0] * shade * tintMix);
      ng = clampByte(ng * (1 - tintMix) + tint[1] * shade * tintMix);
      nb = clampByte(nb * (1 - tintMix) + tint[2] * shade * tintMix);
    }
    out.data[i] = nr;
    out.data[i + 1] = ng;
    out.data[i + 2] = nb;
    out.data[i + 3] = 255;
  }
  return out;
}

const GOLD_RAMP = [
  [78, 44, 10],
  [146, 92, 16],
  [216, 154, 30],
  [252, 212, 68],
  [255, 245, 178],
];

function sampleGoldRamp(t) {
  const clamped = Math.max(0, Math.min(1, t));
  const scaled = clamped * (GOLD_RAMP.length - 1);
  const idx = Math.min(GOLD_RAMP.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const a = GOLD_RAMP[idx];
  const b = GOLD_RAMP[idx + 1];
  return [
    clampByte(a[0] + (b[0] - a[0]) * frac),
    clampByte(a[1] + (b[1] - a[1]) * frac),
    clampByte(a[2] + (b[2] - a[2]) * frac),
  ];
}

function makeGoldenVariant(surf) {
  const out = createSurface(surf.width, surf.height);
  for (let i = 0; i < surf.data.length; i += 4) {
    if (surf.data[i + 3] < ALPHA_CUTOFF) continue;
    const r = surf.data[i];
    const g = surf.data[i + 1];
    const b = surf.data[i + 2];
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    if (lum < 0.15) {
      out.data[i] = r;
      out.data[i + 1] = g;
      out.data[i + 2] = b;
      out.data[i + 3] = 255;
      continue;
    }
    const [, s, l] = rgbToHsl(r, g, b);
    // Keep bright emissive energy highlights glowing warm-white/cyan
    if (s > 0.72 && l > 0.58) {
      out.data[i] = clampByte(r * 0.45 + 255 * 0.55);
      out.data[i + 1] = clampByte(g * 0.45 + 246 * 0.55);
      out.data[i + 2] = clampByte(b * 0.45 + 188 * 0.55);
      out.data[i + 3] = 255;
      continue;
    }
    const [gr, gg, gb] = sampleGoldRamp((lum - 0.14) / 0.76);
    out.data[i] = gr;
    out.data[i + 1] = gg;
    out.data[i + 2] = gb;
    out.data[i + 3] = 255;
  }
  return out;
}

/**
 * Nearest-neighbor rescale preserving hard binary alpha for slight integer-grid
 * calibration (used when gently enlarging the 56x38 Bifrost ring to 88x60
 * without bloating interior dark stone cracks).
 */
function scaleNearestBinary(surf, targetW, targetH) {
  const out = createSurface(targetW, targetH);
  const scaleX = surf.width / targetW;
  const scaleY = surf.height / targetH;
  for (let ty = 0; ty < targetH; ty++) {
    const sy = Math.min(surf.height - 1, Math.floor((ty + 0.5) * scaleY));
    for (let tx = 0; tx < targetW; tx++) {
      const sx = Math.min(surf.width - 1, Math.floor((tx + 0.5) * scaleX));
      const sOff = (sy * surf.width + sx) * 4;
      if (surf.data[sOff + 3] < ALPHA_CUTOFF) continue;
      const dOff = (ty * targetW + tx) * 4;
      out.data[dOff] = surf.data[sOff];
      out.data[dOff + 1] = surf.data[sOff + 1];
      out.data[dOff + 2] = surf.data[sOff + 2];
      out.data[dOff + 3] = 255;
    }
  }
  return out;
}

/**
 * Generates a subtle emissive pulse variant affecting only opaque pixels matching
 * `matchesHue(h, s, l)`, keeping carved dark stone and 1 px ink outlines fixed.
 */
function makeHuePulseFrame(surf, matchesHue, lumDelta, satMult = 1.08, hueDelta = 0) {
  const out = createSurface(surf.width, surf.height);
  for (let i = 0; i < surf.data.length; i += 4) {
    if (surf.data[i + 3] < ALPHA_CUTOFF) continue;
    const r = surf.data[i];
    const g = surf.data[i + 1];
    const b = surf.data[i + 2];
    const [h, s, l] = rgbToHsl(r, g, b);
    if (matchesHue(h, s, l)) {
      const [nr, ng, nb] = hslToRgb(
        h + hueDelta,
        Math.max(0, Math.min(1, s * satMult)),
        Math.max(0.08, Math.min(0.95, l + lumDelta)),
      );
      out.data[i] = nr;
      out.data[i + 1] = ng;
      out.data[i + 2] = nb;
    } else {
      out.data[i] = r;
      out.data[i + 1] = g;
      out.data[i + 2] = b;
    }
    out.data[i + 3] = 255;
  }
  return out;
}

function makeShrineGlowFrame(surf) {
  const out = createSurface(surf.width, surf.height);
  for (let i = 0; i < surf.data.length; i += 4) {
    if (surf.data[i + 3] < ALPHA_CUTOFF) continue;
    const r = surf.data[i];
    const g = surf.data[i + 1];
    const b = surf.data[i + 2];
    const [h, s, l] = rgbToHsl(r, g, b);
    // Brighten luminous emerald/cyan vat glass, runes & canopy blooms cleanly
    if (h >= 95 && h <= 210 && s > 0.28 && l > 0.26) {
      const [nr, ng, nb] = hslToRgb(h - 4, Math.min(1, s * 1.12), Math.min(0.92, l + 0.11));
      out.data[i] = nr;
      out.data[i + 1] = ng;
      out.data[i + 2] = nb;
    } else {
      out.data[i] = r;
      out.data[i + 1] = g;
      out.data[i + 2] = b;
    }
    out.data[i + 3] = 255;
  }
  return out;
}

function makeOpenedChestFrame(closed) {
  const { width, height, data } = closed;
  const out = createSurface(width, height);
  const splitY = Math.floor(height * 0.45);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sOff = (y * width + x) * 4;
      if (data[sOff + 3] < ALPHA_CUTOFF) continue;
      if (y < splitY) {
        // Shift arched lid up 1 px and dim slightly to read clearly as cracked open
        const ty = Math.max(0, y - 1);
        const dOff = (ty * width + x) * 4;
        out.data[dOff] = clampByte(data[sOff] * 0.72);
        out.data[dOff + 1] = clampByte(data[sOff + 1] * 0.7);
        out.data[dOff + 2] = clampByte(data[sOff + 2] * 0.68);
        out.data[dOff + 3] = 255;
      } else if (y === splitY || y === splitY + 1) {
        // Hollow shadowed interior seam under opened lid
        const dOff = (y * width + x) * 4;
        out.data[dOff] = 16;
        out.data[dOff + 1] = 12;
        out.data[dOff + 2] = 20;
        out.data[dOff + 3] = 255;
      } else {
        const dOff = (y * width + x) * 4;
        out.data[dOff] = clampByte(data[sOff] * 0.74);
        out.data[dOff + 1] = clampByte(data[sOff + 1] * 0.72);
        out.data[dOff + 2] = clampByte(data[sOff + 2] * 0.7);
        out.data[dOff + 3] = 255;
      }
    }
  }
  return out;
}

// ----------------------------------------------------------------------------
// Shelf Packer with Guaranteed 2 px Transparent Gutter Padding
// ----------------------------------------------------------------------------

function packAtlas(entries, maxWidth, pad) {
  const sorted = [...entries].sort((a, b) => b.surface.height - a.surface.height || b.surface.width - a.surface.width);
  let cursorX = pad;
  let cursorY = pad;
  let shelfH = 0;
  const placements = new Map();

  for (const item of sorted) {
    const { width, height } = item.surface;
    if (cursorX + width + pad > maxWidth) {
      cursorX = pad;
      cursorY += shelfH + pad;
      shelfH = 0;
    }
    placements.set(item.key, { x: cursorX, y: cursorY, w: width, h: height });
    cursorX += width + pad;
    if (height > shelfH) shelfH = height;
  }

  const totalHeight = cursorY + shelfH + pad;
  const atlas = createSurface(maxWidth, totalHeight);
  for (const item of sorted) {
    const pos = placements.get(item.key);
    blit(atlas, item.surface, pos.x, pos.y);
  }
  return { atlas, placements };
}

// ----------------------------------------------------------------------------
// Main Build Pipeline
// ----------------------------------------------------------------------------

function parseArgs(argv) {
  let inputDir = DEFAULT_INPUT_DIR;
  let outDir = DEFAULT_OUT_DIR;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--input-dir' && argv[i + 1]) inputDir = path.resolve(argv[++i]);
    else if (argv[i] === '--out-dir' && argv[i + 1]) outDir = path.resolve(argv[++i]);
  }
  return { inputDir, outDir };
}

function resolveVistaPath(inputDir) {
  for (const candidate of ['kf1x-title-vista.png', 'kf1x-title-vista.jpeg', 'kf1x-title-vista.jpg']) {
    const full = path.join(inputDir, candidate);
    if (fs.existsSync(full)) return full;
  }
  throw new Error(`Missing kf1x-title-vista.{png,jpeg,jpg} in ${inputDir}`);
}

function resolveOverworldActPath(inputDir, actNum) {
  for (const candidate of [
    `kf1x-overworld-act${actNum}.png`,
    `kf1x-overworld-act${actNum}.jpeg`,
    `kf1x-overworld-act${actNum}.jpg`,
  ]) {
    const full = path.join(inputDir, candidate);
    if (fs.existsSync(full)) return full;
  }
  throw new Error(`Missing kf1x-overworld-act${actNum}.{png,jpeg,jpg} in ${inputDir}`);
}

function resolveSheetPath(inputDir, stem) {
  for (const candidate of [`${stem}.png`, `${stem}.jpeg`, `${stem}.jpg`]) {
    const full = path.join(inputDir, candidate);
    if (fs.existsSync(full)) return full;
  }
  throw new Error(`Missing ${stem}.{png,jpeg,jpg} in ${inputDir}`);
}

function loadLogicalGrid(inputDir, fileName, gridW, gridH) {
  const fullPath = path.isAbsolute(fileName) ? fileName : path.join(inputDir, fileName);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing source sheet: ${fullPath}`);
  }
  const raw = decodeImageAuto(fullPath);
  const snapped = snapToLogicalGrid(raw, gridW, gridH, false);
  return stripCornerBackdropIfOpaque(snapped);
}

function main() {
  const { inputDir, outDir } = parseArgs(process.argv.slice(2));
  fs.mkdirSync(outDir, { recursive: true });

  console.log(`[pack-builtin-art] Reading sheets from ${inputDir}`);

  // 1. Title Vista: snap exact 320x180 logical Bayer-dithered grid, upscale exact 2x -> 640x360
  const vistaRaw = decodeImageAuto(resolveVistaPath(inputDir));
  const vista320 = snapToLogicalGrid(vistaRaw, 320, 180, true);
  const vista640 = scaleInteger(vista320, 2);
  console.log(`  vista: ${vistaRaw.width}x${vistaRaw.height} -> 320x180 snapped -> ${vista640.width}x${vista640.height}`);

  // 1b. Overworld Act Maps (Acts I-III): snap exact 320x180 logical 16:9 pixel grid
  //     (eliminates JPEG ringing with zero blur), upscale exact 2x nearest-neighbor -> 640x360
  const overworldActMaps = [1, 2, 3].map((actNum) => {
    const raw = decodeImageAuto(resolveOverworldActPath(inputDir, actNum));
    const snapped320 = snapToLogicalGrid(raw, 320, 180, true);
    const upscaled640 = scaleInteger(snapped320, 2);
    console.log(
      `  overworld act${actNum}: ${raw.width}x${raw.height} -> 320x180 snapped -> ${upscaled640.width}x${upscaled640.height}`,
    );
    return {
      actNum,
      file: `builtin-overworld-act${actNum}.png`,
      surface: upscaled640,
    };
  });

  // 2. Outcasts (128x72 logical grid, 4x2)
  const outcastsGrid = segmentGridByGutters(
    loadLogicalGrid(inputDir, 'kf1x-outcasts-all8.png', 128, 72),
    2,
    4,
    'kf1x-outcasts-all8',
  );
  const outcastNames = [
    ['outcast_britta', 'outcast_leifi', 'outcast_gustaf', 'outcast_einar'],
    ['outcast_gunilla', 'outcast_trulls', 'outcast_stellan', 'outcast_hilda'],
  ];

  // 3. Bosses Core 4 (128x72 logical grid, 2x2)
  const bossesCoreGrid = segmentGridByGutters(
    loadLogicalGrid(inputDir, 'kf1x-bosses-core4.png', 128, 72),
    2,
    2,
    'kf1x-bosses-core4',
  );

  // 4. Bosses Other 8 (128x72 logical grid, 4x2)
  const bossesOtherGrid = segmentGridByGutters(
    loadLogicalGrid(inputDir, 'kf1x-bosses-other8.png', 128, 72),
    2,
    4,
    'kf1x-bosses-other8',
  );

  // 5. Enemies Act 1-3 (128x72 logical grid, 4x2)
  const enemiesGrid = segmentGridByGutters(
    loadLogicalGrid(inputDir, 'kf1x-enemies-acts1-3.png', 128, 72),
    2,
    4,
    'kf1x-enemies-acts1-3',
  );
  const baseEnemies = {
    bandit: enemiesGrid[0][0],
    turret: enemiesGrid[0][1],
    berserker: enemiesGrid[0][2],
    rolypoly: enemiesGrid[0][3],
    cyber_marauder: enemiesGrid[1][0],
    skull_trooper: enemiesGrid[1][1],
    frost_construct: enemiesGrid[1][2],
    security_drone: enemiesGrid[1][3],
  };

  // 6. Weapons & Props / Hub Shrines (256x144 logical grid, 6x2)
  const wpGrid = segmentGridByGutters(
    loadLogicalGrid(inputDir, 'kf1x-weapons-props.png', 256, 144),
    2,
    6,
    'kf1x-weapons-props',
  );
/**
 * Synthesizes crisp chunky 1x pixel-art Norse blade silhouettes pointing right
 * with pure #000000 outline, beveled steel blade, runic fuller & gold crossguard.
 */
function buildPixelBladeSurface(variant) {
  const isGreat = variant === 'greatsword';
  const isDagger = variant === 'dagger';
  const width = isGreat ? 36 : isDagger ? 22 : 30;
  const height = isGreat ? 15 : isDagger ? 11 : 13;
  const cy = Math.floor(height / 2);
  const surf = createSurface(width, height);
  const put = (x, y, rgba) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const idx = (y * width + x) * 4;
    surf.data[idx] = rgba[0];
    surf.data[idx + 1] = rgba[1];
    surf.data[idx + 2] = rgba[2];
    surf.data[idx + 3] = rgba[3];
  };
  const rect = (x, y, w, h, rgba) => {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) put(x + dx, y + dy, rgba);
    }
  };

  const WHITE = [255, 255, 255, 255];
  const STEEL_EDGE = [238, 248, 255, 255];
  const STEEL_HI = [198, 220, 240, 255];
  const STEEL_MID = [138, 166, 194, 255];
  const STEEL_LO = [82, 106, 134, 255];
  const GOLD_HI = [255, 232, 128, 255];
  const GOLD_MID = [232, 168, 38, 255];
  const GOLD_LO = [142, 86, 16, 255];
  const GRIP_DK = [74, 44, 28, 255];
  const GRIP_HI = [118, 74, 46, 255];
  const RUNE_MAIN = isGreat ? [196, 126, 255, 255] : [64, 232, 255, 255];
  const RUNE_SPARK = isGreat ? [242, 218, 255, 255] : [206, 252, 255, 255];
  const GEM = isGreat ? [255, 84, 154, 255] : [76, 244, 255, 255];
  const BLACK = [0, 0, 0, 255];

  const guardX = isGreat ? 9 : isDagger ? 6 : 8;
  const guardW = isDagger ? 2 : 3;
  const guardHalf = isGreat ? 6 : isDagger ? 3 : 4;
  const bladeStart = guardX + guardW;
  const tipX = width - 2;
  const bladeHalf = isGreat ? 3 : isDagger ? 1 : 2;

  // Faceted gold pommel
  rect(1, cy - 1, isDagger ? 2 : 3, 3, GOLD_MID);
  put(2, cy - 1, GOLD_HI);
  put(2, cy + 1, GOLD_LO);
  if (!isDagger) {
    put(1, cy, GOLD_HI);
  }

  // Wrapped dark leather hilt grip
  const gripStart = isDagger ? 3 : 4;
  rect(gripStart, cy - 1, guardX - gripStart, 3, GRIP_DK);
  for (let gx = gripStart; gx < guardX; gx += 2) {
    put(gx, cy - 1, GRIP_HI);
    put(gx + 1 < guardX ? gx + 1 : gx, cy, GRIP_HI);
  }

  // Sculpted Norse gold crossguard with wing tips & inlaid rune jewel
  rect(guardX, cy - guardHalf, guardW, guardHalf * 2 + 1, GOLD_MID);
  rect(guardX, cy - guardHalf, guardW, 2, GOLD_HI);
  rect(guardX, cy + guardHalf - 1, guardW, 2, GOLD_LO);
  put(guardX, cy - guardHalf, WHITE);
  if (isGreat) {
    put(guardX + guardW, cy - guardHalf, GOLD_HI);
    put(guardX + guardW, cy + guardHalf, GOLD_LO);
  }
  put(guardX + Math.floor(guardW / 2), cy, GEM);

  // Double-edged beveled steel blade tapering cleanly to razor tip
  for (let x = bladeStart; x <= tipX; x++) {
    const rem = tipX - x;
    let half = bladeHalf;
    if (rem === 0) half = 0;
    else if (rem <= (isGreat ? 2 : 1)) half = Math.min(bladeHalf, 1);
    else if (rem <= (isGreat ? 4 : 3)) half = Math.min(bladeHalf, Math.max(1, bladeHalf - 1));
    for (let dy = -half; dy <= half; dy++) {
      let col = STEEL_MID;
      if (dy === -half) col = rem <= 5 ? WHITE : STEEL_EDGE;
      else if (dy < 0) col = STEEL_HI;
      else if (dy === half) col = STEEL_LO;
      else if (dy === 0) col = rem <= 2 ? WHITE : STEEL_HI;
      put(x, cy + dy, col);
    }
  }

  // Glowing engraved Norse runic fuller down center spine
  const fullerEnd = tipX - (isDagger ? 3 : isGreat ? 6 : 5);
  for (let x = bladeStart + 1; x <= fullerEnd; x++) {
    const step = x - bladeStart;
    put(x, cy, step % 3 === 1 ? RUNE_SPARK : RUNE_MAIN);
    if (isGreat && step % 4 === 2) {
      put(x, cy - 1, RUNE_SPARK);
      put(x, cy + 1, RUNE_MAIN);
    }
  }
  put(bladeStart, cy, GOLD_HI);
  put(tipX, cy, WHITE);

  // Crisp pure #000000 1px pixel-art outer contour (4-connected)
  const copy = new Uint8Array(surf.data);
  const isOpaque = (x, y) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    return copy[(y * width + x) * 4 + 3] > 0;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (isOpaque(x, y)) continue;
      if (isOpaque(x - 1, y) || isOpaque(x + 1, y) || isOpaque(x, y - 1) || isOpaque(x, y + 1)) {
        put(x, y, BLACK);
      }
    }
  }

  return { surf, ox: guardX - 1, oy: cy };
}

/**
 * Synthesizes a chunky 1x pixel-art forged steel/iron Norse warhammer pointing
 * right with pure #000000 outline, leather-wrapped haft, iron collars, heavy
 * chamfered dual-crown striking head, and glowing runic core inlay.
 */
function buildPixelWarhammerSurface() {
  const width = 29;
  const height = 21;
  const cy = Math.floor(height / 2); // 10
  const surf = createSurface(width, height);
  const put = (x, y, rgba) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const idx = (y * width + x) * 4;
    surf.data[idx] = rgba[0];
    surf.data[idx + 1] = rgba[1];
    surf.data[idx + 2] = rgba[2];
    surf.data[idx + 3] = rgba[3];
  };
  const rect = (x, y, w, h, rgba) => {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) put(x + dx, y + dy, rgba);
    }
  };

  const WHITE = [245, 250, 255, 255];
  const STEEL_EDGE = [218, 230, 242, 255];
  const STEEL_HI = [166, 182, 198, 255];
  const STEEL_MID = [110, 124, 140, 255];
  const STEEL_LO = [64, 74, 88, 255];
  const STEEL_DK = [40, 46, 56, 255];
  const IRON_BAND = [86, 94, 108, 255];
  const BRASS_HI = [248, 206, 104, 255];
  const BRASS_MID = [196, 140, 42, 255];
  const BRASS_LO = [118, 74, 20, 255];
  const WOOD_HI = [148, 96, 56, 255];
  const WOOD_MID = [104, 64, 36, 255];
  const WOOD_LO = [64, 38, 22, 255];
  const WRAP = [48, 30, 20, 255];
  const RUNE_GLOW = [68, 224, 255, 255];
  const RUNE_CORE = [214, 250, 255, 255];
  const BLACK = [0, 0, 0, 255];

  // Heavy flared iron/brass pommel
  rect(1, cy - 2, 3, 5, IRON_BAND);
  rect(1, cy - 2, 3, 1, STEEL_EDGE);
  rect(1, cy + 2, 3, 1, STEEL_DK);
  put(2, cy, BRASS_HI);

  // Sturdy oak haft with cross-wrapped dark leather grip
  rect(4, cy - 1, 12, 3, WOOD_MID);
  rect(4, cy - 1, 12, 1, WOOD_HI);
  rect(4, cy + 1, 12, 1, WOOD_LO);
  for (let gx = 5; gx <= 11; gx += 2) {
    put(gx, cy - 1, WRAP);
    put(gx, cy, WOOD_LO);
    put(gx + 1, cy + 1, WRAP);
  }

  // Brass neck bolster collar bracing the hammer head
  rect(14, cy - 2, 2, 5, BRASS_MID);
  put(14, cy - 2, BRASS_HI);
  put(15, cy - 2, BRASS_HI);
  put(14, cy + 2, BRASS_LO);
  put(15, cy + 2, BRASS_LO);

  // Massive rectangular-chamfered steel warhammer head (distinct block silhouette vs curved axe)
  rect(17, 4, 8, 13, STEEL_MID);
  rect(17, 4, 8, 2, STEEL_HI);
  rect(17, 4, 2, 12, STEEL_HI);
  rect(23, 5, 2, 12, STEEL_LO);
  rect(17, 15, 8, 2, STEEL_LO);

  // Flared flat-faced top & bottom striking crowns (hammer anvils)
  rect(16, 2, 10, 2, IRON_BAND);
  rect(16, 2, 10, 1, STEEL_EDGE);
  put(17, 2, WHITE);
  put(18, 2, WHITE);
  put(25, 3, STEEL_DK);

  rect(16, 17, 10, 2, STEEL_LO);
  rect(16, 18, 10, 1, STEEL_DK);
  put(16, 17, IRON_BAND);
  put(17, 17, STEEL_MID);

  // Rivet trim bands separating crowns from body
  for (let rx = 17; rx <= 24; rx += 2) {
    put(rx, 4, STEEL_DK);
    put(rx, 16, STEEL_DK);
  }
  put(18, 4, BRASS_HI);
  put(22, 4, BRASS_HI);
  put(18, 16, BRASS_MID);
  put(22, 16, BRASS_MID);

  // Subtle top-face forged boss / haft cap protruding past head on the right
  rect(25, cy - 2, 2, 5, BRASS_MID);
  put(25, cy - 2, BRASS_HI);
  put(26, cy - 1, WHITE);
  put(26, cy, STEEL_HI);
  put(25, cy + 2, BRASS_LO);
  put(26, cy + 2, BRASS_LO);
  put(27, cy, STEEL_EDGE);

  // Recessed dark steel panel & etched glowing runic strike sigil
  rect(19, cy - 3, 4, 7, STEEL_DK);
  put(20, cy - 2, RUNE_GLOW);
  put(21, cy - 2, RUNE_CORE);
  put(20, cy - 1, RUNE_CORE);
  put(21, cy, RUNE_GLOW);
  put(20, cy, RUNE_CORE);
  put(21, cy + 1, RUNE_CORE);
  put(20, cy + 2, RUNE_GLOW);

  // Crisp pure #000000 1px pixel-art outer contour (4-connected)
  const copy = new Uint8Array(surf.data);
  const isOpaque = (x, y) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    return copy[(y * width + x) * 4 + 3] > 0;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (isOpaque(x, y)) continue;
      if (isOpaque(x - 1, y) || isOpaque(x + 1, y) || isOpaque(x, y - 1) || isOpaque(x, y + 1)) {
        put(x, y, BLACK);
      }
    }
  }

  return { surf, ox: 7, oy: cy };
}

  const baseWeapons = {
    pistol: { surf: wpGrid[0][0], ox: 6, oy: 11 },
    shotgun: { surf: wpGrid[0][1], ox: 11, oy: 7 },
    smg_rifle: { surf: wpGrid[0][2], ox: 11, oy: 10 },
    plasma_rifle: { surf: wpGrid[0][3], ox: 12, oy: 10 },
    rocket_launcher: { surf: wpGrid[0][4], ox: 15, oy: 14 },
    battle_axe: { surf: wpGrid[0][5], ox: 9, oy: 9 },
    sword: buildPixelBladeSurface('sword'),
    greatsword: buildPixelBladeSurface('greatsword'),
    dagger: buildPixelBladeSurface('dagger'),
    hammer: buildPixelWarhammerSurface(),
  };
  const rawProps = {
    chest: wpGrid[1][0],
    rusted_car: wpGrid[1][1],
    barrel: wpGrid[1][2],
    hub_loki: wpGrid[1][3],
    hub_yggdrasil: wpGrid[1][4],
    hub_jotunn: wpGrid[1][5],
  };

  // 7. Hub Stations & World Combat Props (256x144 logical grid, 4x2)
  const hubPropsGrid = segmentGridByGutters(
    loadLogicalGrid(inputDir, 'kf1x-hub-world-props.png', 256, 144),
    2,
    4,
    'kf1x-hub-world-props',
  );
  const rawHubWorldProps = {
    hub_bifrost_ring: hubPropsGrid[0][0],
    hub_modifiers: hubPropsGrid[0][1],
    hub_weapondex: hubPropsGrid[0][2],
    hub_enemydex: hubPropsGrid[0][3],
    hub_dummy: hubPropsGrid[1][0],
    tile_crate: hubPropsGrid[1][1],
    tile_crate_metal: hubPropsGrid[1][2],
    prop_cactus: hubPropsGrid[1][3],
  };

  // 8. Non-Box Pickups, Loot & Emerald Exit Floor Hatch (128x72 logical grid, 4x2)
  const pickupsSheetPath = resolveSheetPath(inputDir, 'kf1x-pickups-loot');
  const pickupsGrid = segmentGridByGutters(
    loadLogicalGrid(inputDir, pickupsSheetPath, 128, 72),
    2,
    4,
    'kf1x-pickups-loot',
  );
  const rawPickups = {
    pickup_hp: pickupsGrid[0][0],
    pickup_gold: pickupsGrid[0][1],
    pickup_xp: pickupsGrid[0][2],
    pickup_ammo: pickupsGrid[0][3],
    pickup_mod: pickupsGrid[1][0],
    prop_exit_hatch: pickupsGrid[1][1],
    pickup_power: pickupsGrid[1][2],
    pickup_satchel: pickupsGrid[1][3],
  };

  // Collect atlas sprite definitions
  const spriteDefs = [];
  const frameEntries = [];
  const addSprite = (name, frames, originX, originY) => {
    const frameKeys = frames.map((surface, idx) => {
      const key = `${name}#${idx}`;
      frameEntries.push({ key, surface });
      return key;
    });
    spriteDefs.push({
      name,
      width: frames[0].width,
      height: frames[0].height,
      originX,
      originY,
      frameKeys,
    });
  };

  // Register 8 Outcasts at crisp 1:1 native pixel grid inside 36x36 cell, pivot (18, 34)
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 4; c++) {
      const name = outcastNames[r][c];
      const base = outcastsGrid[r][c];
      const isHover = name === 'outcast_gustaf';
      const shifts = isHover
        ? [[0, 0], [0, -1], [0, -2], [0, -1]]
        : [[0, 0], [0, -1], [0, 0], [1, 0]];
      const footBottomY = isHover ? 32 : 33;
      addSprite(name, makeShiftStrip(base, 36, 36, footBottomY, shifts), 18, 34);
      console.log(`  ${name}: native ${base.width}x${base.height} -> cell 36x36 (pivot 18,34)`);
    }
  }

  // Register all 12 Boss forms (6 bosses x P1/P2) at exact 2x integer scale (zero mixels!)
  const bossSpecs = [
    ['boss_fenrir_p1', bossesCoreGrid[0][0], false],
    ['boss_fenrir_p2', bossesCoreGrid[0][1], true], // source faces left; align right to match renderer facing
    ['boss_krunked_p1', bossesCoreGrid[1][0], false],
    ['boss_krunked_p2', bossesCoreGrid[1][1], false],
    ['boss_skadi_p1', bossesOtherGrid[0][0], false],
    ['boss_loki_body_p1', bossesOtherGrid[0][1], false],
    ['boss_hel_p1', bossesOtherGrid[0][2], false],
    ['boss_surtur_p1', bossesOtherGrid[0][3], false],
    ['boss_skadi_p2', bossesOtherGrid[1][0], false],
    ['boss_loki_body_p2', bossesOtherGrid[1][1], false],
    ['boss_hel_p2', bossesOtherGrid[1][2], false],
    ['boss_surtur_p2', bossesOtherGrid[1][3], false],
  ];
  const bossShifts = [[0, 0], [0, -1], [0, -2], [0, -1]];
  for (const [name, rawSurf, flipX] of bossSpecs) {
    const oriented = flipX ? flipHorizontal(rawSurf) : rawSurf;
    const scaled = scaleInteger(oriented, 2);
    const cellW = scaled.width + 2;
    const cellH = Math.max(56, scaled.height + 4);
    const footBottomY = cellH - 2;
    const ox = Math.floor(cellW / 2);
    const oy = cellH - 2;
    addSprite(name, makeShiftStrip(scaled, cellW, cellH, footBottomY, bossShifts), ox, oy);
    console.log(
      `  ${name}: native ${rawSurf.width}x${rawSurf.height}${flipX ? ' (flipX)' : ''} -> 2x ${scaled.width}x${scaled.height} in ${cellW}x${cellH}`,
    );
  }

  // Register all 22 Built-In Enemy Archetypes at exact 1:1 native pixel grid
  const enemySpecs = [
    ['enemy_bandit', 'bandit', null, false],
    ['enemy_default', 'bandit', { hueShift: 14, satMult: 1.12, tint: [188, 128, 86], tintMix: 0.22, preserveHotEyes: true }, false],
    ['enemy_sniper', 'bandit', { hueShift: 158, satMult: 0.92, lumMult: 0.98, tint: [96, 152, 168], tintMix: 0.28, preserveHotEyes: true }, false],
    ['enemy_turret', 'turret', null, false],
    ['enemy_walker', 'turret', { hueShift: 26, satMult: 1.15, tint: [182, 140, 88], tintMix: 0.3, preserveHotEyes: true }, false],
    ['enemy_spider', 'turret', { hueShift: -24, satMult: 1.2, lumMult: 0.86, tint: [148, 72, 92], tintMix: 0.28, preserveHotEyes: true }, false],
    ['enemy_viking', 'berserker', null, false],
    ['enemy_bear', 'berserker', { hueShift: -8, satMult: 1.15, lumMult: 0.9, tint: [138, 88, 56], tintMix: 0.34 }, false],
    ['enemy_roach', 'rolypoly', null, false],
    ['enemy_wolf', 'rolypoly', { satMult: 0.35, lumMult: 1.04, tint: [122, 134, 152], tintMix: 0.36, preserveHotEyes: true }, false],
    ['enemy_rat', 'rolypoly', { hueShift: 8, satMult: 0.72, lumMult: 1.1, tint: [164, 146, 126], tintMix: 0.26, preserveHotEyes: true }, false],
    ['enemy_slime', 'rolypoly', { hueShift: 82, satMult: 1.5, lumMult: 1.08, tint: [86, 224, 108], tintMix: 0.46, preserveHotEyes: true }, false],
    ['enemy_mushroom', 'rolypoly', { hueShift: -86, satMult: 1.38, lumMult: 1.06, tint: [176, 98, 228], tintMix: 0.44, preserveHotEyes: true }, false],
    ['enemy_mimic', 'rolypoly', { hueShift: 24, satMult: 1.45, lumMult: 1.1, tint: [222, 168, 58], tintMix: 0.42, preserveHotEyes: true }, false],
    ['enemy_robot', 'cyber_marauder', null, false],
    ['enemy_trooper', 'cyber_marauder', { hueShift: 92, satMult: 0.36, lumMult: 0.90, tint: [94, 118, 126], tintMix: 0.46, preserveHotEyes: true }, false],
    ['enemy_bomber', 'cyber_marauder', { hueShift: -88, satMult: 1.3, lumMult: 1.04, tint: [236, 98, 58], tintMix: 0.42 }, false],
    ['enemy_skeleton', 'skull_trooper', null, false],
    ['enemy_snowman', 'frost_construct', null, false],
    ['enemy_giant', 'frost_construct', { satMult: 0.32, lumMult: 0.86, tint: [148, 126, 108], tintMix: 0.42, preserveBrightLum: 0.96 }, false],
    ['enemy_flier', 'security_drone', null, true],
  ];
  for (const [name, baseKey, paletteOpts, isFlier] of enemySpecs) {
    const raw = baseEnemies[baseKey];
    const surf = paletteOpts ? remapPalette(raw, paletteOpts) : raw;
    const cellW = surf.width + 2;
    const cellH = surf.height + 3;
    const shifts = isFlier
      ? [[0, 0], [0, -1], [0, -2], [0, -1]]
      : [[0, 0], [0, -1], [0, 0], [1, 0]];
    const ox = Math.floor(cellW / 2);
    const oy = cellH - 1;
    addSprite(name, makeShiftStrip(surf, cellW, cellH, cellH - 1, shifts), ox, oy);
  }
  console.log(`  enemies: packed ${enemySpecs.length} variants (18..31 px native art, 4 frames each)`);

  // Register all 22 Built-In Weapon Archetypes + crisp `_gold` variants (1:1 native detail, pointing right)
  const weaponSpecs = [
    ['wep_pistol', 'pistol', null],
    ['wep_revolver', 'pistol', { satMult: 0.85, lumMult: 1.12, tint: [228, 224, 212], tintMix: 0.2 }],
    ['wep_smg', 'smg_rifle', { hueShift: -14, satMult: 0.9, lumMult: 0.94, tint: [168, 136, 98], tintMix: 0.22 }],
    ['wep_rifle', 'smg_rifle', null],
    ['wep_assault', 'smg_rifle', { hueShift: 120, satMult: 0.95, tint: [96, 164, 198], tintMix: 0.28 }],
    ['wep_sniper', 'smg_rifle', { satMult: 0.65, lumMult: 0.82, tint: [148, 84, 96], tintMix: 0.26 }],
    ['wep_minigun', 'smg_rifle', { hueShift: 16, satMult: 1.15, tint: [194, 152, 78], tintMix: 0.3 }],
    ['wep_shotgun', 'shotgun', null],
    ['wep_double_barrel', 'shotgun', { hueShift: 14, satMult: 1.12, lumMult: 1.04, tint: [204, 164, 96], tintMix: 0.24 }],
    ['wep_crossbow', 'shotgun', { hueShift: 52, satMult: 1.1, tint: [112, 184, 98], tintMix: 0.3 }],
    ['wep_ballista', 'shotgun', { hueShift: 132, satMult: 1.0, tint: [108, 188, 212], tintMix: 0.28 }],
    ['wep_plasma', 'plasma_rifle', null],
    ['wep_laser', 'plasma_rifle', { hueShift: 122, satMult: 1.12, tint: [226, 92, 188], tintMix: 0.34 }],
    ['wep_railgun', 'plasma_rifle', { hueShift: -12, satMult: 0.92, lumMult: 0.88, tint: [92, 214, 242], tintMix: 0.24 }],
    ['wep_staff', 'plasma_rifle', { hueShift: -68, satMult: 1.12, tint: [118, 224, 128], tintMix: 0.3 }],
    ['wep_rocket', 'rocket_launcher', null],
    ['wep_grenade_launcher', 'rocket_launcher', { hueShift: -42, satMult: 1.12, tint: [204, 104, 72], tintMix: 0.28 }],
    ['wep_axe', 'battle_axe', null],
    ['wep_dagger', 'dagger', null],
    ['wep_sword', 'sword', null],
    ['wep_greatsword', 'greatsword', null],
    ['wep_hammer', 'hammer', null],
  ];
  for (const [name, baseKey, paletteOpts] of weaponSpecs) {
    const base = baseWeapons[baseKey];
    const surf = paletteOpts ? remapPalette(base.surf, paletteOpts) : base.surf;
    addSprite(name, [surf], base.ox, base.oy);
    addSprite(`${name}_gold`, [makeGoldenVariant(surf)], base.ox, base.oy);
  }
  console.log(`  weapons: packed ${weaponSpecs.length} archetypes + ${weaponSpecs.length} _gold variants`);

  // Register Golden-Ruler calibrated Props & Hub Shrines
  const chestClosed = scalePropNearestOutlineSafe(rawProps.chest, 22, 20);
  const chestOpened = makeOpenedChestFrame(chestClosed);
  addSprite('pickup_chest', [chestClosed, chestOpened], 11, 19);

  // Rusted car at true native 52x28 (visibly bulky vs 22x20 chest & 15x22 barrel!)
  const car = rawProps.rusted_car;
  addSprite('prop_rusted_car', [car], Math.floor(car.width / 2), car.height - 2);

  // Explosive barrel calibrated to 15x22 with outline-safe sampling
  const barrel = scalePropNearestOutlineSafe(rawProps.barrel, 15, 22);
  addSprite('prop_barrel', [barrel], Math.floor(barrel.width / 2), barrel.height - 1);

  // Hub shrines at crisp 1:1 native scale (39..41 px tall) with subtle glow frame 1
  for (const hubKey of ['hub_loki', 'hub_yggdrasil', 'hub_jotunn']) {
    const f0 = rawProps[hubKey];
    const f1 = makeShrineGlowFrame(f0);
    addSprite(hubKey, [f0, f1], Math.floor(f0.width / 2), f0.height - 2);
  }

  // Wave 1C Hub Stations & World Combat Props (from kf1x-hub-world-props.png)
  // 1. Runic stone cyan-teal Bifrost portal ring (88x60, center pivot, gentle 4-frame pulse)
  const bifrostBase = scaleNearestBinary(rawHubWorldProps.hub_bifrost_ring, 88, 60);
  const isCyanVortex = (h, s, l) => h >= 165 && h <= 225 && s > 0.30 && l > 0.24;
  const bifrostFrames = [
    bifrostBase,
    makeHuePulseFrame(bifrostBase, isCyanVortex, 0.05, 1.06, -3),
    makeHuePulseFrame(bifrostBase, isCyanVortex, 0.10, 1.10, -6),
    makeHuePulseFrame(bifrostBase, isCyanVortex, 0.04, 1.05, -2),
  ];
  addSprite('hub_bifrost_ring', bifrostFrames, 44, 30);

  // 2. Runestone Modifiers Obelisk (30x42, feet pivot, gentle violet rune pulse)
  const modifiersBase = scalePropNearestOutlineSafe(rawHubWorldProps.hub_modifiers, 30, 42);
  const modifiersGlow = makeHuePulseFrame(
    modifiersBase,
    (h, s, l) => h >= 245 && h <= 315 && s > 0.35 && l > 0.30,
    0.11,
    1.12,
  );
  addSprite('hub_modifiers', [modifiersBase, modifiersGlow], 15, 40);

  // 3. Arsenal Gunsmith Terminal + Weapon Rack (44x40, feet pivot, monitor gleam pulse)
  const weapondexBase = scalePropNearestOutlineSafe(rawHubWorldProps.hub_weapondex, 44, 40);
  const weapondexGlow = makeHuePulseFrame(
    weapondexBase,
    (h, s, l) => h >= 165 && h <= 215 && s > 0.22 && l > 0.28,
    0.09,
    1.14,
  );
  addSprite('hub_weapondex', [weapondexBase, weapondexGlow], 22, 38);

  // 4. Bestiary Crimson Holographic Skull Console (28x44, feet pivot, holo pulse)
  const enemydexBase = scalePropNearestOutlineSafe(rawHubWorldProps.hub_enemydex, 28, 44);
  const enemydexGlow = makeHuePulseFrame(
    enemydexBase,
    (h, s, l) => (h <= 18 || h >= 338) && s > 0.35 && l > 0.28,
    0.09,
    1.10,
  );
  addSprite('hub_enemydex', [enemydexBase, enemydexGlow], 14, 42);

  // 5. Viking Straw Training Dummy (28x40, feet pivot)
  const dummyBase = scalePropNearestOutlineSafe(rawHubWorldProps.hub_dummy, 28, 40);
  addSprite('hub_dummy', [dummyBase], 14, 38);

  // 6. Wooden Supply Crate (22x22, feet pivot)
  const woodCrate = scalePropNearestOutlineSafe(rawHubWorldProps.tile_crate, 22, 22);
  addSprite('tile_crate', [woodCrate], 11, 20);

  // 7. Armored Military Hazard-Stripe Cover Crate (26x22, feet pivot)
  const metalCrate = scalePropNearestOutlineSafe(rawHubWorldProps.tile_crate_metal, 26, 22);
  addSprite('tile_crate_metal', [metalCrate], 13, 20);

  // 8. Chunky Dusty Olive-Green Saguaro Cactus (22x29 prop + 4-frame enemy_cactus strip)
  const cactusBase = scalePropNearestOutlineSafe(rawHubWorldProps.prop_cactus, 22, 29);
  addSprite('prop_cactus', [cactusBase], 11, 28);
  addSprite(
    'enemy_cactus',
    makeShiftStrip(cactusBase, 24, 32, 31, [[0, 0], [0, -1], [0, 0], [1, 0]]),
    12,
    31,
  );

  // Wave 4B Non-Box Pickups & Open Emerald Floor Hatch (1:1 native 128x72 pixel grid — zero broken outlines)
  const hpBase = rawPickups.pickup_hp;
  const hpGlow = makeHuePulseFrame(hpBase, (h, s, l) => (h <= 18 || h >= 338) && s > 0.35 && l > 0.25, 0.08, 1.08);
  addSprite('pickup_hp', [hpBase, hpGlow], Math.floor(hpBase.width / 2), hpBase.height - 2);

  const goldBase = rawPickups.pickup_gold;
  const goldGlow = makeHuePulseFrame(goldBase, (h, s, l) => h >= 32 && h <= 62 && s > 0.45 && l > 0.35, 0.09, 1.08);
  addSprite('pickup_gold', [goldBase, goldGlow], Math.floor(goldBase.width / 2), goldBase.height - 2);

  const xpBase = rawPickups.pickup_xp;
  const xpGlow = makeHuePulseFrame(xpBase, (h, s, l) => h >= 172 && h <= 212 && s > 0.38 && l > 0.28, 0.1, 1.1, -3);
  addSprite('pickup_xp', [xpBase, xpGlow], Math.floor(xpBase.width / 2), xpBase.height - 2);

  const ammoBase = rawPickups.pickup_ammo;
  const ammoGlow = makeHuePulseFrame(ammoBase, (h, s, l) => h >= 32 && h <= 58 && s > 0.42 && l > 0.34, 0.08, 1.08);
  addSprite('pickup_ammo', [ammoBase, ammoGlow], Math.floor(ammoBase.width / 2), ammoBase.height - 2);

  const modBase = rawPickups.pickup_mod;
  const modGlow = makeHuePulseFrame(
    modBase,
    (h, s, l) => ((h >= 165 && h <= 215) || (h >= 275 && h <= 332) || (h >= 34 && h <= 62)) && s > 0.38 && l > 0.3,
    0.1,
    1.12,
  );
  addSprite('pickup_mod', [modBase, modGlow], Math.floor(modBase.width / 2), modBase.height - 2);

  const hatchBase = rawPickups.prop_exit_hatch;
  const isEmeraldSwirl = (h, s, l) => h >= 108 && h <= 172 && s > 0.32 && l > 0.24;
  // Center pivot on the swirling emerald vortex well beneath the hinged open trapdoor lid
  let emeraldSumX = 0;
  let emeraldSumY = 0;
  let emeraldCount = 0;
  for (let y = 0; y < hatchBase.height; y++) {
    for (let x = 0; x < hatchBase.width; x++) {
      const idx = (y * hatchBase.width + x) * 4;
      if (hatchBase.data[idx + 3] < ALPHA_CUTOFF) continue;
      const [h, s, l] = rgbToHsl(hatchBase.data[idx], hatchBase.data[idx + 1], hatchBase.data[idx + 2]);
      if (isEmeraldSwirl(h, s, l) && l > 0.36) {
        emeraldSumX += x;
        emeraldSumY += y;
        emeraldCount++;
      }
    }
  }
  const hatchOx = emeraldCount > 0 ? Math.round(emeraldSumX / emeraldCount) : Math.floor(hatchBase.width / 2);
  const hatchOy = emeraldCount > 0 ? Math.round(emeraldSumY / emeraldCount) : Math.round(hatchBase.height * 0.72);
  const hatchFrames = [
    hatchBase,
    makeHuePulseFrame(hatchBase, isEmeraldSwirl, 0.06, 1.08, -4),
    makeHuePulseFrame(hatchBase, isEmeraldSwirl, 0.12, 1.14, -8),
    makeHuePulseFrame(hatchBase, isEmeraldSwirl, 0.05, 1.06, 3),
  ];
  addSprite('prop_exit_hatch', hatchFrames, hatchOx, hatchOy);

  const powerBase = rawPickups.pickup_power;
  const powerGlow = makeHuePulseFrame(powerBase, (h, s, l) => h >= 18 && h <= 64 && s > 0.45 && l > 0.34, 0.1, 1.12);
  addSprite('pickup_power', [powerBase, powerGlow], Math.floor(powerBase.width / 2), powerBase.height - 2);

  const satchelBase = rawPickups.pickup_satchel;
  addSprite('pickup_satchel', [satchelBase], Math.floor(satchelBase.width / 2), satchelBase.height - 2);

  console.log(
    `  pickups/hatch: hp=${hpBase.width}x${hpBase.height}, gold=${goldBase.width}x${goldBase.height}, ` +
      `xp=${xpBase.width}x${xpBase.height}, ammo=${ammoBase.width}x${ammoBase.height}, ` +
      `mod=${modBase.width}x${modBase.height}, hatch=${hatchBase.width}x${hatchBase.height} (pivot ${hatchOx},${hatchOy}), ` +
      `power=${powerBase.width}x${powerBase.height}, satchel=${satchelBase.width}x${satchelBase.height}`,
  );

  console.log(
    `  props/hub: car=${car.width}x${car.height}, chest=${chestClosed.width}x${chestClosed.height}, barrel=${barrel.width}x${barrel.height}, ` +
      `loki=${rawProps.hub_loki.width}x${rawProps.hub_loki.height}, ygg=${rawProps.hub_yggdrasil.width}x${rawProps.hub_yggdrasil.height}, jotunn=${rawProps.hub_jotunn.width}x${rawProps.hub_jotunn.height}, ` +
      `bifrost=${bifrostBase.width}x${bifrostBase.height}, mod=${modifiersBase.width}x${modifiersBase.height}, wepdex=${weapondexBase.width}x${weapondexBase.height}, ` +
      `enemydex=${enemydexBase.width}x${enemydexBase.height}, dummy=${dummyBase.width}x${dummyBase.height}, crate=${woodCrate.width}x${woodCrate.height}, ` +
      `metalCrate=${metalCrate.width}x${metalCrate.height}, cactus=${cactusBase.width}x${cactusBase.height}`,
  );

  // Pack atlas page 0 with 2 px transparent gutter between all rects
  const { atlas, placements } = packAtlas(frameEntries, ATLAS_WIDTH, PAD_PX);

  const atlasFile = 'builtin-raster-0.png';
  const vistaFile = 'builtin-raster-vista.png';
  const legacyOverworldMapFile = 'builtin-overworld-map.png';
  const manifestFile = 'builtin-raster-manifest.json';

  const sprites = {};
  const spriteIdToName = {};
  const logicalAliases = {};
  let nextId = 1;

  for (const def of spriteDefs) {
    const id = nextId++;
    const frames = def.frameKeys.map((fk) => {
      const p = placements.get(fk);
      return {
        page: 0,
        srcX: p.x,
        srcY: p.y,
        srcW: p.w,
        srcH: p.h,
        tgtX: 0,
        tgtY: 0,
        tgtW: p.w,
        tgtH: p.h,
        boundW: def.width,
        boundH: def.height,
      };
    });
    sprites[def.name] = {
      id,
      name: def.name,
      width: def.width,
      height: def.height,
      originX: def.originX,
      originY: def.originY,
      bbox: [0, def.width, def.height, 0],
      frames,
    };
    spriteIdToName[String(id)] = def.name;
    logicalAliases[def.name] = def.name;
  }

  // Register page 1: exact 640x360 Bayer-dithered title vista
  const vistaId = nextId++;
  sprites.title_vista_px = {
    id: vistaId,
    name: 'title_vista_px',
    width: vista640.width,
    height: vista640.height,
    originX: 0,
    originY: 0,
    bbox: [0, vista640.width, vista640.height, 0],
    frames: [
      {
        page: 1,
        srcX: 0,
        srcY: 0,
        srcW: vista640.width,
        srcH: vista640.height,
        tgtX: 0,
        tgtY: 0,
        tgtW: vista640.width,
        tgtH: vista640.height,
        boundW: vista640.width,
        boundH: vista640.height,
      },
    ],
  };
  spriteIdToName[String(vistaId)] = 'title_vista_px';
  logicalAliases.title_vista_px = 'title_vista_px';

  // Convenient canonical aliases pointing to primary sprite keys
  Object.assign(logicalAliases, {
    hub_jotunn_matic: 'hub_jotunn',
    boss_loki_p1: 'boss_loki_body_p1',
    boss_loki_p2: 'boss_loki_body_p2',
    enemy_berserker: 'enemy_viking',
    enemy_rolypoly: 'enemy_roach',
    enemy_cyber_marauder: 'enemy_robot',
    enemy_skull_trooper: 'enemy_skeleton',
    enemy_frost_construct: 'enemy_snowman',
    enemy_security_drone: 'enemy_flier',
    tile_exit_hatch: 'prop_exit_hatch',
  });

  const manifest = {
    version: 1,
    packType: 'builtin',
    logicalWidth: 640,
    logicalHeight: 360,
    padding: PAD_PX,
    pageCount: 2,
    pages: [
      { index: 0, file: atlasFile, width: atlas.width, height: atlas.height },
      { index: 1, file: vistaFile, width: vista640.width, height: vista640.height },
    ],
    sprites,
    spriteIdToName,
    sounds: {},
    soundIdToName: {},
    music: {},
    fonts: {},
    logicalAliases,
  };

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  if (BANNED_BRAND_RE.test(manifestJson)) {
    throw new Error('Brand firewall violation detected in generated raster manifest');
  }

  const atlasPng = encodePng(atlas);
  const vistaPng = encodePng(vista640);
  fs.writeFileSync(path.join(outDir, atlasFile), atlasPng);
  fs.writeFileSync(path.join(outDir, vistaFile), vistaPng);
  const overworldLogs = [];
  for (const entry of overworldActMaps) {
    const png = encodePng(entry.surface);
    fs.writeFileSync(path.join(outDir, entry.file), png);
    overworldLogs.push(
      `${entry.file} (${entry.surface.width}x${entry.surface.height}, ${(png.length / 1024).toFixed(1)} KB)`,
    );
  }
  const legacyOverworldPath = path.join(outDir, legacyOverworldMapFile);
  if (fs.existsSync(legacyOverworldPath)) {
    fs.unlinkSync(legacyOverworldPath);
  }
  fs.writeFileSync(path.join(outDir, manifestFile), manifestJson, 'utf8');

  console.log(
    `[pack-builtin-art] Wrote ${atlasFile} (${atlas.width}x${atlas.height}, ${(atlasPng.length / 1024).toFixed(1)} KB), ` +
      `${vistaFile} (${vista640.width}x${vista640.height}, ${(vistaPng.length / 1024).toFixed(1)} KB), ` +
      `${overworldLogs.join(', ')}, ` +
      `${manifestFile} (${Object.keys(sprites).length} sprites, ${frameEntries.length + 1} packed frames, ${PAD_PX}px pad)`,
  );
}

main();
