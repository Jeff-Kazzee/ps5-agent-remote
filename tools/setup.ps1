# Installs PS5 Remote into this folder and makes its shortcuts. "Set up PS5 Remote.cmd" runs it.
# Needs no administrator rights and changes nothing outside this folder except the shortcuts.
# Running it again repairs or updates the install, and keeps the sign-in and the PS5 link.
# Keep this file plain ASCII. Windows PowerShell 5.1 misreads anything else.
param([switch]$Unattended)  # For the automatic check: do not open the remote or wait for a key.

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"  # The progress bar makes downloads many times slower.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Root = Split-Path $PSScriptRoot
$Venv = Join-Path $Root ".venv"
$Python = Join-Path $Venv "Scripts\python.exe"
$Dll = Join-Path $Root "native\ps5bridge.dll"

# The Windows installers from python.org stop at 3.12.10. This build has the later security fixes.
$PythonUrl = "https://github.com/astral-sh/python-build-standalone/releases/download/20261110/cpython-3.12.16%2B20261110-x86_64-pc-windows-msvc-install_only.tar.gz"
$PythonHash = "e23fe5b16926de1d81661b1a97352e89fb167549c55a6825796ccd0f32ec7f1b"
# The file whose fingerprint is in native\ps5bridge.dll.sha256. The release ZIP already holds it.
$DllUrl = "https://github.com/Jeff-Kazzee/ps5-agent-remote/releases/download/v0.2.0/ps5bridge.dll"

function Get-File($Url, $File) {
  try { Invoke-WebRequest $Url -OutFile $File -UseBasicParsing }
  catch { throw "A download failed. Check the internet connection. ($($_.Exception.Message))" }
}
function Get-Checked($Url, $Hash, $File) {
  Get-File $Url "$File.part"  # Only a complete, checked file gets the real name.
  if ((Get-FileHash -LiteralPath "$File.part" -Algorithm SHA256).Hash -ne $Hash) {
    Remove-Item -LiteralPath "$File.part"
    throw "A downloaded file was damaged, so it was deleted."
  }
  Move-Item -LiteralPath "$File.part" $File -Force
}
function Test-Venv {
  if (-not (Test-Path -LiteralPath $Python)) { return $false }
  # pip comes last, so it is missing if setup was interrupted.
  try { & $Python -c "import sys, pip; sys.exit(sys.version_info < (3, 11))" 2>$null; return $LASTEXITCODE -eq 0 }
  catch { return $false }
}
function Stop-Remote {
  # A running remote locks files that an update replaces. Only stop the one in this folder.
  if (-not (Test-Venv)) { return }
  Push-Location -LiteralPath $Root
  try { $port = & $Python -c "from config import PORT; print(PORT)" } finally { Pop-Location }
  $url = "http://127.0.0.1:$port/api/setup"
  $old = $false
  try {
    $running = Invoke-RestMethod $url -TimeoutSec 3
    if ($running.folder -ne $Root) { return }
    Invoke-RestMethod "$url/quit" -Method Post -TimeoutSec 5 | Out-Null
    Wait-Process -Id $running.pid -Timeout 20
  } catch {
    # Nothing is running, or it is a version from before guided setup, which cannot be asked to stop.
    try { $old = $null -ne (Invoke-RestMethod "http://127.0.0.1:$port/api/state" -TimeoutSec 3).reachable } catch { }
  }
  if ($old) { throw "An older PS5 Remote is still running. Close its window, or restart the PC." }
}
function New-Shortcut($Path, $Arguments, $About) {
  # Not WScript.Shell, which cannot write a folder name such as one in Cyrillic or Japanese.
  [IO.File]::WriteAllBytes($Path, [byte[]]@())
  $folder = (New-Object -ComObject Shell.Application).Namespace((Split-Path $Path))
  $link = $folder.ParseName((Split-Path $Path -Leaf)).GetLink
  $link.Path = Join-Path $Venv "Scripts\pythonw.exe"
  $link.Arguments = $Arguments
  $link.WorkingDirectory = $Root
  $link.Description = $About
  $link.SetIconLocation((Join-Path $Root "assets\ps5-remote.ico"), 0)
  $link.Save()
}

$failed = $false
try { Start-Transcript (Join-Path $Root "setup.log") | Out-Null } catch { }
try {
  Write-Host "Setting up PS5 Remote. This takes a few minutes and needs the internet."
  Write-Host "You don't have to do anything in this window. Your browser opens when it is done."
  Write-Host ""
  if (-not [Environment]::Is64BitOperatingSystem) { throw "PS5 Remote needs 64-bit Windows 10 or 11." }

  Stop-Remote
  if (-not (Test-Venv)) {
    Write-Host "Part 1 of 3: getting Python, which PS5 Remote runs on..."
    $home312 = Join-Path $Root ".python"
    $download = Join-Path $Root ".python-download"
    foreach ($old in $Venv, $home312, $download) {
      if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force }
    }
    New-Item -ItemType Directory $download | Out-Null
    $archive = Join-Path $download "python.tar.gz"
    Get-Checked $PythonUrl $PythonHash $archive
    # From inside the folder, because tar cannot read a path with letters this PC's code page lacks.
    Push-Location -LiteralPath $download
    try { & "$env:SystemRoot\System32\tar.exe" -xzf python.tar.gz } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw "Python could not be unpacked. Check that the disk has 1 GB free." }
    Move-Item -LiteralPath (Join-Path $download "python") $home312
    Remove-Item -LiteralPath $download -Recurse -Force
    & (Join-Path $home312 "python.exe") -m venv $Venv
    if ($LASTEXITCODE -ne 0) { throw "Python could not be set up in this folder." }
  }

  Write-Host "Part 2 of 3: getting the other parts..."
  & $Python -m pip install --quiet --disable-pip-version-check --no-input --only-binary=:all: -r (Join-Path $Root "requirements.txt")
  if ($LASTEXITCODE -ne 0) { throw "Some parts could not be downloaded. Check the internet connection." }
  $hash = ((Get-Content -LiteralPath "$Dll.sha256" -Raw).Trim() -split "\s+")[0]
  if (-not (Test-Path -LiteralPath $Dll) -or (Get-FileHash -LiteralPath $Dll -Algorithm SHA256).Hash -ne $hash) {
    Get-Checked $DllUrl $hash $Dll  # Missing, damaged, or not the one this version was tried with.
  }

  Write-Host "Part 3 of 3: checking that it starts, and making the shortcuts..."
  Push-Location -LiteralPath $Root
  try { & $Python -c "import ps5native; ps5native.dll(); import server" } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0) {
    throw "Windows or an antivirus app may have blocked a file. Look for a message from Windows Security about ps5bridge.dll."
  }
  $programs = [Environment]::GetFolderPath("Programs")
  New-Shortcut (Join-Path ([Environment]::GetFolderPath("Desktop")) "PS5 Remote.lnk") "launch.py" "Open your PS5 on this PC"
  New-Shortcut (Join-Path $programs "PS5 Remote.lnk") "launch.py" "Open your PS5 on this PC"
  $startup = Join-Path ([Environment]::GetFolderPath("Startup")) "PS5 Remote.lnk"
  if (Test-Path -LiteralPath $startup) { New-Shortcut $startup "launch.py" "Open your PS5 on this PC" }  # The folder may have moved.
  New-Shortcut (Join-Path $programs "PS5 Remote settings.lnk") "launch.py --settings" "Start with Windows, link a PS5, or turn PS5 Remote off"

  Write-Host ""
  Write-Host "Done. Use the PS5 Remote shortcut on your desktop from now on. Keep this folder:"
  Write-Host $Root
  if (-not $Unattended) {
    Start-Process (Join-Path $Venv "Scripts\pythonw.exe") "launch.py" -WorkingDirectory $Root
    Start-Sleep 5
  }
} catch {
  $failed = $true
  Write-Host ""
  Write-Host "Setup did not finish."
  Write-Host $_.Exception.Message
  Write-Host "It is safe to open Set up PS5 Remote again. The details are in setup.log in this folder."
}
try { Stop-Transcript | Out-Null } catch { }
if ($failed) {
  if (-not $Unattended) { Read-Host "Press Enter to close this window" | Out-Null }
  exit 1
}
