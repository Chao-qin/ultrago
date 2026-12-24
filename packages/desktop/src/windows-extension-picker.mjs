import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class UltraGoForeground {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
}
'@
$labels = @('Select the extension directory.', 'Select the extension directory', '选择扩展程序目录。', '选择扩展程序目录', '選取擴充功能目錄。', '選取擴充功能目錄')
$deadline = [DateTime]::UtcNow.AddSeconds(25)
while ([DateTime]::UtcNow -lt $deadline) {
    $handle = [UltraGoForeground]::GetForegroundWindow()
    if ($handle -ne [IntPtr]::Zero) {
        try {
            $dialog = [Windows.Automation.AutomationElement]::FromHandle($handle)
            if ($dialog.Current.ClassName -eq '#32770' -and $labels -ccontains $dialog.Current.Name) {
                $owner = Get-Process -Id $dialog.Current.ProcessId
                if ($owner.Path -eq $env:ULTRAGO_PICKER_CHROME) {
                    $byId = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty, '1148')
                    $folderControl = $dialog.FindFirst([Windows.Automation.TreeScope]::Descendants, $byId)
                    if ($folderControl) {
                        $byType = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Edit)
                        $field = $folderControl
                        if ($field.Current.ControlType -ne [Windows.Automation.ControlType]::Edit) {
                            $field = $field.FindFirst([Windows.Automation.TreeScope]::Descendants, $byType)
                        }
                        $pattern = $null
                        if ($field -and $field.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) -and -not $pattern.Current.IsReadOnly -and [UltraGoForeground]::GetForegroundWindow() -eq $handle) {
                            $pattern.SetValue($env:ULTRAGO_PICKER_FOLDER)
                            if ($pattern.Current.Value -ceq $env:ULTRAGO_PICKER_FOLDER) {
                                Write-Output 'positioned'
                                exit 0
                            }
                        }
                    }
                }
            }
        } catch [Windows.Automation.ElementNotAvailableException] {
            # The user closed the window while it was being inspected.
        }
    }
    Start-Sleep -Milliseconds 250
}
Write-Output 'manual'
`;

export async function positionWindowsExtensionPicker(folder, chrome, systemRoot, run = execute) {
  if (!systemRoot) return 'manual';
  const powershell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = Buffer.from(script, 'utf16le').toString('base64');
  try {
    const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
      env: { ...process.env, ULTRAGO_PICKER_FOLDER: folder, ULTRAGO_PICKER_CHROME: chrome },
      windowsHide: true,
      timeout: 35_000,
    });
    return stdout.trim() === 'positioned' ? 'positioned' : 'manual';
  } catch {
    return 'manual';
  }
}
