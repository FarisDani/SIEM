<#
.SYNOPSIS
    SIEM Telemetry Lightweight Push Agent for Windows 10 & 11 (All Versions)
.DESCRIPTION
    Persistent PowerShell 5.1+ collector that runs silently in the user's logged-in session
    (no Python required, zero WMIC dependency, Win 10 & Win 11 24H2/25H2 compatible).
    Sends fast metrics every N seconds (default 3s) and full hardware inventory every ~60s
    via HTTP POST to the SIEM Hardware Dashboard server (/api/agent/push).
#>
param(
    [string]$ConfigPath = "C:\ProgramData\SIEM_Agent\agent_config.json",
    [switch]$TestOnce,
    [switch]$DryRun
)

$ErrorActionPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls11 -bor [Net.SecurityProtocolType]::Tls
[Net.ServicePointManager]::Expect100Continue = $false
[Net.WebRequest]::DefaultWebProxy = $null

# Win32 API for accurate Foreground Active Window detection in User Session
if (-not ("SiemWin32Window" -as [type])) {
    try {
        Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class SiemWin32Window {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    public static string GetActiveWindowTitle(out int pid) {
        pid = 0;
        IntPtr hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero) return "";
        uint procId = 0;
        GetWindowThreadProcessId(hwnd, out procId);
        pid = (int)procId;
        StringBuilder sb = new StringBuilder(512);
        int len = GetWindowText(hwnd, sb, sb.Capacity);
        return len > 0 ? sb.ToString().Trim() : "";
    }
}
"@ -ErrorAction SilentlyContinue
    } catch {}
}

Add-Type -AssemblyName Microsoft.VisualBasic -ErrorAction SilentlyContinue

# Load Configuration
if (-not $DryRun) {
    if (-not (Test-Path $ConfigPath)) {
        Write-Error "[SIEM Agent] Config file not found: $ConfigPath"
        exit 1
    }
    try {
        $cfg = Get-Content -Path $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        Write-Error "[SIEM Agent] Failed to parse config JSON: $_"
        exit 1
    }
    $serverUrl = ([string]$cfg.serverUrl).Trim().TrimEnd('/')
    $nodeId = ([string]$cfg.nodeId).Trim()
    $agentToken = ([string]$cfg.agentToken).Trim()
    $rawInterval = if ($cfg.intervalSeconds) { [double]$cfg.intervalSeconds } else { 3.0 }
    $intervalSec = if ($rawInterval -ge 2.0) { $rawInterval } else { 2.0 }

    if (-not $serverUrl -or -not $nodeId -or -not $agentToken) {
        Write-Error "[SIEM Agent] serverUrl, nodeId, and agentToken are required in $ConfigPath"
        exit 1
    }
} else {
    $serverUrl = "http://127.0.0.1:8088"
    $nodeId = "dry_run_node"
    $agentToken = "dry_run_token"
    $intervalSec = 3.0
}

$endpointUrl = "$serverUrl/api/agent/push"
$hostName = $env:COMPUTERNAME
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$logDir = if (-not $DryRun -and $ConfigPath) { Split-Path -Parent $ConfigPath } else { "" }
$healthLogPath = if ($logDir) { Join-Path $logDir "agent_health.log" } else { "" }

# Initialize LibreHardwareMonitorLib.dll if bundled (provides real CPU/GPU/Storage temps)
$script:lhmComputer = $null
$script:lhmLoaded = $false
$lhmDllPath = Join-Path $scriptDir "LibreHardwareMonitorLib.dll"
if (-not (Test-Path $lhmDllPath) -and $logDir) {
    $lhmDllPath = Join-Path $logDir "LibreHardwareMonitorLib.dll"
}
if (Test-Path $lhmDllPath) {
    try {
        Add-Type -Path $lhmDllPath -ErrorAction Stop
        $script:lhmComputer = New-Object LibreHardwareMonitor.Hardware.Computer
        $script:lhmComputer.IsCpuEnabled = $true
        $script:lhmComputer.IsGpuEnabled = $true
        $script:lhmComputer.IsStorageEnabled = $false
        $script:lhmComputer.Open()
        $script:lhmLoaded = $true
    } catch {
        $script:lhmComputer = $null
        $script:lhmLoaded = $false
    }
}

# Helper: Rolling Diagnostic Logger (Max 1 MB)
function Write-AgentLog {
    param(
        [string]$Level,
        [string]$Message
    )
    if ($DryRun -or -not $healthLogPath) { return }
    try {
        if (Test-Path $healthLogPath) {
            $fInfo = Get-Item $healthLogPath -ErrorAction SilentlyContinue
            if ($fInfo -and $fInfo.Length -ge 1048576) {
                $tailLines = Get-Content -Path $healthLogPath -Tail 500 -Encoding UTF8 -ErrorAction SilentlyContinue
                $tailLines | Set-Content -Path $healthLogPath -Encoding UTF8 -ErrorAction SilentlyContinue
            }
        }
        $line = "[{0}] [{1}] {2}" -f (Get-Date).ToString("yyyy-MM-dd HH:mm:ss"), $Level, $Message
        Add-Content -Path $healthLogPath -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
    } catch {}
}

# Helper: Fast HTTP POST via Invoke-RestMethod with GZIP compression
function Send-AgentPayload {
    param(
        [string]$JsonBody
    )
    $rawBytes = [System.Text.Encoding]::UTF8.GetBytes($JsonBody)
    $ms = New-Object System.IO.MemoryStream
    $gz = New-Object System.IO.Compression.GzipStream($ms, [System.IO.Compression.CompressionMode]::Compress, $true)
    $gz.Write($rawBytes, 0, $rawBytes.Length)
    $gz.Close()
    $bytes = $ms.ToArray()
    $ms.Dispose()

    $headers = @{
        "X-Agent-Token" = $agentToken
        "Content-Encoding" = "gzip"
    }
    return Invoke-RestMethod -Uri $endpointUrl -Method Post -Headers $headers -Body $bytes -ContentType "application/json; charset=utf-8" -TimeoutSec 5 -ErrorAction Stop
}

# Helper: Detect primary LAN IPv4 address
function Get-LocalLanIP {
    try {
        $ips = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
            Where-Object {
                $_.OperationalStatus -eq 'Up' -and
                $_.NetworkInterfaceType -ne 'Loopback' -and
                $_.Description -notmatch 'Virtual|Hyper-V|WSL|VMware|VirtualBox|Loopback|TAP|VPN'
            } | ForEach-Object {
                $_.GetIPProperties().UnicastAddresses | Where-Object {
                    $_.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork -and
                    $_.Address.IPAddressToString -notlike '169.254.*' -and
                    $_.Address.IPAddressToString -ne '127.0.0.1'
                }
            }
        if ($ips) {
            $first = @($ips)[0]
            return $first.Address.IPAddressToString
        }
    } catch {}
    return ""
}

# Helper: Collect Active Foreground Window (User Session)
function Get-ForegroundWindowInfo {
    $res = @{ Title = ""; PID = $null }
    try {
        $fPid = 0
        $title = [SiemWin32Window]::GetActiveWindowTitle([ref]$fPid)
        if ($fPid -gt 0) {
            $res.PID = $fPid
            if ($title) {
                $res.Title = $title
            } else {
                $p = Get-Process -Id $fPid -ErrorAction SilentlyContinue
                if ($p) {
                    $res.Title = if ($p.MainWindowTitle) { $p.MainWindowTitle.Trim() } else { $p.ProcessName }
                }
            }
        }
    } catch {}
    if (-not $res.Title) {
        $res.Title = "Desktop / Idle"
    }
    return $res
}

# Helper: Collect Fast Metrics (runs every cycle ~2-3s, target < 1.2s)
$script:prevNetRx = $null
$script:prevNetTx = $null
$script:prevNetTime = $null
$script:peakRxKbps = 0.0
$script:peakTxKbps = 0.0
$script:lastCpuTemp = $null
$script:lastCpuTempSource = $null
$script:lastGpuTemp = $null
$script:thermalHighCount = 0
$script:lastTempCheckTs = 0.0
$script:lastAcpiFailTs = 0.0
$script:cachedLanIp = $null
$script:lastLanIpTs = 0.0
$script:cachedPrevHealth = $null
$script:lastPrevHealthTs = 0.0
$script:lastFastTimings = @{}

function Read-LhmSensors {
    $out = @{ CpuTemp = $null; GpuTemp = $null }
    if (-not $script:lhmLoaded -or $null -eq $script:lhmComputer) { return $out }
    try {
        $pkgTemp = $null
        $coreTemps = @()
        foreach ($hw in $script:lhmComputer.Hardware) {
            $hw.Update()
            if ($hw.HardwareType -eq [LibreHardwareMonitor.Hardware.HardwareType]::Cpu) {
                foreach ($s in $hw.Sensors) {
                    if ($s.SensorType -eq [LibreHardwareMonitor.Hardware.SensorType]::Temperature -and $null -ne $s.Value) {
                        $val = [math]::Round([double]$s.Value, 1)
                        if ($val -ge 20.0 -and $val -le 115.0) {
                            if ($s.Name -match 'CPU Package|Core Average|Core Max|Tctl/Tdie') {
                                if ($s.Name -match 'CPU Package|Tctl/Tdie') { $pkgTemp = $val }
                                else { $coreTemps += $val }
                            } elseif ($s.Name -notmatch 'Distance to TjMax') {
                                $coreTemps += $val
                            }
                        }
                    }
                }
            } elseif ($hw.HardwareType -eq [LibreHardwareMonitor.Hardware.HardwareType]::GpuNvidia -or
                      $hw.HardwareType -eq [LibreHardwareMonitor.Hardware.HardwareType]::GpuAmd -or
                      $hw.HardwareType -eq [LibreHardwareMonitor.Hardware.HardwareType]::GpuIntel) {
                foreach ($s in $hw.Sensors) {
                    if ($s.SensorType -eq [LibreHardwareMonitor.Hardware.SensorType]::Temperature -and $null -ne $s.Value) {
                        $val = [math]::Round([double]$s.Value, 1)
                        if ($val -ge 20.0 -and $val -le 115.0 -and $null -eq $out.GpuTemp) {
                            $out.GpuTemp = $val
                        }
                    }
                }
            }
        }
        if ($null -ne $pkgTemp) { $out.CpuTemp = $pkgTemp }
        elseif ($coreTemps.Count -gt 0) { $out.CpuTemp = ($coreTemps | Measure-Object -Maximum).Maximum }
    } catch {}
    return $out
}

function Collect-FastTelemetry {
    $swAll = [System.Diagnostics.Stopwatch]::StartNew()
    $sw = [System.Diagnostics.Stopwatch]::StartNew()

    # 1. CPU Load + Disk Activity/Read/Write via single Get-Counter batch
    $cpuLoad = 0.0
    $diskMbps = 0.0
    $diskPct = 0.0
    $diskRead = 0.0
    $diskWrite = 0.0

    try {
        $cList = (Get-Counter `
            '\Processor Information(_Total)\% Processor Utility', `
            '\PhysicalDisk(_Total)\Disk Bytes/sec', `
            '\PhysicalDisk(_Total)\% Disk Time', `
            '\PhysicalDisk(_Total)\Disk Read Bytes/sec', `
            '\PhysicalDisk(_Total)\Disk Write Bytes/sec' `
            -ErrorAction SilentlyContinue).CounterSamples
        if ($cList) {
            foreach ($cs in $cList) {
                if ($cs.Path -match 'processor utility') { $cpuLoad = [math]::Round([math]::Min(100.0, [math]::Max(0.0, [double]$cs.CookedValue)), 1) }
                elseif ($cs.Path -match 'disk read bytes/sec') { $diskRead = [math]::Round([double]$cs.CookedValue / 1MB, 2) }
                elseif ($cs.Path -match 'disk write bytes/sec') { $diskWrite = [math]::Round([double]$cs.CookedValue / 1MB, 2) }
                elseif ($cs.Path -match 'disk bytes/sec') { $diskMbps = [math]::Round([double]$cs.CookedValue / 1MB, 2) }
                elseif ($cs.Path -match 'disk time') { $diskPct = [math]::Round([math]::Min(100.0, [math]::Max(0.0, [double]$cs.CookedValue)), 1) }
            }
        }
    } catch {}

    if ($cpuLoad -eq 0.0) {
        try {
            $pCpu = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'" -ErrorAction SilentlyContinue
            if ($pCpu -and $null -ne $pCpu.PercentProcessorTime) {
                $cpuLoad = [math]::Round([double]$pCpu.PercentProcessorTime, 1)
            }
        } catch {}
    }
    $tCounters = [math]::Round($sw.Elapsed.TotalSeconds, 2)
    $sw.Restart()

    # 2. CPU Temp (Priority 1: LHM real MSR sensor; Priority 2: ACPI Thermal Zone every 15s)
    $nowUnix = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    if (($nowUnix - $script:lastTempCheckTs) -ge 15 -or $null -eq $script:lastCpuTemp) {
        $script:lastTempCheckTs = $nowUnix
        $newTemp = $null
        $newSrc = $null

        $lhmVals = Read-LhmSensors
        if ($null -ne $lhmVals.CpuTemp) {
            $newTemp = $lhmVals.CpuTemp
            $newSrc = "LHM"
        }
        if ($null -ne $lhmVals.GpuTemp) {
            $script:lastGpuTemp = $lhmVals.GpuTemp
        }

        if ($null -eq $newTemp) {
            try {
                $tzc = (Get-Counter '\Thermal Zone Information(*)\Temperature' -ErrorAction SilentlyContinue).CounterSamples
                if ($tzc) {
                    $validTemps = @()
                    foreach ($t in $tzc) {
                        $deg = [math]::Round([double]$t.CookedValue - 273.15, 1)
                        if ($deg -ge 24.0 -and $deg -le 115.0) { $validTemps += $deg }
                    }
                    if ($validTemps.Count -gt 0) {
                        $newTemp = ($validTemps | Measure-Object -Maximum).Maximum
                        $newSrc = "ACPI"
                    }
                }
            } catch {}
        }
        if ($null -eq $newTemp -and ($nowUnix - $script:lastAcpiFailTs) -ge 60) {
            try {
                $acpi = Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue
                if ($acpi) {
                    $validAcpi = @()
                    foreach ($a in $acpi) {
                        $deg = [math]::Round(([double]$a.CurrentTemperature / 10.0) - 273.15, 1)
                        if ($deg -ge 24.0 -and $deg -le 115.0) { $validAcpi += $deg }
                    }
                    if ($validAcpi.Count -gt 0) {
                        $newTemp = ($validAcpi | Measure-Object -Maximum).Maximum
                        $newSrc = "ACPI"
                    }
                }
            } catch {}
            if ($null -eq $newTemp) { $script:lastAcpiFailTs = $nowUnix }
        }
        if ($null -ne $newTemp) {
            $script:lastCpuTemp = $newTemp
            $script:lastCpuTempSource = $newSrc
            if ($newTemp -ge 85.0 -and ($newSrc -eq "LHM" -or $newTemp -ne 27.9)) {
                $script:thermalHighCount++
            }
        }
    }
    $cpuTemp = $script:lastCpuTemp
    $tTemp = [math]::Round($sw.Elapsed.TotalSeconds, 2)
    $sw.Restart()

    # 3. RAM Live Usage (fast, zero WMIC)
    $totRamGb = 0.0; $freeRamGb = 0.0; $usedRamGb = 0.0; $usedRamPct = 0.0
    try {
        $comp = New-Object Microsoft.VisualBasic.Devices.ComputerInfo
        $totRamGb = [math]::Round($comp.TotalPhysicalMemory / 1GB, 1)
        $freeRamGb = [math]::Round($comp.AvailablePhysicalMemory / 1GB, 1)
        $usedRamGb = [math]::Round([math]::Max(0.0, $totRamGb - $freeRamGb), 1)
        if ($totRamGb -gt 0) { $usedRamPct = [math]::Round(($usedRamGb / $totRamGb) * 100.0, 1) }
    } catch {}

    # 4. Network Live Rate via netstat -e
    $rxKbps = 0.0; $txKbps = 0.0; $rxTotalGb = 0.0; $txTotalGb = 0.0
    $discards = 0; $errors = 0; $rxUnicast = 0; $txUnicast = 0
    try {
        $nsOut = netstat -e 2>$null
        if ($nsOut) {
            foreach ($nline in $nsOut) {
                $trim = $nline.Trim()
                if ($trim -match '^Bytes\s+(\d+)\s+(\d+)') {
                    $lRx = [double]$matches[1]
                    $lTx = [double]$matches[2]
                    $nowT = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() / 1000.0
                    if ($null -ne $script:prevNetRx -and $null -ne $script:prevNetTx -and $null -ne $script:prevNetTime) {
                        $dt = [math]::Max(0.5, $nowT - $script:prevNetTime)
                        if ($lRx -ge $script:prevNetRx) { $rxKbps = [math]::Round(($lRx - $script:prevNetRx) / $dt / 1024.0, 1) }
                        if ($lTx -ge $script:prevNetTx) { $txKbps = [math]::Round(($lTx - $script:prevNetTx) / $dt / 1024.0, 1) }
                        if ($rxKbps -gt $script:peakRxKbps) { $script:peakRxKbps = $rxKbps }
                        if ($txKbps -gt $script:peakTxKbps) { $script:peakTxKbps = $txKbps }
                    }
                    $rxTotalGb = [math]::Round($lRx / 1GB, 2)
                    $txTotalGb = [math]::Round($lTx / 1GB, 2)
                    $script:prevNetRx = $lRx
                    $script:prevNetTx = $lTx
                    $script:prevNetTime = $nowT
                } elseif ($trim -match '^Discards\s+(\d+)\s+(\d+)') {
                    $discards = [int]$matches[1] + [int]$matches[2]
                } elseif ($trim -match '^Errors\s+(\d+)\s+(\d+)') {
                    $errors = [int]$matches[1] + [int]$matches[2]
                } elseif ($trim -match '^Unicast packets\s+(\d+)\s+(\d+)') {
                    $rxUnicast = [int64]$matches[1]
                    $txUnicast = [int64]$matches[2]
                }
            }
        }
    } catch {}
    $tNet = [math]::Round($sw.Elapsed.TotalSeconds, 2)
    $sw.Restart()

    # 5. Active TCP Sockets (ESTABLISHED prioritized + LISTENING)
    $establishedSockets = @()
    $listeningSockets = @()
    try {
        $nsLines = netstat -ano -p tcp 2>$null
        if ($nsLines) {
            foreach ($line in $nsLines) {
                $parts = ($line.Trim() -split '\s+')
                if ($parts.Count -ge 5 -and ($parts[0] -eq 'TCP' -or $parts[0] -eq 'tcp')) {
                    $local = $parts[1]; $remote = $parts[2]; $state = $parts[3]
                    $procId = 0; [int]::TryParse($parts[4], [ref]$procId) | Out-Null
                    $lAddr = $local; $lPort = 0
                    if ($local -match '^(.*):(\d+)$') { $lAddr = $matches[1]; $lPort = [int]$matches[2] }
                    $rAddr = $remote; $rPort = 0
                    if ($remote -match '^(.*):(\d+)$') { $rAddr = $matches[1]; $rPort = [int]$matches[2] }
                    $sockObj = [PSCustomObject]@{
                        LocalAddress = $lAddr
                        LocalPort = $lPort
                        RemoteAddress = $rAddr
                        RemotePort = $rPort
                        State = $state
                        PID = $procId
                    }
                    if ($state -eq 'ESTABLISHED') {
                        if ($establishedSockets.Count -lt 25) { $establishedSockets += $sockObj }
                    } elseif ($state -eq 'LISTENING') {
                        if ($listeningSockets.Count -lt 20) { $listeningSockets += $sockObj }
                    }
                }
            }
            $establishedSockets = @($establishedSockets | Sort-Object { if ($_.RemoteAddress -like '127.*' -or $_.RemoteAddress -eq 'localhost') { 1 } else { 0 } })
        }
    } catch {}
    $activeSockets = @($establishedSockets) + @($listeningSockets)
    $tSockets = [math]::Round($sw.Elapsed.TotalSeconds, 2)
    $sw.Restart()

    # 6. Active Foreground Window
    $fg = Get-ForegroundWindowInfo
    $tWin = [math]::Round($sw.Elapsed.TotalSeconds, 2)

    $script:lastFastTimings = @{
        counters = $tCounters
        temp = $tTemp
        net = $tNet
        sockets = $tSockets
        win = $tWin
        total = [math]::Round($swAll.Elapsed.TotalSeconds, 2)
    }

    return [PSCustomObject]@{
        cpuLoadPct = $cpuLoad
        cpuTemp = $cpuTemp
        cpuTempSource = $script:lastCpuTempSource
        gpuTemp = $script:lastGpuTemp
        ram = [PSCustomObject]@{
            totalGb = $totRamGb
            freeGb = $freeRamGb
            usedGb = $usedRamGb
            usedPct = $usedRamPct
        }
        disk = [PSCustomObject]@{
            activityPct = $diskPct
            speedMbps = $diskMbps
            readMbps = $diskRead
            writeMbps = $diskWrite
        }
        network = [PSCustomObject]@{
            rxKbps = $rxKbps
            txKbps = $txKbps
            rxPeakKbps = $script:peakRxKbps
            txPeakKbps = $script:peakTxKbps
            rxTotalGb = $rxTotalGb
            txTotalGb = $txTotalGb
            discards = $discards
            errors = $errors
            rxUnicast = $rxUnicast
            txUnicast = $txUnicast
        }
        activeWindow = $fg.Title
        activeWindowPid = $fg.PID
        activeSockets = $activeSockets
        establishedSockets = $establishedSockets
        listeningSockets = $listeningSockets
    }
}

# Helper: Collect Slow Full Hardware Inventory (startup + every ~60s)
function Collect-FullInventory {
    # 1. Motherboard & BIOS via Registry
    $bios = Get-ItemProperty 'HKLM:\HARDWARE\DESCRIPTION\System\BIOS' -ErrorAction SilentlyContinue
    $boardMfg = if ($bios.BaseBoardManufacturer) { $bios.BaseBoardManufacturer } else { $bios.SystemManufacturer }
    $boardProd = if ($bios.BaseBoardProduct -and $bios.BaseBoardProduct -ne 'Default string') { $bios.BaseBoardProduct } else { $bios.SystemProductName }
    $biosVer = if ($bios.BIOSVersion) { $bios.BIOSVersion } else { $bios.BaseBoardVersion }

    # 2. CPU Specs via Registry + CIM
    $cpuReg = Get-ItemProperty 'HKLM:\HARDWARE\DESCRIPTION\System\CentralProcessor\0' -ErrorAction SilentlyContinue
    $cpuName = if ($cpuReg.ProcessorNameString) { $cpuReg.ProcessorNameString.Trim() } else { $env:PROCESSOR_IDENTIFIER }
    $baseMhz = if ($cpuReg.'~MHz') { [int]$cpuReg.'~MHz' } else { 0 }
    $threads = [int]$env:NUMBER_OF_PROCESSORS
    $cores = $threads
    try {
        $cpuCim = Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cpuCim) {
            if ($cpuCim.NumberOfCores) { $cores = [int]$cpuCim.NumberOfCores }
            if ($cpuCim.NumberOfLogicalProcessors) { $threads = [int]$cpuCim.NumberOfLogicalProcessors }
            if ($cpuCim.MaxClockSpeed) { $baseMhz = [int]$cpuCim.MaxClockSpeed }
        }
    } catch {}

    # 3. OS Version via Registry (Win 10 & Win 11 accurate build)
    $osCaption = "Windows OS"; $dispVer = ""; $buildNum = 0; $ubr = ""
    $cv = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction SilentlyContinue
    if ($cv) {
        $pName = [string]$cv.ProductName
        if ($cv.CurrentMajorVersionNumber -ge 10 -and [int]$cv.CurrentBuildNumber -ge 22000) {
            $pName = $pName -replace 'Windows 10', 'Windows 11'
        }
        $osCaption = $pName
        $dispVer = [string]$cv.DisplayVersion
        $buildNum = [int]$cv.CurrentBuild
        $ubr = [string]$cv.UBR
    }

    # 4. System Uptime
    $uptimeSec = 0
    try {
        $uSample = (Get-Counter '\System\System Up Time' -ErrorAction SilentlyContinue).CounterSamples[0]
        if ($uSample -and $uSample.CookedValue -gt 0) { $uptimeSec = [int]$uSample.CookedValue }
    } catch {}
    if ($uptimeSec -le 0) {
        try {
            $osCim = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
            if ($osCim -and $osCim.LastBootUpTime) {
                $uptimeSec = [int]((Get-Date) - $osCim.LastBootUpTime).TotalSeconds
            }
        } catch {}
    }

    # 5. RAM Summary & Modules via CIM (Zero WMIC)
    $comp = New-Object Microsoft.VisualBasic.Devices.ComputerInfo
    $totRamGb = [math]::Round($comp.TotalPhysicalMemory / 1GB, 1)
    $freeRamGb = [math]::Round($comp.AvailablePhysicalMemory / 1GB, 1)
    $usedRamGb = [math]::Round([math]::Max(0.0, $totRamGb - $freeRamGb), 1)
    $usedRamPct = if ($totRamGb -gt 0) { [math]::Round(($usedRamGb / $totRamGb) * 100, 1) } else { 0 }

    $cacheBytes = 0; $commitBytes = 0; $commitLimitBytes = 0
    try {
        $mCounters = (Get-Counter '\Memory\Cache Bytes', '\Memory\Committed Bytes', '\Memory\Commit Limit' -ErrorAction SilentlyContinue).CounterSamples
        foreach ($mc in $mCounters) {
            if ($mc.Path -match 'cache bytes') { $cacheBytes = [double]$mc.CookedValue }
            elseif ($mc.Path -match 'committed bytes') { $commitBytes = [double]$mc.CookedValue }
            elseif ($mc.Path -match 'commit limit') { $commitLimitBytes = [double]$mc.CookedValue }
        }
    } catch {}

    $isDdr5 = ($cpuName -match '14100|14400|14700|13420|13700|Ryzen 7|DDR5')
    $defaultRamType = if ($isDdr5) { "DDR5" } else { "DDR4" }
    $defaultRamSpeed = if ($isDdr5) { 4800 } else { 3200 }

    $memModules = @()
    try {
        $chips = Get-CimInstance Win32_PhysicalMemory -ErrorAction SilentlyContinue
        if ($chips) {
            $sIdx = 1
            foreach ($c in $chips) {
                $cCap = if ($c.Capacity) { [math]::Round([double]$c.Capacity / 1GB, 1) } else { 0.0 }
                $cSpd = if ($c.ConfiguredClockSpeed -and [int]$c.ConfiguredClockSpeed -gt 0) { [int]$c.ConfiguredClockSpeed } elseif ($c.Speed -and [int]$c.Speed -gt 0) { [int]$c.Speed } else { $defaultRamSpeed }
                $smType = $defaultRamType
                if ($c.SMBIOSMemoryType -eq 34) { $smType = "DDR5" }
                elseif ($c.SMBIOSMemoryType -eq 26) { $smType = "DDR4" }
                elseif ($c.SMBIOSMemoryType -eq 24) { $smType = "DDR3" }
                $cLoc = if ($c.DeviceLocator) { $c.DeviceLocator.Trim() } else { "DIMM $sIdx" }
                $cBank = if ($c.BankLabel) { $c.BankLabel.Trim() } else { "Channel $([char](64 + $sIdx))" }
                $cMfg = if ($c.Manufacturer) { $c.Manufacturer.Trim() } else { "Physical RAM" }
                $cPart = if ($c.PartNumber) { $c.PartNumber.Trim() } else { "$smType-$cSpd" }
                if ($cCap -gt 0) {
                    $memModules += [PSCustomObject]@{
                        slot = $cLoc
                        bank = $cBank
                        capacityGb = $cCap
                        speedMhz = $cSpd
                        manufacturer = $cMfg
                        partNumber = $cPart
                        type = "$smType Active"
                    }
                    $sIdx++
                }
            }
        }
    } catch {}

    # 6. Per-Core Loads
    $coreLoads = @()
    try {
        $pCounters = (Get-Counter '\Processor(*)\% Processor Time' -ErrorAction SilentlyContinue).CounterSamples
        foreach ($c in $pCounters) {
            if ($c.Path -match '\\processor\((.+)\)\\% processor time') {
                $inst = $matches[1]
                if ($inst -ne '_total') {
                    $cNum = 0
                    if ([int]::TryParse($inst, [ref]$cNum)) {
                        $coreLoads += [PSCustomObject]@{ Core = $cNum; LoadPct = [math]::Round([double]$c.CookedValue, 1) }
                    }
                }
            }
        }
    } catch {}
    $coreLoads = @($coreLoads | Sort-Object Core)

    # 7. Physical Disks & Partitions (Zero WMIC)
    $physicalDisks = @()
    try {
        $wDisks = Get-CimInstance Win32_DiskDrive -ErrorAction SilentlyContinue
        if ($wDisks) {
            foreach ($wd in $wDisks) {
                $mName = if ($wd.Model) { $wd.Model.Trim() } else { "Physical Storage Disk" }
                $sz = if ($wd.Size) { [math]::Round([double]$wd.Size / 1GB, 1) } else { 0.0 }
                $iface = if ($mName -match 'NVMe') { 'NVMe PCIe M.2 SSD' } elseif ($mName -match 'ST1000|BARRACUDA|WD|SEAGATE|TOSHIBA|HDD') { '3.5" SATA HDD' } elseif ($mName -match 'SSD') { '2.5" SATA SSD' } else { 'Fixed Storage' }
                $physicalDisks += [PSCustomObject]@{
                    index = [int]$wd.Index
                    model = $mName
                    sizeGb = $sz
                    interface = $iface
                    mediaType = if ($wd.MediaType) { $wd.MediaType } else { 'Fixed hard disk media' }
                    status = if ($wd.Status) { $wd.Status } else { 'OK' }
                }
            }
        }
    } catch {}

    $drives = @()
    try {
        $parts = Get-Partition -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter }
        if ($parts) {
            foreach ($p in $parts) {
                $dl = "$($p.DriveLetter):"
                $vol = Get-Volume -DriveLetter $p.DriveLetter -ErrorAction SilentlyContinue
                $totD = [math]::Round($p.Size / 1GB, 1)
                $freeD = if ($vol -and $vol.SizeRemaining) { [math]::Round($vol.SizeRemaining / 1GB, 1) } else { 0.0 }
                $usedD = [math]::Round([math]::Max(0.0, $totD - $freeD), 1)
                $pctD = if ($totD -gt 0) { [math]::Round(($usedD / $totD) * 100, 1) } else { 0 }
                $drives += [PSCustomObject]@{
                    drive = $dl
                    label = if ($vol -and $vol.FileSystemLabel) { $vol.FileSystemLabel } else { 'Local Disk' }
                    fileSystem = if ($vol -and $vol.FileSystem) { $vol.FileSystem } else { 'NTFS' }
                    totalGb = $totD
                    freeGb = $freeD
                    usedGb = $usedD
                    usedPct = $pctD
                    diskIndex = [int]$p.DiskNumber
                }
            }
        }
    } catch {}
    if ($drives.Count -eq 0) {
        try {
            foreach ($d in [System.IO.DriveInfo]::GetDrives()) {
                if ($d.DriveType -eq 'Fixed' -and $d.IsReady) {
                    $totD = [math]::Round($d.TotalSize / 1GB, 1)
                    $freeD = [math]::Round($d.AvailableFreeSpace / 1GB, 1)
                    $usedD = [math]::Round([math]::Max(0.0, $totD - $freeD), 1)
                    $pctD = if ($totD -gt 0) { [math]::Round(($usedD / $totD) * 100, 1) } else { 0 }
                    $drives += [PSCustomObject]@{
                        drive = $d.Name.TrimEnd('\')
                        label = if ($d.VolumeLabel) { $d.VolumeLabel } else { 'Local Disk' }
                        fileSystem = $d.DriveFormat
                        totalGb = $totD
                        freeGb = $freeD
                        usedGb = $usedD
                        usedPct = $pctD
                        diskIndex = 0
                    }
                }
            }
        } catch {}
    }

    # 8. GPUs via Registry + optional nvidia-smi
    $gpus = @()
    try {
        $videoKeys = Get-ChildItem 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue
        foreach ($k in $videoKeys) {
            $props = Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue
            if ($props.DriverDesc) {
                $mem = $props."HardwareInformation.qwMemorySize"
                if (-not $mem) { $mem = $props.HardwareInformation_MemorySize }
                $vramGb = if ($mem) { [math]::Round([double]$mem / 1GB, 1) } else { 0 }
                $gname = $props.DriverDesc
                $isDiscrete = ($gname -match 'RTX|GTX|Radeon RX|GeForce|Arc A|Quadro') -and -not ($gname -match 'UHD|HD Graphics|Iris|Radeon\(TM\) Graphics')
                $gpus += [PSCustomObject]@{
                    Name = $gname
                    VRAM_GB = $vramGb
                    DriverVersion = $props.DriverVersion
                    IsDiscrete = $isDiscrete
                }
            }
        }
    } catch {}

    $gpuSmi = @()
    try {
        $smiRaw = & nvidia-smi --query-gpu=temperature.gpu,name,power.draw,fan.speed --format=csv,noheader,nounits 2>$null
        if ($smiRaw) {
            foreach ($line in @($smiRaw)) {
                $parts = $line -split ',\s*'
                if ($parts.Count -ge 4) {
                    $t = if ($parts[0] -ne '[N/A]' -and $parts[0].Trim() -ne '') { [double]$parts[0] } else { $null }
                    $pw = if ($parts[2] -ne '[N/A]' -and $parts[2].Trim() -ne '') { [double]$parts[2] } else { $null }
                    $fan = if ($parts[3] -ne '[N/A]' -and $parts[3].Trim() -ne '') { [double]$parts[3] } else { $null }
                    $gpuSmi += [PSCustomObject]@{ TempC = $t; Name = $parts[1].Trim(); PowerW = $pw; FanPct = $fan }
                }
            }
        }
    } catch {}

    # 9. Battery (Laptop vs Desktop)
    $batObj = [PSCustomObject]@{ HasBattery = $false; Voltage = 0.0; Percent = 100 }
    try {
        $bat = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($bat) {
            $batObj = [PSCustomObject]@{
                HasBattery = $true
                Voltage = if ($bat.DesignVoltage) { [math]::Round([double]$bat.DesignVoltage / 1000.0, 2) } else { 0.0 }
                Percent = if ($null -ne $bat.EstimatedChargeRemaining) { [int]$bat.EstimatedChargeRemaining } else { 100 }
            }
        }
    } catch {}

    # 10. Top Processes (GUI user apps prioritized + Top RAM)
    $allProcsList = Get-Process -ErrorAction SilentlyContinue
    $totalProcs = if ($allProcsList) { $allProcsList.Count } else { 0 }
    $totalThreads = 0
    if ($allProcsList) {
        foreach ($ap in $allProcsList) { try { $totalThreads += $ap.Threads.Count } catch {} }
    }

    $friendlyAppNames = @{
        'chrome' = 'Google Chrome'; 'msedge' = 'Microsoft Edge'; 'firefox' = 'Mozilla Firefox'
        'excel' = 'Microsoft Excel'; 'winword' = 'Microsoft Word'; 'powerpnt' = 'Microsoft PowerPoint'
        'notepad' = 'Notepad'; 'code' = 'Visual Studio Code'; 'anydesk' = 'AnyDesk Remote'
        'discord' = 'Discord'; 'telegram' = 'Telegram'; 'whatsapp' = 'WhatsApp Desktop'
        'vlc' = 'VLC Media Player'; 'acrobat' = 'Adobe Acrobat Reader'
    }
    $systemSessionProcs = @(
        'svchost','dwm','csrss','lsass','smss','winlogon','fontdrvhost',
        'searchhost','startmenuexperiencehost','textinputhost','securityhealthsystray',
        'ctfmon','runtimebroker','backgroundtaskhost','shellexperiencehost',
        'sihost','taskhostw','conhost','dllhost','spoolsv'
    )

    $topProcs = @(); $seenGui = @{}; $addedPids = @{}
    if ($allProcsList) {
        $userApps = $allProcsList | Where-Object { $_.SessionId -gt 0 -and $systemSessionProcs -notcontains $_.ProcessName.ToLower() } | Sort-Object WorkingSet64 -Descending
        foreach ($p in $userApps) {
            $procId = [int]$p.Id
            $pNameLower = $p.ProcessName.ToLower()
            $wTitle = try { [string]$p.MainWindowTitle } catch { "" }
            $desc = try { $p.Description } catch { "" }
            if (-not $desc -and $friendlyAppNames.ContainsKey($pNameLower)) { $desc = $friendlyAppNames[$pNameLower] }
            if (-not $desc) { $desc = $p.ProcessName }
            $hasWin = ($wTitle -and $wTitle.Trim() -ne "") -or $friendlyAppNames.ContainsKey($pNameLower)
            $finalWinTitle = if ($wTitle -and $wTitle.Trim() -ne "") { $wTitle.Trim() } elseif ($friendlyAppNames.ContainsKey($pNameLower)) { $friendlyAppNames[$pNameLower] } else { "" }
            if ($hasWin -and -not $seenGui.ContainsKey($pNameLower)) {
                $seenGui[$pNameLower] = $true; $addedPids[$procId] = $true
                $stStr = ""; try { $stStr = $p.StartTime.ToString('HH:mm:ss') } catch {}
                $topProcs += [PSCustomObject]@{
                    Id = $procId; PID = $procId; Name = $p.ProcessName; AppName = $desc
                    WindowTitle = $finalWinTitle; RAM_MB = [math]::Round($p.WorkingSet64 / 1MB, 1)
                    CPU = 0.0; CPU_Pct = 0.0; CPU_Sec = if ($p.CPU) { [math]::Round($p.CPU, 1) } else { 0.0 }
                    Disk_MB = 0.0; NetConns = 0; NetPorts = ""; User = $env:USERNAME; StartTime = $stStr; HasWindow = $true
                }
            }
        }
        foreach ($p in ($allProcsList | Sort-Object WorkingSet64 -Descending)) {
            if ($topProcs.Count -ge 35) { break }
            $procId = [int]$p.Id
            if ($addedPids.ContainsKey($procId)) { continue }
            $addedPids[$procId] = $true
            $wTitle = try { [string]$p.MainWindowTitle } catch { "" }
            $desc = try { $p.Description } catch { "" }
            if (-not $desc) { $desc = $p.ProcessName }
            $stStr = ""; try { $stStr = $p.StartTime.ToString('HH:mm:ss') } catch {}
            $topProcs += [PSCustomObject]@{
                Id = $procId; PID = $procId; Name = $p.ProcessName; AppName = $desc
                WindowTitle = $wTitle; RAM_MB = [math]::Round($p.WorkingSet64 / 1MB, 1)
                CPU = 0.0; CPU_Pct = 0.0; CPU_Sec = if ($p.CPU) { [math]::Round($p.CPU, 1) } else { 0.0 }
                Disk_MB = 0.0; NetConns = 0; NetPorts = ""; User = ""; StartTime = $stStr; HasWindow = [bool]($wTitle -ne "")
            }
        }
    }

    # 11. Windows Event Logs (System, Application, and Security if elevated)
    $events = @()
    try {
        $recentEvents = Get-WinEvent -FilterHashtable @{LogName=@('System', 'Application')} -MaxEvents 15 -ErrorAction SilentlyContinue
        if ($recentEvents) {
            foreach ($e in $recentEvents) {
                $events += [PSCustomObject]@{
                    Time = $e.TimeCreated.ToString('HH:mm:ss')
                    Date = $e.TimeCreated.ToString('yyyy-MM-dd')
                    Log = $e.LogName
                    Source = $e.ProviderName
                    EventId = $e.Id
                    Level = if ($e.LevelDisplayName) { $e.LevelDisplayName } else { 'Information' }
                    Message = if ($e.Message) { ($e.Message.Trim() -replace '[\r\n]+', ' ') } else { '' }
                }
            }
        }
    } catch {}
    try {
        $secEvents = Get-WinEvent -FilterHashtable @{LogName='Security'} -MaxEvents 5 -ErrorAction SilentlyContinue
        if ($secEvents) {
            foreach ($e in $secEvents) {
                $events += [PSCustomObject]@{
                    Time = $e.TimeCreated.ToString('HH:mm:ss')
                    Date = $e.TimeCreated.ToString('yyyy-MM-dd')
                    Log = 'Security'
                    Source = $e.ProviderName
                    EventId = $e.Id
                    Level = if ($e.LevelDisplayName) { $e.LevelDisplayName } else { 'Information' }
                    Message = if ($e.Message) { ($e.Message.Trim() -replace '[\r\n]+', ' ') } else { '' }
                }
            }
        }
    } catch {}

    # 12. Preventive Health (Cached every 10 minutes to avoid 10s StorageReliability delay every 60s)
    $nowUnixPh = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    if ($null -eq $script:cachedPrevHealth -or ($nowUnixPh - $script:lastPrevHealthTs) -ge 600) {
        $script:lastPrevHealthTs = $nowUnixPh
        $since7d = (Get-Date).AddDays(-7)
    $kpCount = 0; $kpLast = ""
    try {
        $kpEvents = Get-WinEvent -FilterHashtable @{LogName='System'; Id=@(41, 6008); StartTime=$since7d} -MaxEvents 20 -ErrorAction SilentlyContinue
        if ($kpEvents) {
            $kpArr = @($kpEvents)
            $kpCount = $kpArr.Count
            $kpLast = $kpArr[0].TimeCreated.ToString('yyyy-MM-dd HH:mm')
        }
    } catch {}

    $wheaCount = 0; $bsodCount = 0
    try {
        $wheaEvents = Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-WHEA-Logger'; StartTime=$since7d} -MaxEvents 20 -ErrorAction SilentlyContinue
        if ($wheaEvents) { $wheaCount = @($wheaEvents).Count }
    } catch {}
    try {
        $bsodEvents = Get-WinEvent -FilterHashtable @{LogName='System'; Id=1001; StartTime=$since7d} -MaxEvents 10 -ErrorAction SilentlyContinue
        if ($bsodEvents) {
            $bsodCount = @($bsodEvents | Where-Object { $_.ProviderName -match 'BugCheck|WER' }).Count
        }
    } catch {}

    # Battery Health % (Laptops)
    $batHealthPct = $null; $batDesign = $null; $batFull = $null
    if ($batObj.HasBattery) {
        try {
            $bStat = Get-CimInstance -Namespace root/wmi -ClassName BatteryStaticData -ErrorAction SilentlyContinue | Select-Object -First 1
            $bFull = Get-CimInstance -Namespace root/wmi -ClassName BatteryFullChargedCapacity -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($bStat -and $bFull -and $bStat.DesignedCapacity -gt 0 -and $bFull.FullChargedCapacity -gt 0) {
                $batDesign = [int]$bStat.DesignedCapacity
                $batFull = [int]$bFull.FullChargedCapacity
                $batHealthPct = [math]::Round([math]::Min(100.0, ($batFull / $batDesign) * 100.0), 1)
            }
        } catch {}
    }

    # SSD / Disk Reliability & Wear Level
    $diskHealthItems = @()
    $maxWearPct = 0
    $totalDiskErrors = 0
    try {
        $pDisks = Get-PhysicalDisk -ErrorAction SilentlyContinue
        if ($pDisks) {
            foreach ($pd in $pDisks) {
                $rel = $pd | Get-StorageReliabilityCounter -ErrorAction SilentlyContinue
                $wear = if ($rel -and $null -ne $rel.Wear) { [int]$rel.Wear } else { $null }
                $rErr = if ($rel -and $null -ne $rel.ReadErrorsTotal) { [int64]$rel.ReadErrorsTotal } else { 0 }
                $wErr = if ($rel -and $null -ne $rel.WriteErrorsTotal) { [int64]$rel.WriteErrorsTotal } else { 0 }
                $dTemp = if ($rel -and $null -ne $rel.Temperature -and $rel.Temperature -gt 0) { [int]$rel.Temperature } else { $null }
                if ($null -ne $wear -and $wear -gt $maxWearPct) { $maxWearPct = $wear }
                $totalDiskErrors += ($rErr + $wErr)
                $diskHealthItems += [PSCustomObject]@{
                    name = $pd.FriendlyName
                    healthStatus = [string]$pd.HealthStatus
                    wearPct = $wear
                    tempC = $dTemp
                    readErrors = $rErr
                    writeErrors = $wErr
                }
            }
        }
    } catch {}

    $reasons = @()
    $healthScore = "HEALTHY"
    if ($kpCount -ge 2 -or $wheaCount -ge 1 -or $bsodCount -ge 1 -or $totalDiskErrors -gt 0) {
        $healthScore = "CRITICAL"
    } elseif ($kpCount -eq 1 -or $script:thermalHighCount -ge 3 -or ($null -ne $batHealthPct -and $batHealthPct -lt 45) -or $maxWearPct -ge 80) {
        $healthScore = "WARNING"
    }
    if ($kpCount -gt 0) { $reasons += "Mati mendadak (Kernel-Power 41/6008): ${kpCount}x (7 hari)" }
    if ($wheaCount -gt 0) { $reasons += "WHEA Hardware Error: ${wheaCount}x (7 hari)" }
    if ($bsodCount -gt 0) { $reasons += "Blue Screen (BSOD): ${bsodCount}x (7 hari)" }
    if ($totalDiskErrors -gt 0) { $reasons += "Disk Read/Write Errors: $totalDiskErrors" }
    if ($null -ne $batHealthPct -and $batHealthPct -lt 45) { $reasons += "Kesehatan baterai rendah: ${batHealthPct}%" }
    if ($maxWearPct -ge 80) { $reasons += "Keausan SSD tinggi: ${maxWearPct}%" }
    if ($script:thermalHighCount -gt 0) { $reasons += "Suhu >=85C terdeteksi ${script:thermalHighCount}x" }

        $script:cachedPrevHealth = [PSCustomObject]@{
            score = $healthScore
            reasons = $reasons
            unexpectedShutdowns7d = $kpCount
            lastUnexpectedShutdown = $kpLast
            wheaErrors7d = $wheaCount
            bsod7d = $bsodCount
            thermalHighCount = $script:thermalHighCount
            batteryHealthPct = $batHealthPct
            maxDiskWearPct = $maxWearPct
            totalDiskErrors = $totalDiskErrors
            disks = $diskHealthItems
        }
    }
    $prevHealth = $script:cachedPrevHealth
    if ($prevHealth) {
        $prevHealth.thermalHighCount = $script:thermalHighCount
    }

    return [PSCustomObject]@{
        Board = [PSCustomObject]@{ Manufacturer = $boardMfg; Product = $boardProd; BIOSVersion = $biosVer }
        CPU = [PSCustomObject]@{ Name = $cpuName; Cores = $cores; Threads = $threads; MaxClockMhz = $baseMhz; BaseMhz = $baseMhz; L3CacheKb = 0; CurrentVoltage = $null }
        RAM_Summary = [PSCustomObject]@{
            Total = $totRamGb; Free = $freeRamGb; Used = $usedRamGb; Pct = $usedRamPct
            CacheGb = [math]::Round($cacheBytes / 1GB, 2)
            CommittedGb = [math]::Round($commitBytes / 1GB, 1)
            CommitLimitGb = [math]::Round($commitLimitBytes / 1GB, 1)
        }
        RAM_Modules = $memModules
        PhysicalDisks = $physicalDisks
        Partitions = $drives
        GPUs = $gpus
        GpuSmi = $gpuSmi
        Battery = $batObj
        OS = [PSCustomObject]@{ ProductName = $osCaption; DisplayVersion = $dispVer; CurrentBuild = $buildNum; UBR = $ubr }
        UptimeSeconds = $uptimeSec
        CoreLoads = $coreLoads
        TopProcesses = $topProcs
        Events = $events
        TasksSummary = [PSCustomObject]@{ TotalProcesses = $totalProcs; TotalThreads = $totalThreads }
        PreventiveHealth = $prevHealth
    }
}

# ==============================================================================
# MAIN PERSISTENT TELEMETRY PUSH LOOP
# ==============================================================================
$cycle = 0
$inventoryEveryCycles = [math]::Max(1, [int][math]::Round(60.0 / $intervalSec))
$wasConnected = $false
$hasConnectedOnce = $false
$consecutiveFailures = 0

$agentStartTime = Get-Date
if (-not $TestOnce -and -not $DryRun) {
    Write-AgentLog -Level "INFO" -Message "Agent started (Node=$nodeId, Server=$endpointUrl, Interval=${intervalSec}s)"
}

while ($true) {
    $loopStart = Get-Date
    if (-not $TestOnce -and -not $DryRun -and $loopStart.Hour -eq 3 -and $loopStart.Minute -eq 0 -and (($loopStart - $agentStartTime).TotalMinutes -ge 60)) {
        Write-AgentLog -Level "INFO" -Message "Daily 03:00 maintenance exit for clean memory refresh"
        if ($script:lhmComputer) { try { $script:lhmComputer.Close() } catch {} }
        exit 0
    }
    $currentJson = $null
    try {
        $fast = Collect-FastTelemetry
        $inv = $null
        if ($cycle -eq 0 -or ($cycle % $inventoryEveryCycles) -eq 0 -or $TestOnce -or $DryRun) {
            $inv = Collect-FullInventory
        }

        $nowSec = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        if ($null -eq $script:cachedLanIp -or ($nowSec - $script:lastLanIpTs) -ge 60) {
            $script:cachedLanIp = Get-LocalLanIP
            $script:lastLanIpTs = $nowSec
        }

        $payloadObj = [PSCustomObject]@{
            nodeId = $nodeId
            hostname = $hostName
            localIp = $script:cachedLanIp
            username = $env:USERNAME
            timestamp = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
            fast = $fast
            inventory = $inv
        }

        $currentJson = $payloadObj | ConvertTo-Json -Depth 6 -Compress

        if ($DryRun) {
            Write-Output $currentJson
            exit 0
        }

        $swHttp = [System.Diagnostics.Stopwatch]::StartNew()
        $resp = Send-AgentPayload -JsonBody $currentJson
        $tHttp = [math]::Round($swHttp.Elapsed.TotalSeconds, 2)

        $cycleElapsed = ((Get-Date) - $loopStart).TotalSeconds
        if (-not $TestOnce -and -not $DryRun -and $null -eq $inv -and $cycleElapsed -gt 3.5) {
            $tm = $script:lastFastTimings
            Write-AgentLog -Level "WARN" -Message ("Slow cycle ({0:N2}s): counters={1}s, temp={2}s, net={3}s, sockets={4}s, win={5}s, http={6}s" -f $cycleElapsed, $tm.counters, $tm.temp, $tm.net, $tm.sockets, $tm.win, $tHttp)
        }

        if (-not $hasConnectedOnce -and -not $TestOnce) {
            $hasConnectedOnce = $true
            Write-AgentLog -Level "INFO" -Message "First telemetry push accepted by server ($endpointUrl)"
        } elseif (-not $wasConnected -and $consecutiveFailures -gt 0 -and -not $TestOnce) {
            Write-AgentLog -Level "INFO" -Message "Reconnected to server after $consecutiveFailures failed attempt(s)"
        }
        $wasConnected = $true
        $consecutiveFailures = 0

        if ($resp -and $resp.interval) {
            $newInt = [math]::Max(2.0, [double]$resp.interval)
            if ($newInt -ne $intervalSec) {
                $intervalSec = $newInt
                $inventoryEveryCycles = [math]::Max(1, [int][math]::Round(60.0 / $intervalSec))
                Write-AgentLog -Level "INFO" -Message "Interval updated by server policy to ${intervalSec}s"
            }
        }

        if ($TestOnce) {
            Write-Output "OK: Connected to $endpointUrl as $nodeId"
            exit 0
        }
    } catch {
        if ($TestOnce) {
            Write-Host "FAILED: $($_.Exception.Message)" -ForegroundColor Red
            exit 2
        }
        $consecutiveFailures++
        if ($wasConnected -or $consecutiveFailures -eq 1 -or ($consecutiveFailures % 20) -eq 0) {
            Write-AgentLog -Level "WARN" -Message "Push failed (attempt #$consecutiveFailures): $($_.Exception.Message)"
        }
        $wasConnected = $false
    }

    $cycle++
    $elapsed = ((Get-Date) - $loopStart).TotalSeconds
    $sleepSec = [math]::Max(0.5, $intervalSec - $elapsed)
    Start-Sleep -Milliseconds ([int]($sleepSec * 1000))
}

