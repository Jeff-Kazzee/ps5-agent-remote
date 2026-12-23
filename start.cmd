@echo off
rem Starts PS5 Agent Remote in a window that shows its messages. Close the window to stop it.
rem The PS5 Remote shortcut does the same without a window.
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo Not installed yet. Open "Set up PS5 Remote" in this folder first.
  pause
  exit /b 1
)
if not exist "native\ps5bridge.dll" (
  echo native\ps5bridge.dll is missing. Open "Set up PS5 Remote" in this folder to get it.
  pause
  exit /b 1
)
start "" http://127.0.0.1:8765
where varlock >nul 2>nul
if %errorlevel%==0 (
  varlock run -- ".venv\Scripts\python.exe" server.py
) else (
  ".venv\Scripts\python.exe" server.py
)
