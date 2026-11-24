@echo off
setlocal
set "SYNC=http://172.16.10.124:3090"
set "FEED=%SYNC%/tablet-updates"
set "APPDATA_ENV=%APPDATA%\CabinetPM\cabinet-pm.env"
set "LOCAL=%LOCALAPPDATA%\Programs\CabinetPM\cabinet-pm.env"

if not exist "%APPDATA%\CabinetPM" mkdir "%APPDATA%\CabinetPM"

(
echo # Cabinet PM tablet update feed — HTTP via sync server
echo SYNC_API_URL=%SYNC%
echo CABINET_PM_UPDATE_URL=%FEED%
) > "%APPDATA_ENV%"

if exist "%LOCALAPPDATA%\Programs\CabinetPM\" (
  (
  echo # Cabinet PM tablet update feed — HTTP via sync server
  echo SYNC_API_URL=%SYNC%
  echo CABINET_PM_UPDATE_URL=%FEED%
  ) > "%LOCAL%"
  echo Updated: %LOCAL%
)

echo Updated: %APPDATA_ENV%
echo.
echo Close Cabinet PM completely, reopen from the desktop shortcut, then Sync - Check for updates.
pause
