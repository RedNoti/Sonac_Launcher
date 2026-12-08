param([Parameter(Mandatory=$true)][string]$Executable, [ValidateSet('Create','Maintain','Remove')][string]$Mode='Maintain')
$ErrorActionPreference='Stop'
$registry='HKCU:\Software\Sonac\Launcher'
$desktop=[Environment]::GetFolderPath('DesktopDirectory')
$link=if ($desktop) { Join-Path $desktop 'sonac launcher.lnk' } else { $null }
$shell=New-Object -ComObject WScript.Shell
$changed=[Collections.Generic.List[string]]::new()
function Update-LauncherLink([string]$file,[bool]$create=$false) {
  if (-not $file -or (-not $create -and -not (Test-Path -LiteralPath $file))) { return }
  $shortcut=$shell.CreateShortcut($file)
  if (-not $create -and $shortcut.TargetPath -ine $Executable) { return }
  if ($shortcut.TargetPath -ieq $Executable -and $shortcut.IconLocation -ieq ($icon+',0')) { return }
  $shortcut.TargetPath=$Executable
  $shortcut.WorkingDirectory=Split-Path -Parent $Executable
  $shortcut.IconLocation=$icon+',0'
  $shortcut.Description='sonac launcher'
  $shortcut.Save()
  $changed.Add($file)
}
try {
  if ($Mode -eq 'Remove') {
    if ($link -and (Test-Path -LiteralPath $link)) {
      $shortcut=$shell.CreateShortcut($link)
      if ($shortcut.TargetPath -ieq $Executable) { Remove-Item -LiteralPath $link -Force }
    }
    Remove-ItemProperty -LiteralPath $registry -Name DesktopShortcut -ErrorAction SilentlyContinue
    exit 0
  }
  if (-not (Test-Path -LiteralPath $Executable -PathType Leaf)) { throw 'Installed launcher executable was not found.' }
  $iconDirectory=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'SonacLauncher\Assets'
  [void][IO.Directory]::CreateDirectory($iconDirectory)
  $icon=Join-Path $iconDirectory 'launcher.ico'
  $source=Join-Path (Split-Path -Parent $Executable) 'SonacLauncher.ico'
  $bytes=[IO.File]::ReadAllBytes($source)
  $same=$false
  if ([IO.File]::Exists($icon)) { $same=[Convert]::ToBase64String([IO.File]::ReadAllBytes($icon)) -ceq [Convert]::ToBase64String($bytes) }
  if (-not $same) {
    $temporary=$icon+'.'+$PID+'.tmp'
    try {
      [IO.File]::WriteAllBytes($temporary,$bytes)
      if ([IO.File]::Exists($icon)) { [IO.File]::Replace($temporary,$icon,$null) } else { [IO.File]::Move($temporary,$icon) }
    } finally { if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) } }
    $changed.Add($icon)
  }
  $programs=[Environment]::GetFolderPath('Programs')
  if ($programs) { Update-LauncherLink (Join-Path $programs 'sonac launcher.lnk') }
  $roaming=[Environment]::GetFolderPath('ApplicationData')
  if ($roaming) {
    $pinned=Join-Path $roaming 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'
    if (Test-Path -LiteralPath $pinned) {
      Get-ChildItem -LiteralPath $pinned -Filter '*.lnk' -File | ForEach-Object {
        try { Update-LauncherLink $_.FullName } catch { }
      }
    }
  }
  $preference=Get-ItemProperty -LiteralPath $registry -Name DesktopShortcut -ErrorAction SilentlyContinue
  if ($Mode -eq 'Create' -or ($preference -and $preference.DesktopShortcut -eq 1)) {
    Update-LauncherLink $link $true
    New-Item -Path $registry -Force | Out-Null
    New-ItemProperty -LiteralPath $registry -Name DesktopShortcut -Value 1 -PropertyType DWord -Force | Out-Null
  } elseif ($link) { Update-LauncherLink $link }
  if ($changed.Count) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SonacShellIconNotify {
  [DllImport("shell32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
  public static extern void SHChangeNotify(uint eventId, uint flags, string item1, IntPtr item2);
}
'@
    foreach ($file in $changed) { [SonacShellIconNotify]::SHChangeNotify(0x2000,0x0005,$file,[IntPtr]::Zero) }
  }
} catch {
  if ($Mode -eq 'Create') {
    Add-Type -AssemblyName System.Windows.Forms
    [void][Windows.Forms.MessageBox]::Show('The desktop shortcut could not be created. You can open sonac launcher from the Start menu.','sonac launcher')
  }
  exit 1
} finally {
  if ($shell) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($shell) }
}
