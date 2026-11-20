@echo off
title Buka Port 8088 Windows Firewall (Akses Multi-Device HP / LAN)
color 0a

:: Auto-Elevation ke Administrator jika belum dijalankan sebagai admin
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo [*] Meminta hak administrator untuk membuka port 8088 di Windows Firewall...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process cmd -ArgumentList '/c \"\"%~f0\"\"' -Verb RunAs"
    exit /b
)

echo ======================================================================
echo       MEMBUKA PORT 8088 INBOUND DI WINDOWS DEFENDER FIREWALL
echo ======================================================================
echo.
echo Menambahkan rule firewall TCP Port 8088...

netsh advfirewall firewall add rule name="SIEM Telemetry Dashboard Port 8088" dir=in action=allow protocol=TCP localport=8088 profile=any

if %errorlevel% neq 0 (
    echo.
    echo [!] Gagal menambahkan rule firewall. Pastikan dijalankan sebagai Administrator.
) else (
    echo.
    echo [+] SUKSES: Port 8088 berhasil dibuka di Windows Firewall!
    echo.
    echo Perangkat lain (HP / Tablet / Laptop lain) di jaringan Wi-Fi / LAN yang sama
    echo sekarang dapat membuka dashboard SIEM secara langsung.
)

echo.
pause
