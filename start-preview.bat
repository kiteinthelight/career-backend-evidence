@echo off
setlocal EnableExtensions
cd /d "%~dp0"

rem ---- port / options ----
set "PORT=5500"
if not "%~1"=="" set "PORT=%~1"
set "INTERACTIVE=1"
if /i "%~2"=="nobrowser" set "INTERACTIVE=0"

rem ---- port already in use? ----
netstat -ano | findstr ":%PORT% " | findstr /i "LISTENING" >nul 2>nul
if not errorlevel 1 (
  echo ============================================================
  echo   Port %PORT% is ALREADY in use.
  echo ------------------------------------------------------------
  echo   It is most likely the preview server that is already running.
  echo   Opening the page in your browser...
  echo.
  echo   If the page still does not load, another program owns this
  echo   port. Close it, or start on a different port:
  echo       start-preview.bat 5600
  echo ============================================================
  if "%INTERACTIVE%"=="1" (
    start "" "http://127.0.0.1:%PORT%/index.html"
    pause
  )
  exit /b 0
)

rem ---- locate python ----
set "PY="
where python >nul 2>nul && set "PY=python"
if not defined PY ( where py >nul 2>nul && set "PY=py -3" )
if not defined PY (
  echo [ERROR] Python not found. Install Python 3 first.
  if "%INTERACTIVE%"=="1" pause
  exit /b 1
)

rem ---- detect LAN ip ----
set "LANIP="
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /i "IPv4"') do if not defined LANIP set "LANIP=%%a"
if defined LANIP set "LANIP=%LANIP: =%"

echo ============================================================
echo   Portfolio - local preview
echo ------------------------------------------------------------
echo   Port        : %PORT%
echo   This PC     : http://127.0.0.1:%PORT%/index.html
if defined LANIP echo   Phone / LAN : http://%LANIP%:%PORT%/index.html
echo ------------------------------------------------------------
echo   Keep this window open while browsing.
echo   Close this window to stop the server.
echo.
echo   AI debug panel (screen capture) works only on
echo   127.0.0.1 / localhost, not on the LAN address.
echo ============================================================
echo.

if "%INTERACTIVE%"=="1" start "" /b cmd /c "timeout /t 2 >nul & explorer http://127.0.0.1:%PORT%/index.html"

%PY% -m http.server %PORT% --bind 0.0.0.0

echo.
echo Server stopped.
if "%INTERACTIVE%"=="1" pause
