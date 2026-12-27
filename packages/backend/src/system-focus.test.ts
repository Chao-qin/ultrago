import { test } from "node:test";
import assert from "node:assert/strict";
import { RpcMethod, type BrowserTarget } from "@bcp/shared";
import { BrowserDispatcher } from "./browser-dispatcher.js";
import {
  createSystemFocus,
  wantsSystemFocusRestore,
  type ForegroundApp,
  type RunSystemCommand,
  type SystemFocusController,
} from "./system-focus.js";

test("wantsSystemFocusRestore：默认关闭，显式开关与 focused 优先", () => {
  assert.equal(wantsSystemFocusRestore({}), false, "未传任何 focus 参数不能偷偷启用原生进程");
  assert.equal(wantsSystemFocusRestore({ restoreFocus: true }), true);
  assert.equal(wantsSystemFocusRestore({ restoreFocus: false }), false);
  assert.equal(wantsSystemFocusRestore({ focused: true, restoreFocus: true }), false);
  assert.equal(wantsSystemFocusRestore({ restoreFocus: true, restoreSystemFocus: false }), false);
  assert.equal(wantsSystemFocusRestore({ restoreFocus: false, restoreSystemFocus: true }), true);
  assert.equal(wantsSystemFocusRestore({ restoreSystemFocus: true }), true);
  assert.equal(wantsSystemFocusRestore({ focused: true, restoreSystemFocus: true }), false);
});

test("createSystemFocus：macOS 用固定 JXA 读取并恢复 frontmost App", async () => {
  const calls: Array<{ file: string; args: string[] }> = [];
  const run: RunSystemCommand = async (file, args) => {
    calls.push({ file, args });
    if (calls.length === 1) return { stdout: '{"pid":4242}\n' };
    return { stdout: "" };
  };
  const focus = createSystemFocus({ platform: "darwin", run });
  const token = await focus.capture();
  assert.deepEqual(token, { platform: "darwin", id: "4242" });
  assert.equal(calls[0]!.file, "/usr/bin/osascript");
  assert.deepEqual(calls[0]!.args.slice(0, 2), ["-l", "JavaScript"]);
  assert.match(calls[0]!.args[3]!, /frontmostApplication/);

  assert.equal(await focus.restore(token), true);
  assert.equal(calls[1]!.file, "/usr/bin/osascript");
  assert.match(calls[1]!.args[3]!, /runningApplicationWithProcessIdentifier\(4242\)/);
  assert.match(calls[1]!.args[3]!, /if \(!app\.activateWithOptions\(/);
  assert.equal(await focus.restore({ platform: "darwin", id: "1; rm -rf /" }), false, "非数字 id 不得拼进脚本");
  assert.equal(calls.length, 2, "非法 token 不应执行命令");
});

test("createSystemFocus：macOS 命令失败或输出异常都静默降级", async () => {
  const failRun: RunSystemCommand = async () => {
    throw new Error("osascript denied");
  };
  const focus = createSystemFocus({ platform: "darwin", run: failRun });
  assert.equal(await focus.capture(), null);
  assert.equal(await focus.restore({ platform: "darwin", id: "4242" }), false);

  const badOutput = createSystemFocus({ platform: "darwin", run: async () => ({ stdout: "not-json" }) });
  assert.equal(await badOutput.capture(), null);
});

test("createSystemFocus：Windows 通过 PowerShell 捕获 HWND 并尽力恢复", async () => {
  const calls: Array<{ file: string; args: string[] }> = [];
  const run: RunSystemCommand = async (file, args) => {
    calls.push({ file, args });
    return calls.length === 1 ? { stdout: "123456\r\n" } : { stdout: "" };
  };
  const focus = createSystemFocus({ platform: "win32", run });
  const token = await focus.capture();
  assert.deepEqual(token, { platform: "win32", id: "123456" });
  assert.equal(calls[0]!.file, "powershell.exe");
  assert.ok(calls[0]!.args.includes("-NoProfile"));
  assert.match(calls[0]!.args.at(-1)!, /GetForegroundWindow/);

  assert.equal(await focus.restore(token), true);
  assert.equal(calls[1]!.file, "powershell.exe");
  assert.match(calls[1]!.args.at(-1)!, /SetForegroundWindow/);
  assert.match(calls[1]!.args.at(-1)!, /AttachThreadInput/);
  assert.match(calls[1]!.args.at(-1)!, /ShowWindowAsync/);
  assert.match(calls[1]!.args.at(-1)!, /\[IntPtr\]123456/);
});

test("createSystemFocus：Windows 不可用/被前台锁拒绝时不影响调用方", async () => {
  let n = 0;
  const run: RunSystemCommand = async () => {
    n++;
    if (n === 1) return { stdout: "0\r\n" };
    throw new Error("SetForegroundWindow refused");
  };
  const focus = createSystemFocus({ platform: "win32", run });
  assert.equal(await focus.capture(), null, "HWND 0 视为无效前台");
  assert.equal(await focus.restore({ platform: "win32", id: "123456" }), false);
});

test("createSystemFocus：Linux 使用 xdotool，未安装则降级", async () => {
  const calls: string[] = [];
  const focus = createSystemFocus({
    platform: "linux",
    run: async (file) => {
      calls.push(file);
      return { stdout: "98765\n" };
    },
  });
  const token = await focus.capture();
  assert.deepEqual(token, { platform: "linux", id: "98765" });
  assert.equal(await focus.restore(token), true);
  assert.deepEqual(calls, ["xdotool", "xdotool"]);

  const missing = createSystemFocus({
    platform: "linux",
    run: async () => {
      throw new Error("spawn xdotool ENOENT");
    },
  });
  assert.equal(await missing.capture(), null);
  assert.equal(await missing.restore({ platform: "linux", id: "98765" }), false);
});

test("createSystemFocus：完全不支持的平台直接 no-op", async () => {
  let called = 0;
  const focus = createSystemFocus({
    platform: "freebsd",
    run: async () => {
      called++;
      return { stdout: "1" };
    },
  });
  assert.equal(await focus.capture(), null);
  assert.equal(await focus.restore({ platform: "freebsd", id: "1" }), false);
  assert.equal(called, 0);
});

const target: BrowserTarget = { kind: "chrome", instanceId: "chrome-a" };

function makeDispatcher(focus: SystemFocusController, opts: {
  result?: unknown;
  fail?: Error;
  failSwitch?: boolean;
  log?: string[];
  listing?: unknown;
} = {}) {
  const ws = {
    async callBrowser(method: RpcMethod, params: Record<string, unknown>) {
      if (method === RpcMethod.ListWindows) {
        opts.log?.push("list");
        return opts.listing ?? { windows: [], focusedWindowId: null };
      }
      if (method === RpcMethod.SwitchTab) {
        opts.log?.push(`switch:${String(params.tabId)}`);
        if (opts.failSwitch) throw new Error("switch failed");
        return { tabId: params.tabId, windowId: 10 };
      }
      opts.log?.push("call");
      if (opts.fail) throw opts.fail;
      return opts.result ?? { windowId: 1, tabId: 2, url: String(params.url ?? "") };
    },
  };
  const dispatcher = new BrowserDispatcher(ws as never, {} as never, focus);
  dispatcher.ensureReady = async () => ({ ok: true }) as never;
  return dispatcher;
}

test("BrowserDispatcher：NewWindow 前后恢复 OS 前台，保留原结果，支持不支持平台降级", async () => {
  const log: string[] = [];
  const captured: ForegroundApp = { platform: "darwin", id: "99" };
  const focus: SystemFocusController = {
    async capture() {
      log.push("capture");
      return captured;
    },
    async restore(app) {
      log.push(`restore:${app?.id ?? "none"}`);
      return false; // 平台不支持/恢复失败
    },
  };
  const d = makeDispatcher(focus, { log, result: { windowId: 7, tabId: 8, url: "https://x" } });
  const result = await d.dispatch(target, RpcMethod.NewWindow, { url: "https://x", restoreSystemFocus: true });
  assert.deepEqual(result, { windowId: 7, tabId: 8, url: "https://x" });
  assert.deepEqual(log, ["capture", "list", "call", "restore:99"]);
});

test("BrowserDispatcher：原本在 Chrome 里时恢复原来的 Chrome 窗口，而不是新任务窗口", async () => {
  const log: string[] = [];
  const focus: SystemFocusController = {
    async capture() {
      log.push("capture");
      return { platform: "darwin", id: "99" };
    },
    async restore() {
      log.push("restore");
      return true;
    },
  };
  const d = makeDispatcher(focus, {
    log,
    listing: {
      windows: [
        { windowId: 10, activeTabId: 101, tabs: [] },
        { windowId: 11, activeTabId: 111, tabs: [] },
      ],
      focusedWindowId: 10,
    },
    result: { windowId: 12, tabId: 121, url: "https://x" },
  });
  assert.deepEqual(
    await d.dispatch(target, RpcMethod.NewWindow, { url: "https://x", restoreFocus: true }),
    { windowId: 12, tabId: 121, url: "https://x" },
  );
  assert.deepEqual(log, ["capture", "list", "call", "switch:101", "restore"]);

  // 切回原窗口失败也不能改写 NewWindow 的结果
  const fallbackLog: string[] = [];
  const fallbackFocus: SystemFocusController = {
    async capture() { fallbackLog.push("capture"); return { platform: "darwin", id: "99" }; },
    async restore() { fallbackLog.push("restore"); return true; },
  };
  const fallback = makeDispatcher(fallbackFocus, { log: fallbackLog, listing: {
    windows: [{ windowId: 10, activeTabId: 101, tabs: [] }], focusedWindowId: 10,
  }, failSwitch: true, result: { windowId: 12, tabId: 121, url: "https://x" } });
  assert.deepEqual(
    await fallback.dispatch(target, RpcMethod.NewWindow, { url: "https://x", restoreSystemFocus: true }),
    { windowId: 12, tabId: 121, url: "https://x" },
  );
  assert.deepEqual(fallbackLog, ["capture", "list", "call", "switch:101", "restore"]);
});

test("BrowserDispatcher：原生恢复异常或浏览器失败都不得吞掉/改写流程结果", async () => {
  const focus: SystemFocusController = {
    async capture() {
      throw new Error("capture exploded");
    },
    async restore() {
      throw new Error("restore exploded");
    },
  };
  const ok = makeDispatcher(focus, { result: { windowId: 1, tabId: 2, url: "https://x" } });
  assert.deepEqual(
    await ok.dispatch(target, RpcMethod.NewWindow, { url: "https://x", restoreFocus: true }),
    { windowId: 1, tabId: 2, url: "https://x" },
  );

  const boom = new Error("newWindow failed");
  const log: string[] = [];
  const traced = makeDispatcher({
    async capture() {
      log.push("capture");
      return { platform: "darwin", id: "1" };
    },
    async restore() {
      log.push("restore");
      throw new Error("restore exploded");
    },
  }, { fail: boom, log });
  await assert.rejects(() => traced.dispatch(target, RpcMethod.NewWindow, { url: "https://x", restoreFocus: true }), (e) => e === boom);
  assert.deepEqual(log, ["capture", "list", "call", "restore"]);
});

test("BrowserDispatcher：focused:true/restoreSystemFocus:false 不碰系统前台，非 NewWindow 不触发", async () => {
  const log: string[] = [];
  const focus: SystemFocusController = {
    async capture() {
      log.push("capture");
      return { platform: "darwin", id: "1" };
    },
    async restore() {
      log.push("restore");
      return true;
    },
  };
  const d = makeDispatcher(focus, { log });
  await d.dispatch(target, RpcMethod.NewWindow, { url: "https://x", focused: true });
  await d.dispatch(target, RpcMethod.NewWindow, { url: "https://x", restoreFocus: true, restoreSystemFocus: false });
  await d.dispatch(target, RpcMethod.NewWindow, { url: "https://x", restoreFocus: false });
  await d.dispatch(target, RpcMethod.NewWindow, { url: "https://x" });
  await d.dispatch(target, RpcMethod.PageState, { tabId: 2 });
  assert.equal(log.includes("capture"), false);
  assert.equal(log.filter((entry) => entry === "call").length, 5);
});
