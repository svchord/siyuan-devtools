/** 把桌面端已存在的系统窗口带到前台（Electron attach 没有主进程 BrowserWindow 句柄可用）。 */
import { execFile } from 'node:child_process';

export type WindowActivator = (title: string) => Promise<boolean>;

export interface WindowActivationDeps {
  platform?: NodeJS.Platform;
  run?: (command: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<void>;
}

const WINDOWS_ACTIVATE_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SiyuanForegroundWindow {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@
$title = $env:SYD_WINDOW_TITLE
$proc = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -eq $title } | Select-Object -First 1)
if (-not $proc) {
  $proc = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName -eq 'SiYuan' } | Select-Object -First 1)
}
if (-not $proc) { exit 2 }
$handle = $proc.MainWindowHandle
if ([SiyuanForegroundWindow]::IsIconic($handle)) { [void][SiyuanForegroundWindow]::ShowWindowAsync($handle, 9) }
[void][SiyuanForegroundWindow]::SetForegroundWindow($handle)
Start-Sleep -Milliseconds 150
if ([SiyuanForegroundWindow]::GetForegroundWindow() -ne $handle) { exit 3 }
`;

const ACTIVATION_TIMEOUT_MS = 5000;

function runCommand(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: ACTIVATION_TIMEOUT_MS, windowsHide: true, ...(env ? { env } : {}) },
      (error) => {
        if (error) reject(error);
        else resolve();
      }
    );
  });
}

/**
 * 按窗口标题激活系统窗口；Windows 找不到标题完全匹配的窗口时会回退到 SiYuan 主窗口。
 * 返回 false 表示当前平台不支持激活或窗口未找到，由调用方保留页面级聚焦行为。
 */
export async function activateDesktopWindowByTitle(
  title: string,
  deps: WindowActivationDeps = {}
): Promise<boolean> {
  const target = title.trim();
  if (!target) return false;
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? runCommand;

  try {
    if (platform === 'win32') {
      await run(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_ACTIVATE_SCRIPT],
        { ...process.env, SYD_WINDOW_TITLE: target }
      );
      return true;
    }
    if (platform === 'darwin') {
      await run('open', ['-a', 'SiYuan']);
      return true;
    }
    if (platform === 'linux') {
      try {
        await run('wmctrl', ['-a', target]);
        return true;
      } catch {
        await run('xdotool', ['search', '--name', target, 'windowactivate', '--sync']);
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}