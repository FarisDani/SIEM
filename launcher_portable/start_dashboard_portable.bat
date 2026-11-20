@echo off
title SIEM Telemetry & NOC Dashboard (Portable Launcher)
color 0b

echo ======================================================================
echo       SIEM TELEMETRY NOC DASHBOARD - PORTABLE TURNKEY LAUNCHER
echo ======================================================================
echo.

cd /d "%~dp0"

:: [1/4] Pemeriksaan Eksekusi Python
echo [1/4] Memeriksa instalasi Python di komputer ini...
where python >nul 2>&1
if %errorlevel% neq 0 (
    where py >nul 2>&1
    if %errorlevel% neq 0 (
        color 0c
        echo.
        echo [ERROR] Python tidak ditemukan di komputer ini!
        echo Silakan unduh dan instal Python dari: https://www.python.org/downloads/
        echo PENTING: Saat instalasi, pastikan centang opsi "Add Python to PATH".
        echo.
        pause
        exit /b 1
    ) else (
        set PY_CMD=py
    )
) else (
    set PY_CMD=python
)
echo       [OK] Python terdeteksi (%PY_CMD%).

:: [2/4] Pemeriksaan dan Auto-Install Library (paramiko, cryptography)
echo [2/4] Memeriksa pustaka dependensi (paramiko, cryptography)...
%PY_CMD% -c "import paramiko" >nul 2>&1
if %errorlevel% neq 0 (
    echo       [*] Modul belum lengkap. Menginstal otomatis pustaka yang dibutuhkan...
    %PY_CMD% -m pip install -r requirements.txt
    if %errorlevel% neq 0 (
        color 0e
        echo       [WARNING] Gagal menginstal via pip secara otomatis. Melanjutkan dengan built-in fallback...
    ) else (
        echo       [OK] Seluruh pustaka berhasil diinstal!
    )
) else (
    echo       [OK] Seluruh pustaka dependensi siap digunakan.
)

:: [3/4] Deteksi Otomatis Alamat IP LAN Komputer Ini
echo [3/4] Mendeteksi alamat IP jaringan lokal (LAN/Wi-Fi)...
set "LAN_IP="
for /f "usebackq tokens=*" %%a in (`powershell -NoProfile -Command "(Get-NetIPAddress -AddressFamily IPv4 -InterfaceAlias 'Wi-Fi*','Ethernet*' -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '169.254*' -and $_.IPAddress -ne '127.0.0.1' } | Select-Object -First 1).IPAddress"`) do (
    set "LAN_IP=%%a"
)
if "%LAN_IP%"=="" (
    set "LAN_IP=127.0.0.1"
)
echo       [OK] IP Host Terdeteksi: %LAN_IP%

:: [4/4] Menjalankan Server & Membuka Browser
echo [4/4] Membuka dashboard di web browser...
start http://localhost:8088

echo.
echo ======================================================================
echo   DASHBOARD SIEM AKTIF & SIAP DIGUNAKAN
echo ======================================================================
echo   Akses dari Komputer Ini     : http://localhost:8088
echo   Akses dari HP / Laptop Lain : http://%LAN_IP%:8088/easy.html
echo ======================================================================
echo   * Jangan tutup jendela ini selama monitoring sedang berjalan!
echo   * Jika HP tidak bisa membuka, jalankan buka_firewall_port_8088.bat
echo ======================================================================
echo.

cd /d "%~dp0\..\hardware-dashboard"
%PY_CMD% server.py

pause
