@echo off
title Set up PS5 Remote
if exist "%~dp0tools\setup.ps1" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\setup.ps1" %*
) else (
  echo The other files are missing. Close this window, right-click the ZIP file you downloaded,
  echo choose Extract All, and open "Set up PS5 Remote" in the new folder.
  pause
)
