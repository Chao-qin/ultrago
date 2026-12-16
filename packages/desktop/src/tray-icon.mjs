import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** macOS 菜单栏图标逻辑尺寸（pt）：高度撑满 16pt 图标位，宽度按字形宽高比取 20pt。 */
const MAC_TRAY_SIZE = { width: 20, height: 16 };
const OTHER_TRAY_SIZE = { width: 16, height: 16 };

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
  const size = options.mac ? MAC_TRAY_SIZE : OTHER_TRAY_SIZE;
  const small = source.resize({ ...size, quality: 'best' });
  small.addRepresentation({ scaleFactor: 2, buffer: source.resize({ width: size.width * 2, height: size.height * 2, quality: 'best' }).toPNG() });
  if (options.mac) small.setTemplateImage(true);
  return small;
}
