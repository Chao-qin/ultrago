// Included only in a user-requested assisted installation, in the same process
// that identified the local guide and navigated its Chrome window.
export const windowsControls = String.raw`
function IsExtensionPage {
    if ([GuideWindow]::GetForegroundWindow() -ne $handle) { return $false }
    if ((Get-Process -Id $window.Current.ProcessId).Path -ne $env:UG_CHROME) { return $false }
    return $value.Current.Value -in @('chrome://extensions/', 'chrome://extensions')
}
function FindControl($names, $types) {
    foreach ($name in $names) {
        $match = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $name)
        foreach ($item in $document.FindAll([Windows.Automation.TreeScope]::Descendants, $match)) {
            if ($item.Current.ControlType.ProgrammaticName -in $types -and !$item.Current.IsOffscreen -and $item.Current.IsEnabled) { return $item }
        }
    }
}
$window = [Windows.Automation.AutomationElement]::FromHandle($handle)
$byDoc = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Document)
$toggled = $false
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    Start-Sleep -Milliseconds 200
    if (!(IsExtensionPage)) { return }
    $document = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $byDoc)
    if (!$document -or $document.Current.Name -notin @('Extensions', '扩展程序', '擴充功能')) { continue }
    $toggle = FindControl @('Developer mode','开发者模式','開發人員模式') @('ControlType.CheckBox','ControlType.Button')
    if (!$toggle) { continue }
    $pattern = $toggle.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    if ($pattern.Current.ToggleState -eq [Windows.Automation.ToggleState]::Off -and !$toggled -and (IsExtensionPage)) {
        $pattern.Toggle()
        $toggled = $true
        continue
    }
    if ($pattern.Current.ToggleState -ne [Windows.Automation.ToggleState]::On) { continue }
    $load = FindControl @('Load unpacked','加载已解压的扩展程序','載入未封裝項目') @('ControlType.Button')
    if ($load -and (IsExtensionPage)) {
        $load.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
        Write-Output 'opened'
        return
    }
}
`;
