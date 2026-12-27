/**
 * Best-effort OS foreground restoration around browser window creation.
 *
 * Chrome extension APIs can only restore focus to another Chrome window
 * (`chrome.windows.update({focused:true})`). When the user is in a different
 * application, creating a browser window can activate the browser at OS level
 * and the extension has no API to hand focus back. This module snapshots the
 * current frontmost application with a fixed, platform-native command and
 * restores it after the window is created.
 *
 * Every failure is a silent no-op: unsupported platforms, missing helpers,
 * permission denials, timeouts and disappearing applications must never break
 * the browser action that called us.
 */
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const COMMAND_TIMEOUT_MS = 1_500;

export interface SystemFocusExecOptions {
  timeout: number;
  windowsHide: boolean;
  maxBuffer: number;
}

export type RunSystemCommand = (
  file: string,
  args: string[],
  options: SystemFocusExecOptions,
) => Promise<{ stdout: string; stderr?: string }>;

export interface SystemFocusDeps {
  platform?: NodeJS.Platform;
  run?: RunSystemCommand;
}

export interface ForegroundApp {
  platform: string;
  id: string;
}

export interface SystemFocusController {
  capture(): Promise<ForegroundApp | null>;
  restore(app: ForegroundApp | null): Promise<boolean>;
}

const defaultRun: RunSystemCommand = async (file, args, options) => {
  const result = await execFile(file, args, options);
  return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
};

/** Whether a NewWindow call should attempt to restore the previous OS app.
 * Explicit `restoreSystemFocus` wins; otherwise follow `restoreFocus` only
 * when it is explicitly enabled. Omitting both keeps the existing `new_window`
 * behavior (no native process is spawned). A window explicitly requested in
 * front (`focused:true`) is never pushed back. */
export function wantsSystemFocusRestore(params: {
  focused?: unknown;
  restoreFocus?: unknown;
  restoreSystemFocus?: unknown;
}): boolean {
  if (params.focused === true) return false;
  if (params.restoreSystemFocus === false) return false;
  if (params.restoreSystemFocus === true) return true;
  return params.restoreFocus === true;
}

const MAC_CAPTURE_SCRIPT = [
  'ObjC.import("AppKit");',
  "const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;",
  'if (!app) throw new Error("no frontmost application");',
  "const pid = Number(app.processIdentifier);",
  'if (!Number.isInteger(pid) || pid <= 0) throw new Error("invalid frontmost pid");',
  "JSON.stringify({ pid });",
].join(" ");

const WIN_CAPTURE_SCRIPT = [
  "$ErrorActionPreference = 'Stop';",
  "Add-Type @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class BcpWin32Focus {",
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);',
  "}",
  "'@;",
  "$h = [BcpWin32Focus]::GetForegroundWindow();",
  "if ($h -eq [IntPtr]::Zero) { exit 2 };",
  "[uint32]$procId = 0;",
  "[void][BcpWin32Focus]::GetWindowThreadProcessId($h, [ref]$procId);",
  "Write-Output $h.ToInt64();",
].join("\n");

function winRestoreScript(hwnd: string): string {
  return [
    "$ErrorActionPreference = 'Stop';",
    "Add-Type @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class BcpWin32Focus {",
    '  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);',
    '  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);',
    '  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
    "  public static bool Restore(IntPtr hwnd) {",
    "    if (!IsWindow(hwnd)) return false;",
    "    if (IsIconic(hwnd)) ShowWindowAsync(hwnd, 9);",
    "    IntPtr foreground = GetForegroundWindow();",
    "    uint foregroundThread = 0;",
    "    uint foregroundPid = 0;",
    "    if (foreground != IntPtr.Zero) foregroundThread = GetWindowThreadProcessId(foreground, out foregroundPid);",
    "    uint currentThread = GetCurrentThreadId();",
    "    bool attached = foregroundThread != 0 && foregroundThread != currentThread && AttachThreadInput(currentThread, foregroundThread, true);",
    "    try {",
    "      BringWindowToTop(hwnd);",
    "      ShowWindowAsync(hwnd, 5);",
    "      return SetForegroundWindow(hwnd);",
    "    } finally {",
    "      if (attached) AttachThreadInput(currentThread, foregroundThread, false);",
    "    }",
    "  }",
    "}",
    "'@;",
    `$h = [IntPtr]${hwnd};`,
    "if (-not [BcpWin32Focus]::IsWindow($h)) { exit 3 };",
    "if (-not [BcpWin32Focus]::Restore($h)) { exit 4 };",
  ].join("\n");
}

const runOptions: SystemFocusExecOptions = {
  timeout: COMMAND_TIMEOUT_MS,
  windowsHide: true,
  maxBuffer: 64 * 1024,
};

export function createSystemFocus(deps: SystemFocusDeps = {}): SystemFocusController {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? defaultRun;
  // PowerShell startup + Add-Type compilation is slower than osascript/xdotool.
  const options: SystemFocusExecOptions = {
    ...runOptions,
    timeout: platform === "win32" ? 3_000 : COMMAND_TIMEOUT_MS,
  };

  return {
    async capture() {
      try {
        if (platform === "darwin") {
          const { stdout } = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_CAPTURE_SCRIPT], options);
          const parsed = JSON.parse(stdout.trim()) as { pid?: unknown };
          return typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0
            ? { platform, id: String(parsed.pid) }
            : null;
        }
        if (platform === "win32") {
          const { stdout } = await run(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WIN_CAPTURE_SCRIPT],
            options,
          );
          const id = stdout.trim().split(/\s+/).pop() ?? "";
          return /^\d+$/.test(id) && id !== "0" ? { platform, id } : null;
        }
        if (platform === "linux") {
          const { stdout } = await run("xdotool", ["getactivewindow"], options);
          const id = stdout.trim();
          return /^\d+$/.test(id) && id !== "0" ? { platform, id } : null;
        }
      } catch {
        /* unsupported / missing helper / permission denied — degrade silently */
      }
      return null;
    },

    async restore(app) {
      if (!app || app.platform !== platform) return false;
      try {
        if (platform === "darwin") {
          if (!/^\d+$/.test(app.id)) return false;
          const script = [
            'ObjC.import("AppKit");',
            `const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${app.id});`,
            'if (!app) throw new Error("previous application is no longer running");',
            "if (!app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps)) {",
            '  throw new Error("failed to activate previous application");',
            "}",
          ].join(" ");
          await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], options);
          return true;
        }
        if (platform === "win32") {
          if (!/^\d+$/.test(app.id)) return false;
          await run(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", winRestoreScript(app.id)],
            options,
          );
          return true;
        }
        if (platform === "linux") {
          if (!/^\d+$/.test(app.id)) return false;
          await run("xdotool", ["windowactivate", "--sync", app.id], options);
          return true;
        }
      } catch {
        /* restore is best-effort: the browser action already succeeded */
      }
      return false;
    },
  };
}
