@echo off
cd /d "%~dp0.."
if exist "%~dp0publish-office-secrets.bat" call "%~dp0publish-office-secrets.bat"
if not defined CABINETPM_SHARE_USER set CABINETPM_SHARE_USER=172.16.10.124\emerson
if defined CABINETPM_SHARE_PASS (
  "%SystemRoot%\System32\net.exe" use \\172.16.10.124\CabinetPm /user:%CABINETPM_SHARE_USER% %CABINETPM_SHARE_PASS%
) else (
  "%SystemRoot%\System32\net.exe" use \\172.16.10.124\CabinetPm /user:%CABINETPM_SHARE_USER% *
)
if errorlevel 1 exit /b 1
node scripts\stage-sync-tablet-updates-patch.js
if errorlevel 1 exit /b 1
set "DEST=\\172.16.10.124\CabinetPm\Updates\sync-tablet-updates-patch"
if not exist "%DEST%" mkdir "%DEST%"
xcopy /E /Y /I "dist\sync-tablet-updates-patch\*" "%DEST%\"
echo.
echo Copied patch to %DEST%
echo Apply README-APPLY-ON-MASTER.txt on 172.16.10.124, then restart sync service.
exit /b 0
