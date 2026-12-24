import { run as macControls } from './mac-extension-controls.mjs';
import { windowsControls } from './windows-extension-controls.mjs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);

// Chrome filters internal URLs supplied on its command line. Use a real local
// tab as a fallback and identify this launch by a fresh title before navigating.
export async function prepareGuide(directory) {
  const title = 'UltraGo-' + randomUUID();
  const file = join(directory, 'chrome-install.html');
  await writeFile(file, `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>body{font:16px/1.7 system-ui;margin:15vh auto;padding:24px;max-width:520px;color:#212328}
code{user-select:all;background:#edf1ff;padding:8px;border-radius:6px;font-size:20px}</style>
<strong>UltraGo · 安装扩展</strong>
<h1>打开 Chrome 扩展页</h1>
<p>若未自动跳转，请复制下方地址，粘贴到地址栏并回车。</p>
<code>chrome://extensions/</code>
<p>开启「开发者模式」，再拖入 UltraGo 或点「加载已解压的扩展程序」。</p></html>`);
  return { title, url: pathToFileURL(file).href };
}

export const macScript = `on run argv
  set expectedTitle to item 1 of argv
  set expectedURL to item 2 of argv
  repeat 60 times
    if application id "com.google.Chrome" is running then
      tell application id "com.google.Chrome"
        if (count of windows) > 0 then
          set targetTab to active tab of front window
          if title of targetTab is expectedTitle and URL of targetTab is expectedURL then
            set targetId to id of targetTab
            set URL of targetTab to "chrome://extensions/"
            return targetId
          end if
        end if
      end tell
    end if
    delay 0.2
  end repeat
end run`;

const windowsScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class GuideWindow {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
}
'@
function IsGuide {
    if ([GuideWindow]::GetForegroundWindow() -ne $handle) { return $false }
    $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
    return $window.Current.Name.StartsWith($env:UG_TITLE) -and ((Get-Process -Id $window.Current.ProcessId).Path -eq $env:UG_CHROME)
}
for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 200
    $handle = [GuideWindow]::GetForegroundWindow()
    if ($handle -eq [IntPtr]::Zero -or !(IsGuide)) { continue }
    [Windows.Forms.SendKeys]::SendWait('^l')
    Start-Sleep -Milliseconds 150
    $edit = [Windows.Automation.AutomationElement]::FocusedElement
    if (!(IsGuide) -or $edit.Current.ControlType -ne [Windows.Automation.ControlType]::Edit) { return }
    $value = $edit.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    $address = $value.Current.Value
    if ($address -ne $env:UG_URL -and $address -ne [Uri]::UnescapeDataString($env:UG_URL)) { return }
    if (!(IsGuide) -or !$edit.Current.HasKeyboardFocus -or $edit.Current.ProcessId -ne [Windows.Automation.AutomationElement]::FromHandle($handle).Current.ProcessId) { return }
    $value.SetValue('chrome://extensions/')
    if ((IsGuide) -and $edit.Current.HasKeyboardFocus -and $value.Current.Value -eq 'chrome://extensions/') {
        [Windows.Forms.SendKeys]::SendWait('{ENTER}')
        # ASSIST_CONTROLS
    }
    return
}`;

export async function navigateGuide({ title, url, assist = false }, executable, platform = process.platform, run = execute, systemRoot = process.env.SystemRoot) {
  const options = { timeout: 16000, windowsHide: true };
  if (platform === 'darwin') {
    const result = await run('/usr/bin/osascript', ['-e', macScript, title, url], options);
    const tabId = result?.stdout?.trim();
    if (!assist || !/^\d+$/.test(tabId)) return 'manual';
    const controls = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', macControls.toString(), tabId], options);
    return controls.stdout.trim();
  } else if (platform === 'win32' && systemRoot) {
    const shell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = windowsScript.replace('# ASSIST_CONTROLS', () => assist ? windowsControls : '');
    const result = await run(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      ...options, env: { ...process.env, UG_TITLE: title, UG_URL: url, UG_CHROME: executable },
    });
    return result?.stdout?.trim() === 'opened' ? 'opened' : 'manual';
  }
}
