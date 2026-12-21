@echo off
title SIEM Push Agent Installer (Windows 10 & 11)
color 0b

:: 1. Auto-Elevate ke Administrator (1x saja untuk mendaftarkan Scheduled Task & ACL)
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo [*] Meminta hak Administrator untuk memasang SIEM Push Agent...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process cmd -ArgumentList '/c \"\"%~f0\"\"' -Verb RunAs"
    exit /b
)

set "SRC_DIR=%~dp0"
set "INSTALL_DIR=C:\ProgramData\SIEM_Agent"
set "TASK_NAME=SIEM_Telemetry_Push_Agent"

cls
echo ============================================================================
echo        SIEM TELEMETRY PUSH AGENT - INSTALLER 1-KLIK (WINDOWS 10 / 11)
echo ============================================================================
echo.
echo Mode       : Pre-Register (Cara A) - Hardened & Ringan
echo Kebutuhan  : TIDAK perlu Python, TIDAK perlu buka port SSH / Firewall target
echo.
echo Pilih Tipe Perangkat Target:
echo   [1] PC User / Laptop       (At Log On - baca Active Window akun saat ini)
echo   [2] Server / Multi-User    (At Startup / SYSTEM - jalan tanpa perlu login)
echo.

:ASK_MODE
set "INSTALL_MODE=1"
set /p "INSTALL_MODE=Pilih Mode [1 / 2] (tekan Enter untuk default 1): "
if "%INSTALL_MODE%"=="" set "INSTALL_MODE=1"
if not "%INSTALL_MODE%"=="1" if not "%INSTALL_MODE%"=="2" (
    echo    [!] Pilihan tidak valid. Masukkan 1 atau 2.
    goto ASK_MODE
)

echo.
echo Silakan salin 3 data berikut dari Modal Profil Dashboard SIEM Anda:
echo ----------------------------------------------------------------------------
echo.

:ASK_URL
set "SERVER_URL="
set /p "SERVER_URL=1. URL Server Dashboard (contoh: http://192.168.1.3:8088): "
if "%SERVER_URL%"=="" (
    echo    [!] URL Server wajib diisi!
    goto ASK_URL
)

:ASK_NODE
set "NODE_ID="
set /p "NODE_ID=2. Node ID              (contoh: node_a1b2c3d4)        : "
if "%NODE_ID%"=="" (
    echo    [!] Node ID wajib diisi!
    goto ASK_NODE
)

:ASK_TOKEN
set "AGENT_TOKEN="
set /p "AGENT_TOKEN=3. Agent Token                                         : "
if "%AGENT_TOKEN%"=="" (
    echo    [!] Agent Token wajib diisi!
    goto ASK_TOKEN
)

set "INTERVAL_SEC=3"
set /p "INTERVAL_SEC=4. Interval Kirim Detik (minimal 2, Enter untuk default 3) : "
if "%INTERVAL_SEC%"=="" set "INTERVAL_SEC=3"

:: Validasi batas minimum interval aman (>= 2 detik agar CPU target tetap < 2%)
for /f "usebackq delims=" %%I in (`powershell -NoProfile -Command "$v=3.0; if ([double]::TryParse('%INTERVAL_SEC%', [ref]$v)) { if ($v -lt 2.0) { $v = 2.0 } } else { $v = 3.0 }; [string]$v"`) do set "INTERVAL_SEC=%%I"
echo    [*] Interval aman ditetapkan: %INTERVAL_SEC% detik

echo.
echo [*] Menghentikan proses agent lama (jika ada)...
schtasks /End /TN "%TASK_NAME%" >nul 2>&1
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*siem_push_agent.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1

echo [*] Menyalin file agent ke %INSTALL_DIR% ...
if not exist "%INSTALL_DIR%" mkdir "%INSTALL_DIR%"
copy /Y "%SRC_DIR%siem_push_agent.ps1" "%INSTALL_DIR%\siem_push_agent.ps1" >nul
copy /Y "%SRC_DIR%run_agent_silent.vbs" "%INSTALL_DIR%\run_agent_silent.vbs" >nul
if exist "%SRC_DIR%LibreHardwareMonitorLib.dll" copy /Y "%SRC_DIR%LibreHardwareMonitorLib.dll" "%INSTALL_DIR%\LibreHardwareMonitorLib.dll" >nul
if exist "%SRC_DIR%HidSharp.dll" copy /Y "%SRC_DIR%HidSharp.dll" "%INSTALL_DIR%\HidSharp.dll" >nul

if not exist "%INSTALL_DIR%\siem_push_agent.ps1" (
    color 0c
    echo [!] GAGAL menyalin siem_push_agent.ps1! Pastikan semua file di folder agent_windows lengkap.
    pause
    exit /b 1
)

echo [*] Menyimpan konfigurasi ke %INSTALL_DIR%\agent_config.json ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$cfg = [PSCustomObject]@{ serverUrl = $env:SERVER_URL.Trim().TrimEnd('/'); nodeId = $env:NODE_ID.Trim(); agentToken = $env:AGENT_TOKEN.Trim(); intervalSeconds = [double]$env:INTERVAL_SEC; mode = $env:INSTALL_MODE }; $cfg | ConvertTo-Json | Set-Content -Path '%INSTALL_DIR%\agent_config.json' -Encoding UTF8"

echo [*] Mengunci izin keamanan folder %INSTALL_DIR% (icacls)...
icacls "%INSTALL_DIR%" /inheritance:r >nul 2>&1
icacls "%INSTALL_DIR%" /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" >nul 2>&1
if "%INSTALL_MODE%"=="1" (
    icacls "%INSTALL_DIR%" /grant "%USERDOMAIN%\%USERNAME%:(OI)(CI)M" >nul 2>&1
)

echo.
echo [*] Menguji koneksi ke server %SERVER_URL% ...
powershell -NoProfile -ExecutionPolicy Bypass -File "%INSTALL_DIR%\siem_push_agent.ps1" -ConfigPath "%INSTALL_DIR%\agent_config.json" -TestOnce
if %errorlevel% neq 0 (
    color 0e
    echo.
    echo [!] PERINGATAN: Uji kirim data gagal!
    echo     Periksa kembali:
    echo     1. Apakah URL Server benar dan server dashboard sedang menyala?
    echo     2. Apakah Node ID dan Agent Token cocok dengan di dashboard?
    echo     3. Apakah Port 8088 di Windows Firewall PC SERVER sudah dibuka?
    echo        ^(Jalankan launcher_portable\buka_firewall_port_8088.bat di PC Server^)
    echo.
    echo     Agent tetap akan didaftarkan agar otomatis konek begitu server siap.
    echo.
) else (
    color 0a
    echo [+] SUKSES! Uji kirim telemetri diterima oleh Server Dashboard!
)

echo.
echo [*] Mendaftarkan Scheduled Task "%TASK_NAME%" (Auto-Restart Harian 03:00 + Recovery)...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '\"%INSTALL_DIR%\run_agent_silent.vbs\"'; " ^
    "$dailyRestart = New-ScheduledTaskTrigger -Daily -At '03:01'; " ^
    "if ($env:INSTALL_MODE -eq '2') { " ^
    "  $bootTrig = New-ScheduledTaskTrigger -AtStartup; " ^
    "  $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest; " ^
    "} else { " ^
    "  $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name; " ^
    "  $bootTrig = New-ScheduledTaskTrigger -AtLogOn -User $user; " ^
    "  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest; " ^
    "} " ^
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1); " ^
    "Register-ScheduledTask -TaskName '%TASK_NAME%' -Action $action -Trigger @($bootTrig, $dailyRestart) -Principal $principal -Settings $settings -Force | Out-Null"

if %errorlevel% neq 0 (
    color 0c
    echo [!] Gagal mendaftarkan Scheduled Task!
    pause
    exit /b 1
)

echo [*] Menjalankan SIEM Push Agent di background sekarang...
schtasks /Run /TN "%TASK_NAME%" >nul 2>&1

echo.
echo ============================================================================
echo                    INSTALASI SIEM PUSH AGENT SELESAI!
echo ============================================================================
echo  - Lokasi Instalasi : %INSTALL_DIR% (Terkunci ACL)
if "%INSTALL_MODE%"=="2" (
    echo  - Mode Task        : Windows Server ^(At Startup / SYSTEM - tanpa login^)
) else (
    echo  - Mode Task        : PC User / Laptop ^(At Log On - baca Active Window^)
)
echo  - Interval Aman    : %INTERVAL_SEC% detik
echo  - Auto-Restart     : Setiap hari pukul 03:00 ^(cegah memory drift^)
echo  - Log Diagnosa     : %INSTALL_DIR%\agent_health.log ^(maks 1 MB^)
echo  - Cek di Dashboard : Status node akan berubah menjadi [AGENT LIVE]
echo ============================================================================
echo.
pause
