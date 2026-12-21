@echo off
setlocal
cd /d "%~dp0"

where pythonw >nul 2>nul
if %errorlevel%==0 (
    start "" pythonw "panda_audio.py"
) else (
    python "panda_audio.py"
)
