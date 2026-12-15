import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * macOS menu bar icons are template images: a monochrome glyph with transparency
 * that the system tints to match the menu bar. The full-colour app tile shows up
 * as a stray purple square among the system's white status glyphs, so macOS gets
 * a dedicated template PNG. Windows/Linux system trays show colour icons and keep
 * the app icon.
 */
export function trayIconPath({ mac, packaged, resourcesPath, moduleUrl = import.meta.url }) {
  if (mac) return fileURLToPath(new URL('../ui/tray-icon.png', moduleUrl));
  return packaged
    ? join(resourcesPath, 'branding/app-icon.png')
    : fileURLToPath(new URL('../ui/app-icon.png', moduleUrl));
}

export function createTrayImage(nativeImage, options) {
  const source = nativeImage.createFromPath(trayIconPath(options));
  if (source.isEmpty()) throw new Error('托盘图标无法读取');
  const small = source.resize({ width: 16, height: 16, quality: 'best' });
  small.addRepresentation({ scaleFactor: 2, buffer: source.resize({ width: 32, height: 32, quality: 'best' }).toPNG() });
  if (options.mac) small.setTemplateImage(true);
  return small;
}
