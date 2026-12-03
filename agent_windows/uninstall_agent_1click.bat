@echo off
title SIEM Push Agent Uninstaller
color 0e

:: Auto-Elevate ke Administrator
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo [*] Meminta hak Administrator untuk menghapus SIEM Push Agent...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process cmd -ArgumentList '/c \"\"%~f0\"\"' -Verb RunAs"
    exit /b
)

set "INSTALL_DIR=C:\ProgramData\SIEM_Agent"
set "TASK_NAME=SIEM_Telemetry_Push_Agent"

cls
echo ============================================================================
echo            SIEM TELEMETRY PUSH AGENT - UNINSTALLER 1-KLIK
echo ============================================================================
echo.
echo [*] Menghentikan Scheduled Task "%TASK_NAME%"...
schtasks /End /TN "%TASK_NAME%" >nul 2>&1

echo [*] Menghapus Scheduled Task "%TASK_NAME%"...
schtasks /Delete /TN "%TASK_NAME%" /F >nul 2>&1

echo [*] Menghentikan proses PowerShell SIEM Push Agent yang berjalan...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*siem_push_agent.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1

echo [*] Menghapus folder instalasi %INSTALL_DIR% ...
if exist "%INSTALL_DIR%" (
    rmdir /S /Q "%INSTALL_DIR%"
)

color 0a
echo.
echo ============================================================================
echo          SIEM PUSH AGENT BERHASIL DIHAPUS BERSIH DARI KOMPUTER INI
echo ============================================================================
echo.
pause

