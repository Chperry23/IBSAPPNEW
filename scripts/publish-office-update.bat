@echo off
REM Same flow used for 2.0.2 / 2.0.3 publish from this PC:
REM   net use \\172.16.10.124\CabinetPm /user:172.16.10.124\emerson
REM   node scripts\publish-tablet-update.js --out \\172.16.10.124\CabinetPm\Updates
cd /d "%~dp0.."
if exist "%~dp0publish-office-secrets.bat" call "%~dp0publish-office-secrets.bat"
if not defined CABINETPM_SHARE_USER set CABINETPM_SHARE_USER=172.16.10.124\emerson
if defined CABINETPM_SHARE_PASS (
  "%SystemRoot%\System32\net.exe" use \\172.16.10.124\CabinetPm /user:%CABINETPM_SHARE_USER% %CABINETPM_SHARE_PASS%
) else (
  "%SystemRoot%\System32\net.exe" use \\172.16.10.124\CabinetPm /user:%CABINETPM_SHARE_USER% *
)
if errorlevel 1 (
  echo Share login failed.
  exit /b 1
)
node scripts\publish-tablet-update.js --out \\172.16.10.124\CabinetPm\Updates %*
if errorlevel 1 exit /b %ERRORLEVEL%
"%SystemRoot%\System32\sc.exe" \\172.16.10.124 stop CabinetPMSyncAPI >nul 2>&1
REM timeout.exe fails when there is no console input (scripts, agents); ping works everywhere.
set /a WAITED=0
:waitstop
"%SystemRoot%\System32\ping.exe" -n 3 127.0.0.1 >nul
set /a WAITED+=2
"%SystemRoot%\System32\sc.exe" \\172.16.10.124 query CabinetPMSyncAPI | "%SystemRoot%\System32\find.exe" "STOPPED" >nul
if errorlevel 1 if %WAITED% LSS 30 goto waitstop
"%SystemRoot%\System32\sc.exe" \\172.16.10.124 start CabinetPMSyncAPI >nul 2>&1
"%SystemRoot%\System32\ping.exe" -n 6 127.0.0.1 >nul
"%SystemRoot%\System32\sc.exe" \\172.16.10.124 query CabinetPMSyncAPI | "%SystemRoot%\System32\find.exe" "RUNNING" >nul
if errorlevel 1 (
  echo WARNING: Sync service on master is not RUNNING. Start it: sc \\172.16.10.124 start CabinetPMSyncAPI
  exit /b 1
)
echo Sync service restarted on master (HTTP feed active).
exit /b 0
