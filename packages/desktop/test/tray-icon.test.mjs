import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { createTrayImage, trayIconPath } from '../src/tray-icon.mjs';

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
    { kind: 'resize', width: 20, height: 16, quality: 'best' },
    { kind: 'resize', width: 40, height: 32, quality: 'best' },
  ]);
  assert.deepEqual(image.representations.map((representation) => ({ scaleFactor: representation.scaleFactor, buffer: String(representation.buffer) })), [{ scaleFactor: 2, buffer: 'png-40' }]);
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
  const png = readFileSync(file);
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

test('macOS tray asset is drawn at 20:16 pt with the glyph filling the height', () => {
  const file = fileURLToPath(new URL('../ui/tray-icon.png', import.meta.url));
  const { width, height, pixels } = decodeRgbaPng(file);
  assert.equal(width * 16, height * 20, '画布需为 20:16，与 createTrayImage 的 20x16pt 目标一致');
  let top = height, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixels[(y * width + x) * 4 + 3] > 32) {
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
  }
  const inkHeight = bottom - top + 1;
  assert.ok(inkHeight / height > 0.9, `字形必须撑满画布高度，否则在菜单栏里比旁边的系统图标小一圈（实际 ${inkHeight}/${height}）`);
});
