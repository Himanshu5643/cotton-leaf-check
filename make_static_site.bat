@echo off
rem Builds the free, serverless website into the "site" folder.
rem It uses the same Python as start_app.bat (3.10 - 3.13), because creating the on-phone model needs ultralytics.
setlocal
cd /d "%~dp0"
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
  echo Python was not found. Install Python 3.12 from https://www.python.org/downloads/release/python-3120/
  pause
  exit /b 1
)
%PY% make_static_site.py
echo.
pause
