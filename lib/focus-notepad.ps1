# 把目标程序主窗口恢复到前台（单实例模式下新文件可能在后台窗口打开，需要主动激活）
# 用法: focus-notepad.ps1 -ProcNames notepad++  或  -ProcNames wps,et,wpp,notepad++
param([string[]]$ProcNames = @('notepad++'))
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class Win32Focus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
}
'@
$p = Get-Process -Name $ProcNames -ErrorAction SilentlyContinue |
     Where-Object { $_.MainWindowHandle -ne 0 } |
     Select-Object -First 1
if ($p) {
  [Win32Focus]::ShowWindow($p.MainWindowHandle, 9) | Out-Null   # SW_RESTORE
  [Win32Focus]::BringWindowToTop($p.MainWindowHandle) | Out-Null
  [Win32Focus]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
}
