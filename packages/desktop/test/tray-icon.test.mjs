import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { createTrayImage, trayIconPath } from '../src/tray-icon.mjs';
import { TRAY_ICON_PX, encodePng, renderTrayIcon } from '../scripts/generate-tray-icon.mjs';

function fakeNativeImage({ empty = false } = {}) {
  const events = [];
  let loaded;
  const node = (path) => ({
    path,
    empty,
    template: false,
    representations: [],
    resizedTo: undefined,
    isEmpty() { return this.empty; },
    resize(size) {
      events.push({ kind: 'resize', width: size.width, height: size.height, quality: size.quality });
      const child = node(path);
      child.resizedTo = size;
      return child;
    },
    addRepresentation(representation) {
      this.representations.push(representation);
      events.push({ kind: 'addRepresentation', scaleFactor: representation.scaleFactor, buffer: String(representation.buffer) });
    },
    setTemplateImage(value) {
      this.template = value;
      events.push({ kind: 'setTemplateImage', value });
    },
    toPNG() { return Buffer.from(`png-${this.resizedTo.width}`); },
  });
  return {
    events,
    get path() { return loaded; },
    createFromPath(path) { loaded = path; return node(path); },
  };
}

test('macOS menu bar uses the monochrome template glyph, not the colour app tile', () => {
  const nativeImage = fakeNativeImage();
  const image = createTrayImage(nativeImage, { mac: true, packaged: true, resourcesPath: '/Applications/UltraGo.app/Contents/Resources' });
  assert.equal(nativeImage.path, fileURLToPath(new URL('../ui/tray-icon.png', import.meta.url)));
  assert.equal(image.template, true, '彩色图标在菜单栏里不会被系统染色，必须标成 template');
  assert.deepEqual(nativeImage.events.filter((event) => event.kind === 'resize'), [
    { kind: 'resize', width: 18, height: 18, quality: 'best' },
    { kind: 'resize', width: 36, height: 36, quality: 'best' },
  ]);
  assert.deepEqual(image.representations.map((representation) => ({ scaleFactor: representation.scaleFactor, buffer: String(representation.buffer) })), [{ scaleFactor: 2, buffer: 'png-36' }]);
});

test('Windows/Linux trays keep the colour app icon in dev and packaged builds', () => {
  for (const [packaged, expected] of [
    [false, fileURLToPath(new URL('../ui/app-icon.png', import.meta.url))],
    [true, join('/res', 'branding/app-icon.png')],
  ]) {
    const nativeImage = fakeNativeImage();
    const image = createTrayImage(nativeImage, { mac: false, packaged, resourcesPath: '/res' });
    assert.equal(nativeImage.path, expected);
    assert.equal(image.template, false);
    assert.equal(nativeImage.events.some((event) => event.kind === 'setTemplateImage'), false);
    assert.equal(image.representations[0].scaleFactor, 2);
  }
});

test('an unreadable tray icon fails loudly instead of leaving an empty tray', () => {
  const nativeImage = fakeNativeImage({ empty: true });
  assert.throws(() => createTrayImage(nativeImage, { mac: true, packaged: false, resourcesPath: '' }), /托盘图标无法读取/);
  assert.equal(trayIconPath({ mac: true, packaged: false, resourcesPath: '' }).endsWith('/ui/tray-icon.png'), true);
});

function decodeRgbaPng(file) {
  return decodePngBytes(readFileSync(file));
}

function decodePngBytes(png) {
  let offset = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, 'tray PNG 应为 8-bit');
      assert.equal(data[9], 6, 'tray PNG 应为 RGBA');
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const pixels = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? pixels[y * stride + x - 4] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = x >= 4 && y > 0 ? pixels[(y - 1) * stride + x - 4] : 0;
      const value = filter === 0 ? line[x]
        : filter === 1 ? line[x] + left
        : filter === 2 ? line[x] + up
        : filter === 3 ? line[x] + ((left + up) >> 1)
        : line[x] + paeth(left, up, upLeft);
      pixels[y * stride + x] = value & 0xff;
    }
  }
  return { width, height, pixels };
}

function inkBounds(width, height, pixels) {
  let top = height, bottom = -1, left = width, right = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixels[(y * width + x) * 4 + 3] > 32) {
        if (y < top) top = y;
        if (y > bottom) bottom = y;
        if (x < left) left = x;
        if (x > right) right = x;
      }
    }
  }
  return { top, bottom, left, right, width: right - left + 1, height: bottom - top + 1 };
}

test('macOS tray asset is square, 16pt of ink in an 18pt canvas, centred with equal margins', () => {
  const file = fileURLToPath(new URL('../ui/tray-icon.png', import.meta.url));
  const { width, height, pixels } = decodeRgbaPng(file);
  assert.equal(width, height, '画布必须为正方形 18x18pt，非方形会让字形在菜单栏里被拉扁或显宽');
  assert.equal(width, TRAY_ICON_PX, '画布需为 18pt × 8 的 144px 母版');
  const ink = inkBounds(width, height, pixels);
  const expected = width * 16 / 18;
  assert.ok(Math.abs(ink.width - expected) <= 1, `字形宽度应占 16/18 画布（实际 ${ink.width}/${width}）`);
  assert.ok(Math.abs(ink.height - expected) <= 1, `字形高度应占 16/18 画布，与系统状态图标等高（实际 ${ink.height}/${height}）`);
  assert.ok(Math.abs(ink.left - (width - 1 - ink.right)) <= 1, '字形需水平居中');
  assert.ok(Math.abs(ink.top - (height - 1 - ink.bottom)) <= 1, '字形需垂直居中');
  for (let i = 0; i < width * height; i++) {
    if (pixels[i * 4 + 3] === 0) continue;
    assert.deepEqual([pixels[i * 4], pixels[i * 4 + 1], pixels[i * 4 + 2]], [0, 0, 0], '模板图只用 alpha 成形，RGB 必须为纯黑');
  }
});

test('committed macOS tray PNG matches scripts/generate-tray-icon.mjs', () => {
  const file = fileURLToPath(new URL('../ui/tray-icon.png', import.meta.url));
  const committed = decodeRgbaPng(file);
  const fresh = decodePngBytes(encodePng(TRAY_ICON_PX, TRAY_ICON_PX, renderTrayIcon()));
  assert.equal(committed.width, TRAY_ICON_PX);
  assert.equal(committed.height, TRAY_ICON_PX);
  assert.deepEqual(committed.pixels, fresh.pixels, 'ui/tray-icon.png 与生成器不一致：请运行 node scripts/generate-tray-icon.mjs');
});
