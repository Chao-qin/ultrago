// Generates ui/tray-icon.png, the macOS menu bar template glyph.
//
// The menu bar slot is 18x18pt (36x36px @2x). The glyph is kept square and
// inset 1pt on every side: 16x16pt of ink, the same height as system status
// icons, 1.8pt strokes so it matches their weight. Motif: a rounded-square
// browser window (outer 1..17pt, r=4pt) with a solid navigation dart pointing
// up-right, the monochrome reduction of the app icon (window + go arrow).
//
// Pure Node, no deps: analytic SDF coverage per pixel + hand-rolled PNG.
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const TRAY_ICON_PX = 144; // 18pt at 8x
const PX_PER_PT = TRAY_ICON_PX / 18;

// 18x18pt canvas: outer ink 1..17pt (16pt square, 1pt padding), 4pt outer
// corner radius. Stored as the stroke centerline, which sits half a stroke in.
const STROKE = 1.8;
const FRAME = { cx: 9, cy: 9, half: 8 - STROKE / 2, radius: 4 - STROKE / 2 };
// Solid dart inside the window, pointing NE (45°).
const DART = [
  [13.45, 4.45], // tip
  [5.105, 6.715], // NW wing
  [9.28, 8.62], // notch
  [11.185, 12.795], // SE wing
];

function sdRoundedRect(px, py, { cx, cy, half, radius }) {
  const qx = Math.abs(px - cx) - half + radius;
  const qy = Math.abs(py - cy) - half + radius;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
}

function sdPolygon(px, py, points) {
  let d = Infinity;
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [ix, iy] = points[i];
    const [jx, jy] = points[j];
    const ex = jx - ix;
    const ey = jy - iy;
    const wx = px - ix;
    const wy = py - iy;
    const t = Math.min(1, Math.max(0, (wx * ex + wy * ey) / (ex * ex + ey * ey)));
    d = Math.min(d, Math.hypot(wx - ex * t, wy - ey * t));
    if ((iy > py) !== (jy > py) && px < ((jx - ix) * (py - iy)) / (jy - iy) + ix) inside = !inside;
  }
  return inside ? -d : d;
}

const coverage = (distancePt) => Math.min(1, Math.max(0, 0.5 - distancePt * PX_PER_PT));

/** Returns RGBA pixels (black + alpha) for the 18pt template glyph at 144x144. */
export function renderTrayIcon() {
  const size = TRAY_ICON_PX;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) / PX_PER_PT;
      const py = (y + 0.5) / PX_PER_PT;
      const frameDist = Math.abs(sdRoundedRect(px, py, FRAME)) - STROKE / 2;
      const dartDist = sdPolygon(px, py, DART);
      const alpha = Math.round(Math.max(coverage(frameDist), coverage(dartDist)) * 255);
      pixels[(y * size + x) * 4 + 3] = alpha;
    }
  }
  return pixels;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

export function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = fileURLToPath(new URL('../ui/tray-icon.png', import.meta.url));
  writeFileSync(file, encodePng(TRAY_ICON_PX, TRAY_ICON_PX, renderTrayIcon()));
  process.stdout.write(`已生成 ${file}\n`);
}
