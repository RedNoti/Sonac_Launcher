//! Native OS installer helpers retained from the existing updater.
pub const MAC: &str = r###"set -eu
parent=$1; image=$2; bundle=$3; restart=$4; work=$5; logs=$6
printf ready >"$work/helper-ready"
mount="$work/mount"; stage=""; mounted=0
cleanup() {
  if [ "$mounted" = 1 ]; then /usr/bin/hdiutil detach "$mount" >/dev/null 2>&1 || true; fi
  if [ -n "$stage" ]; then
    if [ ! -e "$bundle" ] && [ -e "$stage/backup.app" ]; then
      /bin/mv "$stage/backup.app" "$bundle" || return
    fi
    /bin/rm -rf "$stage"
  fi
  /bin/rm -rf "$work"
}
trap 'code=$?; printf "%s\n" "$code" >"$logs/install-result.txt"; cleanup' EXIT
for attempt in $(/usr/bin/jot 120); do if ! kill -0 "$parent" 2>/dev/null; then break; fi; sleep 1; done
if kill -0 "$parent" 2>/dev/null; then exit 1; fi
/bin/mkdir "$mount"
/usr/bin/hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$image" >/dev/null
mounted=1
incoming="$mount/sonac launcher.app"
/usr/bin/codesign --verify --strict --deep "$incoming"
team=$(/usr/bin/codesign -dv "$bundle" 2>&1 | /usr/bin/sed -n "s/^TeamIdentifier=//p")
if [ -n "$team" ] && [ "$team" != "not set" ]; then
  /usr/bin/codesign --verify --strict -R="anchor apple generic and certificate leaf[subject.OU] = \"$team\" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists" "$incoming"
fi
stage=$(/usr/bin/mktemp -d "$(/usr/bin/dirname "$bundle")/.sonac-update.XXXXXX")
/usr/bin/ditto "$incoming" "$stage/incoming.app"
/bin/mv "$bundle" "$stage/backup.app"
/bin/mv "$stage/incoming.app" "$bundle"
if [ "$restart" = 1 ]; then /usr/bin/open -a "$bundle"; fi"###;
pub const WINDOWS: &str = r###"param([int]$ParentPid, [string]$Installer, [int]$Restart, [string]$Work, [string]$Logs, [string]$Expected, [string]$InstalledExecutable)
$ErrorActionPreference = "Stop"
$result = Join-Path $Logs "install-result.txt"
$msiLog = Join-Path $Logs "msi.log"
$status = "helper"
$installed = Join-Path $env:LOCALAPPDATA "Programs\SonacLauncher\sonac launcher.exe"
if ($InstalledExecutable) { $installed = $InstalledExecutable }
$ready = Join-Path $Work "helper-ready"
try {
  Set-Content -LiteralPath (Join-Path $Logs "helper-stage.log") -Value "script-started" -Encoding Ascii
  $parent = Get-Process -Id $ParentPid
  $null = $parent.Handle
  if (!(Test-Path -LiteralPath $Installer -PathType Leaf)) { throw "Downloaded MSI is missing." }
  [Console]::WriteLine("Waiting for SONAC Launcher to exit (PID $ParentPid).")
  Set-Content -LiteralPath $ready -Value "ready" -Encoding Ascii
  if (!$parent.WaitForExit(120000)) { throw "SONAC Launcher did not exit within 120 seconds." }
  [Console]::WriteLine("Starting Windows Installer for $Expected.")
  $installed = [IO.Path]::GetFullPath($installed)
  $installDirectory = [IO.Path]::GetDirectoryName($installed)
  if ($installDirectory.EndsWith('\')) { $installDirectory += '\' }
  $arguments = '/i "{0}" /passive /norestart SONAC_UPDATE=1 INSTALLFOLDER="{2}" /L*v "{1}"' -f $Installer, $msiLog, $installDirectory
  for ($attempt = 0; $attempt -lt 4; $attempt++) {
    if ($attempt -gt 0) { Start-Sleep -Seconds 5 }
    $setup = Start-Process -FilePath (Join-Path $env:SystemRoot "System32\msiexec.exe") -WorkingDirectory $Logs -ArgumentList $arguments -PassThru
    $setup.WaitForExit()
    $status = [string]$setup.ExitCode
    [Console]::WriteLine("Windows Installer exit code: $status")
    if ($status -ne "1618") { break }
  }
  if ($status -eq "0") {
    $marker = Join-Path (Split-Path -Parent $installed) "resources\sonac-release.txt"
    $actual = if (Test-Path -LiteralPath $marker -PathType Leaf) { (Get-Content -LiteralPath $marker -Raw).Trim() }
    if (!(Test-Path -LiteralPath $installed -PathType Leaf) -or $actual -cne $Expected) {
      $status = "version"
      [Console]::WriteLine("Expected release: $Expected. Installed release: $actual")
    }
  }
} catch {
  $status = "helper"
  [Console]::WriteLine($_.Exception.Message)
} finally {
  if (Test-Path -LiteralPath $ready) { Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue }
}
Set-Content -LiteralPath "$result.tmp" -Value $status -Encoding Ascii
Move-Item -LiteralPath "$result.tmp" -Destination $result -Force
if ($status -eq "0" -and $Restart -eq 1) {
  try { Start-Process -FilePath $installed -WorkingDirectory (Split-Path -Parent $installed) } catch {
    $status = "relaunch"
    [Console]::WriteLine($_.Exception.Message)
    Set-Content -LiteralPath $result -Value $status -Encoding Ascii
  }
}
if ($status -ne "0") {
  try {
    $message = "SONAC Launcher update result: $status. See the update logs in $Logs."
    $popup = New-Object -ComObject WScript.Shell
    [void]$popup.Popup($message, 20, "SONAC Launcher", 48)
  } catch { [Console]::WriteLine($_.Exception.Message) }
}"###;

// DETACHED_PROCESS makes Windows ignore CREATE_NO_WINDOW. PowerShell needs
// a usable console host even when its output is redirected and no window is shown.
#[cfg(target_os = "windows")]
pub const WINDOWS_CREATION_FLAGS: u32 = 0x08000200; // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;
    use std::{os::windows::process::CommandExt, process::{Command, Stdio}, time::{Duration, Instant}};

    #[test]
    fn windows_hidden_helper_reaches_ready_with_unicode_paths() {
        let temporary = tempfile::tempdir().unwrap();
        let work = temporary.path().join("소낙 업데이트 files");
        let logs = temporary.path().join("소낙 로그 files");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&logs).unwrap();
        let script = work.join("install.ps1");
        let installer = work.join("dummy installer.msi");
        std::fs::write(&script, WINDOWS).unwrap();
        std::fs::write(&installer, b"not executed: parent stays alive").unwrap();
        let shell = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32/WindowsPowerShell/v1.0/powershell.exe");
        let mut child = Command::new(shell)
            .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File"])
            .arg(script).arg(std::process::id().to_string()).arg(installer).arg("0")
            .arg(&work).arg(&logs).arg("a0.6.4").arg(work.join("sonac launcher.exe"))
            .creation_flags(WINDOWS_CREATION_FLAGS)
            .stdin(Stdio::null())
            .stdout(std::fs::File::create(logs.join("helper.log")).unwrap())
            .stderr(std::fs::File::create(logs.join("helper-error.log")).unwrap())
            .spawn().unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        let success = loop {
            if work.join("helper-ready").is_file() { break true; }
            if child.try_wait().unwrap().is_some() || Instant::now() >= deadline { break false; }
            std::thread::sleep(Duration::from_millis(100));
        };
        let _ = child.kill();
        let _ = child.wait();
        assert!(success, "helper failed before ready: stdout={} stderr={}",
            std::fs::read_to_string(logs.join("helper.log")).unwrap_or_default(),
            std::fs::read_to_string(logs.join("helper-error.log")).unwrap_or_default());
    }
}
