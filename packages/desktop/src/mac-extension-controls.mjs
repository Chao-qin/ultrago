// Runs in macOS JavaScript for Automation. No page JavaScript or coordinates.
export function run([tabId]) {
  ObjC.import('Cocoa');
  ObjC.import('ApplicationServices');
  ObjC.bindFunction('AXUIElementCreateApplication', ['id', ['int']]);
  ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id*']]);
  ObjC.bindFunction('AXUIElementPerformAction', ['int', ['id', 'id']]);
  if (!$.AXIsProcessTrusted()) return 'permission';
  const chrome = Application('com.google.Chrome');
  const proc = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.google.Chrome').firstObject;
  const app = $.AXUIElementCreateApplication(proc.processIdentifier);
  function attr(element, key) {
    const ref = Ref();
    if (element && $.AXUIElementCopyAttributeValue(element, $('AX' + key), ref) === 0) return ref[0];
  }
  function get(element, key) { return ObjC.unwrap(attr(element, key)); }
  function current() {
    if (!proc.active || !chrome.running()) return false;
    const tab = chrome.windows[0].activeTab;
    return String(tab.id()) === tabId && tab.url() === 'chrome://extensions/';
  }
  function find(element, role, labels, depth) {
    const kind = get(element, 'Role');
    if (kind === role && (!labels || labels.includes(get(element, 'Title')))) return element;
    if (!depth || !['AXWindow', 'AXGroup', 'AXScrollArea', 'AXWebArea', 'AXToolbar'].includes(kind)) return;
    const children = attr(element, 'Children');
    if (children) for (let i = 0; i < children.count; i++) {
      const hit = find(children.objectAtIndex(i), role, labels, depth - 1);
      if (hit) return hit;
    }
  }
  function press(element) {
    return get(element, 'Enabled') && current() && $.AXUIElementPerformAction(element, $('AXPress')) === 0;
  }
  let toggled = false;
  for (let attempt = 0; attempt < 24; attempt++) {
    delay(0.2);
    if (!current()) continue;
    const page = find(attr(app, 'MainWindow'), 'AXWebArea', null, 14);
    if (!page || ObjC.unwrap(attr(page, 'URL').absoluteString) !== 'chrome://extensions/') continue;
    const toggle = find(page, 'AXCheckBox', ['Developer mode', '开发者模式', '開發人員模式'], 4);
    if (!toggle) continue;
    const state = get(toggle, 'Value');
    if (state === 0 && !toggled) {
      if (!press(toggle)) return 'manual';
      toggled = true;
    } else if (state === 1) {
      const load = find(page, 'AXButton', ['Load unpacked', '加载已解压的扩展程序', '載入未封裝項目'], 6);
      if (load) return press(load) ? 'opened' : 'manual';
    }
  }
  return 'manual';
}
