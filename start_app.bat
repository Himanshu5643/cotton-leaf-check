@echo off
rem Double-click to start the Cotton Leaf Check app. The browser opens by itself.
rem Close this window to stop the app.
setlocal
cd /d "%~dp0"

if not exist "app.py" (
  echo.
  echo app.py was not found next to this file.
  echo You are probably running it from INSIDE the ZIP file.
  echo Right-click the ZIP, choose "Extract All", then open the new folder and run start_app.bat again.
  echo.
  pause
  exit /b 1
)

if not exist "best.pt" (
  echo.
  echo best.pt ^(the trained model^) was not found in this folder:
  echo   %~dp0
  echo Copy best.pt into that folder and run this file again.
  echo.
  pause
  exit /b 1
)

rem ---- pick a Python that the AI packages support (3.10 - 3.13). Very new Python versions have no ready-made packages.
set "PY="
for %%V in (3.12 3.13 3.11 3.10) do (
  if not defined PY (
    py -%%V -c "import sys" >nul 2>&1
    if not errorlevel 1 set "PY=py -%%V"
  )
)
if not defined PY (
  python --version >nul 2>&1
  if not errorlevel 1 set "PY=python"
)
if not defined PY (
  echo.
  echo Python was not found. Install Python 3.12 from https://www.python.org/downloads/release/python-3120/
  echo ^(tick "Add python.exe to PATH"^), then run this file again.
  echo.
  pause
  exit /b 1
)

%PY% -c "import sys; sys.exit(0 if (3,10) <= sys.version_info[:2] <= (3,13) else 1)" >nul 2>&1
if errorlevel 1 (
  echo.
  echo This computer only has a very new Python. The AI packages ^(pyyaml, onnx, torch^) have no ready-made
  echo files for it yet, so installing fails with "Microsoft Visual C++ 14.0 is required".
  echo.
  echo FIX: install Python 3.12 once - https://www.python.org/downloads/release/python-3120/
  echo      ^(Windows installer 64-bit; keep the other Python, nothing is uninstalled^), then run this file again.
  echo.
  pause
  exit /b 1
)

echo Using: & %PY% --version

%PY% -c "import flask, waitress, requests, ultralytics" >nul 2>&1
if errorlevel 1 (
  echo Installing required packages - first run only, needs internet, may take a few minutes...
  %PY% -m pip install --only-binary=:all: flask waitress requests ultralytics
  if errorlevel 1 (
    echo.
    echo Package install failed. Take a screenshot of the message above.
    pause
    exit /b 1
  )
)

%PY% -c "import onnx" >nul 2>&1
if errorlevel 1 (
  echo Installing tools for the offline / live mode - first run only, needs internet...
  %PY% -m pip install --only-binary=:all: "onnx>=1.12,<=1.19.1"
  if errorlevel 1 echo Offline / on-phone mode could not be prepared. The app still works with internet.
)

%PY% app.py
if errorlevel 1 (
  echo.
  echo Something went wrong. Take a screenshot of the message above.
  pause
)
