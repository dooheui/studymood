@echo off
rem StudyMood local server - double-click this file.
rem (index.html opened as file:// cannot load JS modules or the webcam.)
rem This file is ASCII on purpose: Korean text in .bat files breaks depending on the code page.
setlocal
cd /d "%~dp0"
if errorlevel 1 (
  echo [ERROR] Cannot move to the app folder: %~dp0
  goto :fail
)

rem 1) find Python: .venv -> py launcher -> python on PATH
set "PY="
if exist ".venv\Scripts\python.exe" set "PY=.venv\Scripts\python.exe"
if not defined PY (
  py -3 --version >nul 2>&1 && set "PY=py -3"
)
if not defined PY (
  python --version >nul 2>&1 && set "PY=python"
)
if not defined PY (
  echo [ERROR] Python was not found.
  echo         Install Python 3 from https://www.python.org/downloads/
  echo         and check "Add python.exe to PATH" during install.
  echo         Or use VS Code "Go Live" instead.
  goto :fail
)

rem 2) run serve.py (opens the browser after the server is ready, finds a free port)
echo Using Python: %PY%
%PY% serve.py
if errorlevel 1 goto :fail
goto :end

:fail
echo.
echo The server could not start. Read the message above.
pause
exit /b 1

:end
endlocal
