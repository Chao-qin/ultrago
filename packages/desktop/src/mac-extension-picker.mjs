import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

// Match the Chrome-owned open panel by its title or message. Other file dialogs and Chrome
// windows are ignored even while Chrome is in the foreground.
const script = `on run argv
  set folderPath to item 1 of argv
  set pickerLabels to {"Select the extension directory.", "Select the extension directory", "Load unpacked extension", "加载已解压的扩展程序", "选择扩展程序目录。", "选择扩展程序目录", "選取擴充功能目錄。", "選取擴充功能目錄"}
  set deadline to (current date) + 25
  tell application "System Events"
    if not UI elements enabled then error "Accessibility permission required" number 1001
    repeat while (current date) < deadline
      tell (first application process whose bundle identifier is "com.google.Chrome")
        if frontmost and (exists window 1) then
          set chromeWindow to window 1
          set candidates to sheets of chromeWindow
          if subrole of chromeWindow is "AXDialog" then set end of candidates to chromeWindow
          repeat with candidate in candidates
            set isExtensionPicker to (name of candidate) is in pickerLabels
            if not isExtensionPicker then
              set labels to static texts of candidate
              if exists splitter group 1 of candidate then set labels to labels & (static texts of splitter group 1 of candidate)
              repeat with labelElement in labels
                if (value of labelElement) is in pickerLabels then set isExtensionPicker to true
              end repeat
            end if
            if isExtensionPicker and frontmost then
              keystroke "g" using {command down, shift down}
              repeat 12 times
                delay 0.1
                if not frontmost then return "manual"
                set targetSheets to sheets of candidate
                if (count of targetSheets) > 0 then
                  set goPanel to last item of targetSheets
                  if (count of text fields of goPanel) > 0 then
                    set pathField to text field 1 of goPanel
                    if focused of pathField then
                      set value of attribute "AXValue" of pathField to folderPath
                      if frontmost and (focused of pathField) and (value of attribute "AXValue" of pathField) is folderPath then
                        key code 36
                        return "positioned"
                      end if
                    end if
                  end if
                end if
              end repeat
              return "manual"
            end if
          end repeat
        end if
      end tell
      delay 0.25
    end repeat
  end tell
  return "manual"
end run`;

export async function positionMacExtensionPicker(folder, run = execute) {
  try {
    const { stdout } = await run('/usr/bin/osascript', ['-e', script, folder], { timeout: 35_000 });
    return stdout.trim() === 'positioned' ? 'positioned' : 'manual';
  } catch (error) {
    const detail = error.stderr ?? '';
    if (/\((-1743|-25211|1001)\)|assistive access|Accessibility permission/i.test(detail)) return 'permission';
    return 'manual';
  }
}
