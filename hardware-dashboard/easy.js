/**
 * Easy Mode - SIEM Unified NOC & Endpoint Telemetry
 * Lightweight, Dense, Zero-Bloat Live Telemetry Consumer
 */

let activeNodeId = null;
let registeredNodes = [];
let serverLanUrl = `${window.location.protocol}//${window.location.hostname}:${window.location.port || '8088'}`;
let pollTimer = null;
let streamActive = true;
let easySortCol = 'ram';
let easySortDir = 'desc';
let cachedProcs = [];
let cachedEvents = [];
let cachedAlerts = [];
let easyCurrentBottomTab = 'events';
let easyEventsFilter = 'ALL';
let easyCurrentSocketTab = 'est';
let cachedSocketsEst = [];
let cachedSocketsListen = [];

const easyCardFlipState = { cpu: false, ram: false, storage: false, network: false };
const nodeSessionStats = {};

function toggleEasyCardFlip(cardKey) {
  easyCardFlipState[cardKey] = !easyCardFlipState[cardKey];
  const isBack = !!easyCardFlipState[cardKey];
  const frontEl = document.getElementById(`card-${cardKey}-front`);
  const backEl = document.getElementById(`card-${cardKey}-back`);
  const btnEl = document.getElementById(`btn-flip-${cardKey}`);
  if (frontEl) frontEl.classList.toggle('hidden', isBack);
  if (backEl) backEl.classList.toggle('hidden', !isBack);
  if (btnEl) {
    btnEl.innerText = isBack ? 'Ringkas ↺' : 'Detail ↻';
    btnEl.classList.toggle('bg-[#0A0A0A]', isBack);
    btnEl.classList.toggle('text-white', isBack);
    btnEl.classList.toggle('border-[#0A0A0A]', isBack);
  }
}
window.toggleEasyCardFlip = toggleEasyCardFlip;

function pushStatSample(bucket, val) {
  if (val == null || Number.isNaN(Number(val))) return;
  const n = Number(val);
  if (bucket.count === 0) {
    bucket.min = n;
    bucket.max = n;
    bucket.sum = n;
    bucket.count = 1;
  } else {
    if (n < bucket.min) bucket.min = n;
    if (n > bucket.max) bucket.max = n;
    bucket.sum += n;
    bucket.count += 1;
  }
}

function makeEmptyStatBucket() {
  return { min: null, max: null, sum: 0, count: 0 };
}

function getOrUpdateNodeSessionStats(nodeId, metrics) {
  if (!nodeId) return null;
  if (!nodeSessionStats[nodeId]) {
    const st = {
      cpuLoad: makeEmptyStatBucket(),
      cpuTemp: makeEmptyStatBucket(),
      ramPct: makeEmptyStatBucket(),
      ramUsed: makeEmptyStatBucket(),
      diskAct: makeEmptyStatBucket(),
      diskRead: makeEmptyStatBucket(),
      diskWrite: makeEmptyStatBucket(),
      netRx: makeEmptyStatBucket(),
      netTx: makeEmptyStatBucket(),
      seededFromTs: false
    };
    const ts = metrics.ts || {};
    if (Array.isArray(ts.cpu)) ts.cpu.forEach(v => pushStatSample(st.cpuLoad, v));
    if (Array.isArray(ts.ram)) ts.ram.forEach(v => pushStatSample(st.ramPct, v));
    if (Array.isArray(ts.disk)) ts.disk.forEach(v => pushStatSample(st.diskAct, v));
    if (Array.isArray(ts.net_rx)) ts.net_rx.forEach(v => pushStatSample(st.netRx, v));
    if (Array.isArray(ts.net_tx)) ts.net_tx.forEach(v => pushStatSample(st.netTx, v));
    st.seededFromTs = true;
    nodeSessionStats[nodeId] = st;
  }
  const st = nodeSessionStats[nodeId];
  pushStatSample(st.cpuLoad, metrics.cpuLoad);
  if (metrics.cpuTemp != null && metrics.cpuTemp > 0) pushStatSample(st.cpuTemp, metrics.cpuTemp);
  pushStatSample(st.ramPct, metrics.ramPct);
  pushStatSample(st.ramUsed, metrics.ramUsed);
  pushStatSample(st.diskAct, metrics.diskAct);
  pushStatSample(st.diskRead, metrics.diskRead);
  pushStatSample(st.diskWrite, metrics.diskWrite);
  pushStatSample(st.netRx, metrics.rxVal);
  pushStatSample(st.netTx, metrics.txVal);
  return st;
}

function fmtMinAvgMax(b, dec = 1, unit = '') {
  if (!b || b.count === 0 || b.min == null) return '—';
  const avg = b.sum / b.count;
  return `${b.min.toFixed(dec)} / ${avg.toFixed(dec)} / ${b.max.toFixed(dec)}${unit}`;
}

function fmtAvgMax(b, dec = 1, unit = '') {
  if (!b || b.count === 0 || b.max == null) return '—';
  const avg = b.sum / b.count;
  return `${avg.toFixed(dec)} / ${b.max.toFixed(dec)}${unit}`;
}

function sortEasyProcs(col) {
  if (easySortCol === col) {
    easySortDir = easySortDir === 'desc' ? 'asc' : 'desc';
  } else {
    easySortCol = col;
    easySortDir = (col === 'name' || col === 'pid') ? 'asc' : 'desc';
  }
  renderEasyProcs(cachedProcs);
}
window.sortEasyProcs = sortEasyProcs;

// Save preferred mode in browser localStorage
function savePreferredMode(mode) {
  try {
    localStorage.setItem('preferred_siem_mode', mode);
  } catch (e) { }
}

// Initialize Theme
function initTheme() {
  const saved = localStorage.getItem('theme') || 'light';
  document.documentElement.setAttribute('data-theme', saved);
  updateThemeIcon(saved);
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') || 'light';
  const next = current === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('theme', next);
  updateThemeIcon(next);
}

function updateThemeIcon(theme) {
  const icon = document.getElementById('theme-icon-svg');
  if (!icon) return;
  if (theme === 'dark') {
    icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"></path>';
  } else {
    icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"></path>';
  }
}

// Background Dot Canvas Effect (Matching SIEM style)
function initCanvasDots() {
  const canvas = document.getElementById('bg-dot-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  let width, height;

  function resize() {
    width = canvas.width = window.innerWidth;
    height = canvas.height = window.innerHeight;
    draw();
  }

  function draw() {
    ctx.clearRect(0, 0, width, height);
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    ctx.fillStyle = isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.035)';
    const spacing = 28;
    for (let x = 0; x < width; x += spacing) {
      for (let y = 0; y < height; y += spacing) {
        ctx.beginPath();
        ctx.arc(x, y, 1, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  window.addEventListener('resize', resize);
  resize();
}

// High-Performance Cyber Canvas Sparkline (Zero Lag, Retina Sharp)
function drawEasySparkline(canvasId, dataPoints, strokeColor, fillColor, minVal = 0, maxVal = 100, unit = '%') {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();

  if (rect.width === 0 || rect.height === 0) return;

  if (canvas.width !== Math.floor(rect.width * dpr) || canvas.height !== Math.floor(rect.height * dpr)) {
    canvas.width = Math.floor(rect.width * dpr);
    canvas.height = Math.floor(rect.height * dpr);
  }
  ctx.save();
  ctx.scale(dpr, dpr);

  const w = rect.width;
  const h = rect.height;

  ctx.clearRect(0, 0, w, h);

  if (!dataPoints || dataPoints.length === 0) {
    ctx.restore();
    return;
  }

  // Dashed guideline in center
  ctx.strokeStyle = '#E5E5E3';
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 4]);
  ctx.beginPath();
  ctx.moveTo(0, h * 0.5);
  ctx.lineTo(w, h * 0.5);
  ctx.stroke();
  ctx.setLineDash([]);

  // Dynamic range calculation
  let effectiveMin = minVal;
  let effectiveMax = maxVal;
  if (minVal === 0 && maxVal <= 1) {
    const dataMax = Math.max(...dataPoints, 10);
    effectiveMax = dataMax * 1.2;
  }
  const range = (effectiveMax - effectiveMin) || 1;

  const points = dataPoints.map((val, idx) => {
    const x = (idx / Math.max(1, dataPoints.length - 1)) * w;
    const norm = Math.min(1, Math.max(0, (val - effectiveMin) / range));
    const y = h - (norm * (h - 8)) - 4;
    return { x, y, val };
  });

  // Gradient fill under the curve
  ctx.beginPath();
  ctx.moveTo(points[0].x, h);
  ctx.lineTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const mx = (prev.x + curr.x) / 2;
    ctx.quadraticCurveTo(prev.x, prev.y, mx, (prev.y + curr.y) / 2);
  }
  ctx.lineTo(points[points.length - 1].x, points[points.length - 1].y);
  ctx.lineTo(w, h);
  ctx.closePath();
  ctx.fillStyle = fillColor;
  ctx.fill();

  // Smooth line stroke
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const mx = (prev.x + curr.x) / 2;
    ctx.quadraticCurveTo(prev.x, prev.y, mx, (prev.y + curr.y) / 2);
  }
  ctx.lineTo(points[points.length - 1].x, points[points.length - 1].y);
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 2;
  ctx.lineCap = 'round';
  ctx.stroke();

  // Active indicator dot on latest point
  const last = points[points.length - 1];
  ctx.fillStyle = strokeColor;
  ctx.beginPath();
  ctx.arc(last.x, last.y, 3, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

// Fetch Registered Nodes & Build Tabs
async function loadNodes() {
  try {
    const res = await fetch('/api/nodes', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    registeredNodes = data.nodes || [];
    if (data.serverLanUrl) serverLanUrl = data.serverLanUrl;

    if ((!activeNodeId || !registeredNodes.some(n => n.id === activeNodeId)) && registeredNodes.length > 0) {
      activeNodeId = data.activeNodeId || registeredNodes[0].id;
    }
    renderTabs();
    fetchMetrics();
  } catch (err) {
    console.error("Error loading nodes:", err);
  }
}

function renderTabs() {
  const container = document.getElementById('dynamic-node-tabs');
  if (!container) return;

  container.innerHTML = registeredNodes.map(n => {
    const isActive = n.id === activeNodeId;
    const isConnected = n.connected !== false;
    const isWaiting = n.type === 'PUSH_AGENT' && n.errorType === 'WAITING_AGENT';
    const dotColor = isConnected ? 'bg-emerald-500' : (isWaiting ? 'bg-amber-400' : 'bg-rose-500');
    const typeTag = n.type === 'PUSH_AGENT' ? 'AGENT' : (n.type === 'LOCAL_HOST' ? 'LOCAL' : 'SSH');
    const hostLabel = n.type === 'PUSH_AGENT' ? (n.host && n.host !== 'Menunggu Agent...' ? n.host : 'Agent') : (n.host || 'local');

    return `
      <button onclick="selectNode('${n.id}')" class="px-3 py-1.5 rounded-xl border text-xs font-mono font-bold flex items-center space-x-2 transition ${isActive ? 'bg-[#0A0A0A] text-white border-[#0A0A0A] shadow-sm' : 'bg-white text-[#0A0A0A] border-[#E5E5E3] hover:border-black/30'}">
        <span class="w-2 h-2 rounded-full ${dotColor}"></span>
        <span>${escapeHtml(n.name)}</span>
        <span class="text-[9px] px-1 py-0.2 rounded ${isActive ? 'bg-white/20 text-white' : 'bg-[#F4F4F2] text-[#4A4A48]'}">${typeTag}</span>
        <span class="text-[10px] opacity-75 font-normal">(${escapeHtml(hostLabel)})</span>
      </button>
    `;
  }).join('');
}

function selectNode(nodeId) {
  activeNodeId = nodeId;
  fetch('/api/nodes/select', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: nodeId })
  }).catch(() => { });
  renderTabs();
  fetchMetrics();
}

// Fetch Live Telemetry Snapshot for Active Node
async function fetchMetrics() {
  if (!activeNodeId) return;

  try {
    const res = await fetch(`/api/hardware-metrics?node=${encodeURIComponent(activeNodeId)}`, { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    updateUI(data);
  } catch (err) {
    console.error("Error fetching metrics:", err);
  }
}

// Render Telemetry Data into Easy Mode UI
function updateUI(data) {
  if (!data) return;

  const connected = data.connected !== false;
  const nodeType = data.nodeType || data.sourceMode || 'SSH_REMOTE';
  const connBadge = document.getElementById('connection-badge');
  const connDot = document.getElementById('connection-dot');
  const connText = document.getElementById('connection-text');

  if (connBadge && connDot && connText) {
    if (nodeType === 'LOCAL_HOST') {
      connBadge.className = "badge badge-success flex items-center gap-1.5 py-1 px-2.5";
      connDot.className = "w-2 h-2 rounded-full bg-emerald-500";
      connText.innerText = `LOCAL HOST`;
    } else if (nodeType === 'PUSH_AGENT') {
      if (connected) {
        connBadge.className = "badge badge-success flex items-center gap-1.5 py-1 px-2.5";
        connDot.className = "w-2 h-2 rounded-full bg-emerald-500";
        connText.innerText = `AGENT LIVE`;
      } else if (data.errorType === 'WAITING_AGENT') {
        connBadge.className = "badge badge-warning flex items-center gap-1.5 py-1 px-2.5";
        connDot.className = "w-2 h-2 rounded-full bg-amber-500";
        connText.innerText = `WAITING AGENT`;
      } else {
        connBadge.className = "badge badge-danger flex items-center gap-1.5 py-1 px-2.5";
        connDot.className = "w-2 h-2 rounded-full bg-rose-500";
        connText.innerText = `AGENT OFFLINE`;
      }
    } else if (connected) {
      connBadge.className = "badge badge-success flex items-center gap-1.5 py-1 px-2.5";
      connDot.className = "w-2 h-2 rounded-full bg-emerald-500";
      connText.innerText = `SSH ACTIVE (${data.latencyMs || 0} ms)`;
    } else {
      connBadge.className = "badge badge-danger flex items-center gap-1.5 py-1 px-2.5";
      connDot.className = "w-2 h-2 rounded-full bg-rose-500";
      connText.innerText = `DISCONNECTED (${data.lastError ? data.lastError.slice(0, 20) + '...' : 'Offline'})`;
    }
  }

  // Header: Uptime & OS Caption
  const sysSpecs = data.systemSpecs || {};
  const uptimeEl = document.getElementById('node-uptime');
  if (uptimeEl) uptimeEl.innerText = sysSpecs.uptime || (data.cpu ? 'Aktif' : '—');

  const osEl = document.getElementById('node-os-caption');
  if (osEl) {
    const fullOs = sysSpecs.osCaption || sysSpecs.os || sysSpecs.osName || sysSpecs.platform || 'Windows';
    osEl.innerText = fullOs;
    osEl.title = fullOs;
  }

  // Card 1: CPU Processor & Thermals
  const cpu = data.cpu || {};
  document.getElementById('cpu-model-text').innerText = cpu.model || sysSpecs.cpuName || 'Processor';
  const cpuLoad = (cpu.loadPct != null) ? cpu.loadPct : (cpu.load || 0);
  document.getElementById('cpu-load-val').innerText = `${cpuLoad.toFixed(1)}%`;
  document.getElementById('cpu-bar-label').innerText = `${cpuLoad.toFixed(1)}%`;
  document.getElementById('cpu-progress-bar').style.width = `${Math.min(100, Math.max(0, cpuLoad))}%`;
  document.getElementById('cpu-cores-text').innerText = `${cpu.cores || sysSpecs.cores || '—'} Cores • ${cpu.threads || sysSpecs.threads || '—'} Threads`;

  const rawCpuTemp = cpu.temp;
  const isStaticAcpi = (rawCpuTemp === 27.9 && cpu.tempSource !== 'LHM');
  const cpuTemp = isStaticAcpi ? null : rawCpuTemp;
  const tempBadge = document.getElementById('cpu-temp-badge');
  const tempVal = document.getElementById('cpu-temp-val');
  if (cpuTemp != null) {
    const srcTag = cpu.tempSource ? ` (${cpu.tempSource})` : '';
    tempVal.innerText = `${cpuTemp.toFixed(1)}°C`;
    tempVal.title = `Sensor Suhu CPU${srcTag}`;
    tempBadge.innerText = `${cpuTemp.toFixed(1)}°C`;
    tempBadge.title = `Sensor Suhu CPU${srcTag}`;
    if (cpuTemp >= 80) {
      tempBadge.className = "badge badge-danger font-mono text-xs font-bold";
      tempVal.className = "text-xl font-bold font-mono mt-0.5 text-rose-600";
    } else if (cpuTemp >= 70) {
      tempBadge.className = "badge badge-warning font-mono text-xs font-bold";
      tempVal.className = "text-xl font-bold font-mono mt-0.5 text-amber-600";
    } else {
      tempBadge.className = "badge badge-success font-mono text-xs font-bold";
      tempVal.className = "text-xl font-bold font-mono mt-0.5 text-[#16A34A]";
    }
  } else {
    tempVal.innerText = isStaticAcpi ? 'N/A*' : '—°C';
    tempVal.title = isStaticAcpi ? 'Sensor BIOS ACPI statis 27.9°C (bukan suhu inti CPU asli)' : 'Sensor suhu tidak tersedia';
    tempVal.className = "text-xl font-bold font-mono mt-0.5 text-[#888886]";
    tempBadge.innerText = isStaticAcpi ? 'ACPI Statis' : 'N/A';
    tempBadge.title = tempVal.title;
    tempBadge.className = "badge badge-neutral font-mono text-xs font-bold";
  }

  // Card 2: Memory RAM (Stick Count without dividing / hardcoding stick capacities)
  const ram = data.ramSummary || {};
  const ramTot = ram.totalGb || 0;
  const ramUsed = ram.usedGb || 0;
  const ramFree = ram.freeGb || Math.max(0, ramTot - ramUsed);
  const ramPct = ram.usedPct || (ramTot > 0 ? (ramUsed / ramTot) * 100 : 0);

  document.getElementById('ram-total-badge').innerText = `Total ${ramTot.toFixed(1)} GB`;
  document.getElementById('ram-used-val').innerText = `${ramUsed.toFixed(1)} GB`;
  document.getElementById('ram-free-text').innerText = `Bebas: ${ramFree.toFixed(1)} GB (${(100 - ramPct).toFixed(1)}%)`;
  document.getElementById('ram-bar-label').innerText = `${ramPct.toFixed(1)}%`;
  document.getElementById('ram-progress-bar').style.width = `${Math.min(100, Math.max(0, ramPct))}%`;

  const modules = data.ramModules || [];
  const stickCount = ram.stickCount || (modules.length > 0 ? modules.length : (ramTot >= 16.0 ? 2 : 1));
  const rawRamType = ram.ramType || (modules.length > 0 ? (modules[0].type || 'DDR5') : 'DDR5');
  const ramType = rawRamType.replace(/\s*(Active\s*)?(Dual|Single)\s*Channel/i, '').trim() || 'DDR5';
  const ramSpeed = ram.speedMhz || (modules.length > 0 ? (modules[0].speedMhz || 5200) : 5200);

  const stickCountEl = document.getElementById('ram-stick-count');
  if (stickCountEl) stickCountEl.innerText = `${stickCount} Stick Terpasang`;
  const ramSpecSubEl = document.getElementById('ram-spec-sub');
  if (ramSpecSubEl) ramSpecSubEl.innerText = `${ramType} • ${ramSpeed} MHz`;
  const ramTypeEl = document.getElementById('ram-type-text');
  if (ramTypeEl) ramTypeEl.innerText = `${stickCount} Stick (${stickCount > 1 ? 'Dual Channel' : 'Single Channel'})`;

  // Card 3: Storage Partitions & Disk I/O (Read/Write inside Storage)
  const storageDisks = data.storageDisks || [];
  const primaryModel = storageDisks.length > 0 ? storageDisks[0].model : 'Primary SSD';
  document.getElementById('storage-model-text').innerText = primaryModel;

  const partitions = data.partitions || (storageDisks.length > 0 ? storageDisks[0].partitions : []) || [];
  const partContainer = document.getElementById('partitions-container');
  if (partitions.length > 0) {
    partContainer.innerHTML = partitions.map(p => {
      const pPct = p.usedPct != null ? p.usedPct : 0;
      const barColor = pPct > 90 ? 'bg-rose-500' : (pPct > 75 ? 'bg-amber-500' : 'bg-[#16A34A]');
      return `
        <div class="space-y-1">
          <div class="flex justify-between items-center text-[10px]">
            <span class="font-bold text-[#0A0A0A]">${escapeHtml(p.drive)} <span class="text-[#888886] font-normal">(${escapeHtml(p.label || 'Volume')})</span></span>
            <span class="text-[#888886]">Sisa ${p.freeGb} / ${p.totalGb} GB (${pPct.toFixed(1)}%)</span>
          </div>
          <div class="w-full bg-[#E5E5E3] rounded-full h-1.5 overflow-hidden">
            <div class="${barColor} h-1.5 rounded-full transition-all duration-500" style="width: ${Math.min(100, Math.max(0, pPct))}%;"></div>
          </div>
        </div>
      `;
    }).join('');
  } else {
    partContainer.innerHTML = '<div class="text-[#888886] text-xs py-1">Tidak ada partisi terdeteksi.</div>';
  }

  // Disk I/O Rates
  const stor = data.storage || {};
  const diskAct = stor.activityPct != null ? stor.activityPct : (data.disk_active_pct != null ? data.disk_active_pct : (data.disk_activity_mbps || 0));
  const diskRead = stor.readMbps != null ? stor.readMbps : (data.disk_read_mbps || 0);
  const diskWrite = stor.writeMbps != null ? stor.writeMbps : (data.disk_write_mbps || 0);
  const diskActEl = document.getElementById('disk-act-val');
  if (diskActEl) diskActEl.innerText = `${diskAct.toFixed(1)}%`;
  const diskReadEl = document.getElementById('disk-read-val');
  if (diskReadEl) diskReadEl.innerText = `${diskRead.toFixed(1)} MB/s`;
  const diskWriteEl = document.getElementById('disk-write-val');
  if (diskWriteEl) diskWriteEl.innerText = `${diskWrite.toFixed(1)} MB/s`;

  // Card 4: Dedicated Network Traffic Sentinel (Comprehensive Metrics)
  const net = data.network || {};
  const rxVal = net.rxKbps != null ? net.rxKbps : 0;
  const txVal = net.txKbps != null ? net.txKbps : 0;
  const peakRx = net.rxPeakKbps != null ? net.rxPeakKbps : rxVal;
  const peakTx = net.txPeakKbps != null ? net.txPeakKbps : txVal;
  const totalRxGb = net.rxTotalGb != null ? net.rxTotalGb : 0.0;
  const totalTxGb = net.txTotalGb != null ? net.txTotalGb : 0.0;
  const discards = net.discards != null ? net.discards : 0;
  const errors = net.errors != null ? net.errors : 0;
  const sockets = data.activeSockets || [];

  const netRxEl = document.getElementById('net-rx-val');
  if (netRxEl) netRxEl.innerText = rxVal.toFixed(1);
  const netTxEl = document.getElementById('net-tx-val');
  if (netTxEl) netTxEl.innerText = txVal.toFixed(1);
  const peakRxEl = document.getElementById('net-peak-rx-val');
  if (peakRxEl) peakRxEl.innerText = `${peakRx.toFixed(1)} KB/s`;
  const peakTxEl = document.getElementById('net-peak-tx-val');
  if (peakTxEl) peakTxEl.innerText = `${peakTx.toFixed(1)} KB/s`;
  const totalRxEl = document.getElementById('net-total-rx-val');
  if (totalRxEl) totalRxEl.innerText = totalRxGb.toFixed(2);
  const totalTxEl = document.getElementById('net-total-tx-val');
  if (totalTxEl) totalTxEl.innerText = totalTxGb.toFixed(2);
  const discardsEl = document.getElementById('net-discards-val');
  if (discardsEl) discardsEl.innerText = discards;
  const errorsEl = document.getElementById('net-errors-val');
  if (errorsEl) errorsEl.innerText = errors;
  const rxUniEl = document.getElementById('net-rx-unicast-val');
  if (rxUniEl) rxUniEl.innerText = Number(net.rxUnicast || 0).toLocaleString();
  const txUniEl = document.getElementById('net-tx-unicast-val');
  if (txUniEl) txUniEl.innerText = Number(net.txUnicast || 0).toLocaleString();
  const sockSummaryEl = document.getElementById('net-sockets-summary-val');
  if (sockSummaryEl) sockSummaryEl.innerText = `${sockets.length} Sockets`;

  // Zona 2B: Live Trend Charts (Rolling 60s Sparklines)
  const ts = data.timeseries || {};
  const cpuSeries = (ts.cpu && ts.cpu.length > 0) ? ts.cpu : [cpuLoad];
  const ramSeries = (ts.ram && ts.ram.length > 0) ? ts.ram : [ramPct];
  const diskSeries = (ts.disk && ts.disk.length > 0) ? ts.disk : [diskAct];
  const netSeries = (ts.net_rx && ts.net_rx.length > 0) ? ts.net_rx : [rxVal];

  drawEasySparkline('chart-trend-cpu', cpuSeries, '#F97316', 'rgba(249, 115, 22, 0.15)', 0, 100, '%');
  const tCpuValEl = document.getElementById('trend-cpu-val');
  if (tCpuValEl) tCpuValEl.innerText = `${cpuLoad.toFixed(1)}%`;

  drawEasySparkline('chart-trend-ram', ramSeries, '#16A34A', 'rgba(22, 163, 74, 0.15)', 0, 100, '%');
  const tRamValEl = document.getElementById('trend-ram-val');
  if (tRamValEl) tRamValEl.innerText = `${ramPct.toFixed(1)}%`;

  drawEasySparkline('chart-trend-disk', diskSeries, '#9333EA', 'rgba(147, 51, 234, 0.15)', 0, 100, '%');
  const tDiskValEl = document.getElementById('trend-disk-val');
  if (tDiskValEl) tDiskValEl.innerText = `${diskAct.toFixed(1)}%`;

  const maxNetBound = Math.max(50, ...netSeries);
  drawEasySparkline('chart-trend-net', netSeries, '#2563EB', 'rgba(37, 99, 235, 0.15)', 0, maxNetBound, 'KB/s');
  const tNetValEl = document.getElementById('trend-net-val');
  if (tNetValEl) tNetValEl.innerText = `${rxVal.toFixed(1)} KB/s`;

  // Update Session Min/Avg/Max & Flip Back-Side Details
  const st = getOrUpdateNodeSessionStats(data.nodeId || activeNodeId, {
    cpuLoad,
    cpuTemp,
    ramPct,
    ramUsed,
    diskAct,
    diskRead,
    diskWrite,
    rxVal,
    txVal,
    ts
  });
  updateEasyBackCards(data, st, {
    cpu, sysSpecs, ram, modules, storageDisks, partitions, net, peakRx, peakTx, discards, errors
  });

  // Discrete GPU Strip (Conditional)
  const gpu = data.gpu || {};
  const gpuCard = document.getElementById('discrete-gpu-card');
  if (gpu && gpu.isDiscrete && gpu.model) {
    gpuCard.classList.remove('hidden');
    document.getElementById('gpu-name-text').innerText = gpu.model;
    document.getElementById('gpu-temp-text').innerText = gpu.temp ? `${gpu.temp.toFixed(1)}°C` : 'N/A';
    document.getElementById('gpu-vram-text').innerText = gpu.vramGb ? `${gpu.vramGb} GB Dedicated` : 'Dedicated';
  } else {
    gpuCard.classList.add('hidden');
  }

  // Preventive Health / Anti-Matot Strip (Conditional)
  const ph = data.preventiveHealth;
  const phCard = document.getElementById('preventive-health-card');
  if (phCard) {
    if (ph && typeof ph === 'object') {
      phCard.classList.remove('hidden');
      const phBadge = document.getElementById('prev-health-badge');
      const phReason = document.getElementById('prev-health-reason');
      const score = ph.score || 'HEALTHY';
      if (phBadge) {
        if (score === 'CRITICAL') {
          phBadge.className = 'badge badge-danger text-[10px] font-bold';
          phBadge.innerText = 'RISIKO MATOT';
        } else if (score === 'WARNING') {
          phBadge.className = 'badge badge-warning text-[10px] font-bold';
          phBadge.innerText = 'PERLU CEK';
        } else {
          phBadge.className = 'badge badge-success text-[10px] font-bold';
          phBadge.innerText = 'UNIT SEHAT';
        }
      }
      if (phReason) {
        const reasons = Array.isArray(ph.reasons) ? ph.reasons : [];
        phReason.innerText = reasons.length > 0 ? reasons.join(' • ') : 'Tidak ada indikasi kerusakan hardware / mati mendadak.';
      }
      const kpEl = document.getElementById('prev-kp-val');
      if (kpEl) kpEl.innerText = `${ph.unexpectedShutdowns7d || 0}x`;
      const whEl = document.getElementById('prev-whea-val');
      if (whEl) whEl.innerText = `${(ph.wheaErrors7d || 0) + (ph.bsod7d || 0)}x`;
      const ssdEl = document.getElementById('prev-ssd-val');
      if (ssdEl) ssdEl.innerText = `${ph.maxDiskWearPct != null ? ph.maxDiskWearPct + '%' : '—'} / ${ph.totalDiskErrors || 0}`;
      const batWrap = document.getElementById('prev-bat-wrap');
      const batEl = document.getElementById('prev-bat-val');
      if (batWrap && batEl) {
        if (ph.batteryHealthPct != null) {
          batWrap.classList.remove('hidden');
          batEl.innerText = `${ph.batteryHealthPct}%`;
        } else {
          batWrap.classList.add('hidden');
        }
      }
    } else {
      phCard.classList.add('hidden');
    }
  }

  // Active Foreground Window Spotlight
  const activeWin = data.active_window || data.activeWindow || '';
  const activePid = data.active_window_pid || data.activeWindowPid || null;
  const winTitleEl = document.getElementById('active-window-title');
  const winPidEl = document.getElementById('active-window-badge');
  if (winTitleEl) {
    if (activeWin && activeWin.trim() !== '') {
      winTitleEl.innerText = activeWin;
      winTitleEl.title = activeWin;
      winTitleEl.className = 'font-bold text-xs text-[#0A0A0A] w-full break-words leading-snug';
    } else {
      winTitleEl.innerText = 'Desktop / Tidak ada jendela interaktif terbuka';
      winTitleEl.title = '';
      winTitleEl.className = 'font-normal italic text-xs text-[#888886] w-full break-words leading-snug';
    }
  }
  if (winPidEl) {
    winPidEl.innerText = activePid ? `PID ${activePid}` : (activeWin ? 'Interactive' : 'Idle');
  }

  // Top Processes
  const procs = data.topProcesses || [];
  renderEasyProcs(procs);

  // Active & Listening Network Sockets
  const rawActive = data.activeSockets || [];
  cachedSocketsEst = data.establishedSockets || rawActive.filter(s => s.State === 'ESTABLISHED');
  cachedSocketsListen = data.listeningSockets || rawActive.filter(s => s.State === 'LISTENING');
  renderEasySockets();

  const sockBreakEl = document.getElementById('net-sockets-breakdown');
  if (sockBreakEl) {
    sockBreakEl.innerText = `${cachedSocketsEst.length} EST • ${cachedSocketsListen.length} LISTEN`;
  }

  // Zona 4: Windows Event Stream & Safety Alerts
  cachedEvents = data.osEventLogs || [];
  generateSafetyAlerts(data);
  renderEasyEventsTable();
  renderEasyAlertsTable();
}

// Copy LAN Access URL for Multi-Device (HP/Tablet/Laptop)
async function copyLanUrl(btn) {
  try {
    const port = window.location.port || '8088';
    let host = window.location.hostname;
    const url = `${window.location.protocol}//${host}:${port}/easy.html`;
    await copyEasyText(url, btn);
    const textSpan = document.getElementById('btn-lan-url-text');
    if (textSpan) {
      const orig = textSpan.innerText;
      textSpan.innerText = '✓ Tersalin!';
      setTimeout(() => { textSpan.innerText = orig; }, 1800);
    }
  } catch (err) {
    console.error('Gagal menyalin LAN URL:', err);
  }
}
window.copyLanUrl = copyLanUrl;

// Switch between Established Outbound and Listening Inbound Sockets
function switchEasySocketTab(tab) {
  easyCurrentSocketTab = tab;
  const btnEst = document.getElementById('btn-sock-tab-est');
  const btnListen = document.getElementById('btn-sock-tab-listen');
  if (tab === 'est') {
    if (btnEst) btnEst.className = 'px-2 py-0.5 rounded font-bold bg-white text-[#0A0A0A] shadow-sm transition';
    if (btnListen) btnListen.className = 'px-2 py-0.5 rounded font-medium text-[#888886] hover:text-[#0A0A0A] transition';
  } else {
    if (btnListen) btnListen.className = 'px-2 py-0.5 rounded font-bold bg-white text-[#0A0A0A] shadow-sm transition';
    if (btnEst) btnEst.className = 'px-2 py-0.5 rounded font-medium text-[#888886] hover:text-[#0A0A0A] transition';
  }
  renderEasySockets();
}
window.switchEasySocketTab = switchEasySocketTab;

function renderEasySockets() {
  const sockList = document.getElementById('sockets-list');
  const sockBadge = document.getElementById('sockets-count-badge');
  if (!sockList) return;

  const isEst = (easyCurrentSocketTab === 'est');
  const items = isEst ? cachedSocketsEst : cachedSocketsListen;

  if (sockBadge) {
    sockBadge.innerText = `${items.length} ${isEst ? 'Koneksi Aktif' : 'Port Terbuka'}`;
  }

  if (items.length === 0) {
    sockList.innerHTML = `<div class="py-3 text-center text-[#888886] font-sans text-xs">Tidak ada socket ${isEst ? 'aktif (ESTABLISHED)' : 'terbuka (LISTENING)'}.</div>`;
    return;
  }

  sockList.innerHTML = items.slice(0, 15).map(s => {
    if (isEst) {
      const pName = s.ProcessName || 'Aplikasi';
      const pidStr = s.PID ? `(PID ${s.PID})` : '';
      const svcTag = s.Service ? `<span class="text-blue-600 font-bold ml-1">[${escapeHtml(s.Service)}]</span>` : '';
      return `
        <div class="py-1 border-b border-[#E5E5E3] last:border-none space-y-0.5">
          <div class="flex items-center justify-between text-[11px]">
            <span class="font-bold text-[#0A0A0A] truncate max-w-[140px]">${escapeHtml(pName)} <span class="text-[#888886] font-normal text-[10px] font-mono">${pidStr}</span></span>
            <span class="badge badge-success text-[9px] font-bold">ESTABLISHED</span>
          </div>
          <div class="flex items-center justify-between text-[10px] text-[#888886] font-mono">
            <span class="truncate max-w-[95px]" title="${escapeHtml(s.LocalAddress)}:${s.LocalPort}">${escapeHtml(s.LocalAddress)}:${s.LocalPort}</span>
            <span class="text-right truncate max-w-[130px]" title="${escapeHtml(s.RemoteAddress)}:${s.RemotePort}">→ <b class="text-[#0A0A0A]">${escapeHtml(s.RemoteAddress)}:${s.RemotePort}</b>${svcTag}</span>
          </div>
        </div>
      `;
    } else {
      const pName = s.ProcessName || (s.PID ? `PID ${s.PID}` : 'System');
      const svcTag = s.Service ? `<span class="text-emerald-700 font-semibold ml-1">(${escapeHtml(s.Service)})</span>` : '';
      const iface = (s.LocalAddress === '0.0.0.0') ? 'Semua (0.0.0.0)' : s.LocalAddress;
      return `
        <div class="py-1 border-b border-[#E5E5E3] last:border-none space-y-0.5">
          <div class="flex items-center justify-between text-[11px]">
            <span class="font-bold text-[#0A0A0A] truncate max-w-[140px]">Port ${s.LocalPort}${svcTag}</span>
            <span class="badge badge-neutral text-[9px] font-bold">LISTENING</span>
          </div>
          <div class="flex items-center justify-between text-[10px] text-[#888886] font-mono">
            <span class="truncate max-w-[130px]">${escapeHtml(iface)}</span>
            <span class="text-[#0A0A0A] font-medium truncate max-w-[100px]">${escapeHtml(pName)}</span>
          </div>
        </div>
      `;
    }
  }).join('');
}

function renderEasyProcs(rawProcs) {
  if (rawProcs && Array.isArray(rawProcs)) {
    cachedProcs = rawProcs;
  } else {
    rawProcs = cachedProcs || [];
  }

  const procTbody = document.getElementById('top-procs-tbody');
  if (!procTbody) return;

  // Update sort indicators
  ['pid', 'name', 'ram', 'cpu'].forEach(c => {
    const el = document.getElementById(`sort-ind-${c}`);
    if (el) {
      if (c === easySortCol) {
        el.innerText = easySortDir === 'asc' ? '▲' : '▼';
      } else {
        el.innerText = '';
      }
    }
  });

  const sorted = [...rawProcs].sort((a, b) => {
    let valA, valB;
    if (easySortCol === 'pid') {
      valA = Number(a.PID || a.Id || a.pid || 0);
      valB = Number(b.PID || b.Id || b.pid || 0);
    } else if (easySortCol === 'name') {
      valA = (a.Name || a.name || '').toLowerCase();
      valB = (b.Name || b.name || '').toLowerCase();
    } else if (easySortCol === 'cpu') {
      valA = Number(a.CPU_Pct != null ? a.CPU_Pct : (a.CPU || a.cpu || 0));
      valB = Number(b.CPU_Pct != null ? b.CPU_Pct : (b.CPU || b.cpu || 0));
    } else { // ram
      valA = Number(a.RAM_MB != null ? a.RAM_MB : (a.mem_mb || 0));
      valB = Number(b.RAM_MB != null ? b.RAM_MB : (b.mem_mb || 0));
    }
    if (valA < valB) return easySortDir === 'asc' ? -1 : 1;
    if (valA > valB) return easySortDir === 'asc' ? 1 : -1;
    return 0;
  });

  if (sorted.length > 0) {
    procTbody.innerHTML = sorted.slice(0, 15).map(p => {
      const pName = p.Name || p.name || 'Process';
      const pid = p.PID || p.Id || p.pid || '—';
      const pMem = p.RAM_MB != null ? p.RAM_MB : (p.mem_mb || 0);
      const pCpu = (p.CPU_Pct != null ? p.CPU_Pct : (p.CPU || p.cpu || 0)).toFixed(1);
      const wTitle = p.WindowTitle || p.windowTitle || p.AppName || '';
      const hasWin = p.HasWindow || (wTitle && wTitle !== pName && wTitle !== 'Application');

      return `
        <tr class="hover:bg-[#F4F4F2] transition">
          <td class="py-1.5 px-2 text-[#888886] font-mono text-[11px]">${pid}</td>
          <td class="py-1.5 px-2 font-bold text-[#0A0A0A]">${escapeHtml(pName)}</td>
          <td class="py-1.5 px-2 text-[11px] max-w-xs truncate" title="${escapeHtml(wTitle || '—')}">
            ${hasWin && wTitle ? `<span class="inline-flex items-center gap-1 text-[#0A0A0A]"><span class="text-xs">🖥️</span> ${escapeHtml(wTitle)}</span>` : '<span class="text-[#A1A1AA] italic">Background</span>'}
          </td>
          <td class="py-1.5 px-2 text-right font-bold text-[#16A34A]">${pMem.toFixed(1)} MB</td>
          <td class="py-1.5 px-2 text-right font-mono text-[11px] ${parseFloat(pCpu) > 10 ? 'text-amber-600 font-bold' : 'text-[#888886]'}">${pCpu}%</td>
        </tr>
      `;
    }).join('');
  } else {
    procTbody.innerHTML = '<tr><td colspan="5" class="py-3 text-center text-[#888886]">Tidak ada proses aktif.</td></tr>';
  }
}

// Generate Safety & Hardware Anomaly Alerts dynamically
function generateSafetyAlerts(data) {
  const alerts = [];
  const now = new Date().toLocaleTimeString();

  const cpuLoad = (data.cpu && data.cpu.loadPct != null) ? data.cpu.loadPct : 0;
  if (cpuLoad >= 90) {
    alerts.push({
      time: now,
      severity: 'CRITICAL',
      component: 'CPU Load',
      message: `Beban processor melonjak kritis (${cpuLoad.toFixed(1)}%). Endpoint mendekati saturasi.`,
      action: 'Periksa proses intensif di tabel Active Processes atau lakukan optimasi thread.'
    });
  } else if (cpuLoad >= 75) {
    alerts.push({
      time: now,
      severity: 'WARNING',
      component: 'CPU Load',
      message: `Penggunaan CPU tinggi (${cpuLoad.toFixed(1)}%).`,
      action: 'Monitor tren beban prosesor untuk mencegah perlambatan.'
    });
  }

  const cpuTemp = data.cpu && data.cpu.temp;
  if (cpuTemp != null && cpuTemp >= 85) {
    alerts.push({
      time: now,
      severity: 'CRITICAL',
      component: 'CPU Thermal',
      message: `Suhu CPU mencapai ${cpuTemp.toFixed(1)}°C (TjMax Throttling threshold).`,
      action: 'Pastikan kipas pendingin berputar normal dan bersihkan ventilasi heatsink.'
    });
  }

  const ram = data.ramSummary || {};
  if (ram.usedPct >= 92) {
    alerts.push({
      time: now,
      severity: 'CRITICAL',
      component: 'Memory RAM',
      message: `Konsumsi RAM kritis (${ram.usedPct.toFixed(1)}% terpakai). Risiko Out-Of-Memory.`,
      action: 'Tutup aplikasi foreground berat atau tambahkan paging virtual memory.'
    });
  }

  const net = data.network || {};
  if (net.errors > 0 || net.discards > 100) {
    alerts.push({
      time: now,
      severity: 'WARNING',
      component: 'Network Interface',
      message: `Terdeteksi ${net.discards} paket dibuang (discards) atau ${net.errors} error antarmuka.`,
      action: 'Periksa integritas kabel LAN / sinyal Wi-Fi atau kurangi saturasi bandwidth.'
    });
  }

  if (alerts.length === 0) {
    alerts.push({
      time: now,
      severity: 'INFO',
      component: 'System Sentinel',
      message: 'Seluruh parameter perangkat keras dan endpoint beroperasi dalam ambang batas aman.',
      action: 'Tidak ada tindakan darurat yang diperlukan.'
    });
  }

  cachedAlerts = alerts;
}

// Render Windows Event Stream Table (Hover & Copy Per Row)
function renderEasyEventsTable() {
  const tbody = document.getElementById('easy-events-tbody');
  const countBadge = document.getElementById('easy-events-count');
  if (countBadge) countBadge.innerText = cachedEvents.length;

  if (!tbody) return;

  let filtered = cachedEvents;
  if (easyEventsFilter === 'WARN_ERR') {
    filtered = cachedEvents.filter(e => {
      const lvl = (e.level || e.Level || '').toLowerCase();
      return lvl.includes('warn') || lvl.includes('err') || lvl.includes('crit');
    });
  } else if (easyEventsFilter === 'SEC') {
    filtered = cachedEvents.filter(e => {
      const log = (e.logName || e.Log || '').toLowerCase();
      return log.includes('sec');
    });
  }

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="py-6 text-center text-[#888886] font-sans">Tidak ada event log yang sesuai dengan filter ${escapeHtml(easyEventsFilter)}.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.slice(0, 50).map((e, idx) => {
    const evTime = e.time || e.Time || '—';
    const evLog = e.logName || e.Log || 'System';
    const evSource = e.source || e.provider || e.Source || evLog || 'Windows';
    const evId = e.eventId != null ? e.eventId : (e.id != null ? e.id : (e.EventId != null ? e.EventId : '0'));
    const evLevel = e.level || e.Level || 'Info';
    const evMsg = e.message || e.Message || '—';

    const isSec = evLog.toLowerCase().includes('sec');
    const isWarn = ['warning', 'error', 'critical'].some(w => evLevel.toLowerCase().includes(w));
    const badgeCls = isWarn ? 'badge-danger' : (isSec ? 'badge-success' : 'badge-neutral');

    const copyPayload = `[${evTime}] [${evLevel}] [${evLog}] [Event ID: ${evId}] Provider: ${evSource} | Pesan: ${evMsg}`;

    return `
      <tr class="hover:bg-[#F4F4F2] transition group">
        <td class="py-2 px-2 text-[#888886] font-mono text-[11px] whitespace-nowrap">${escapeHtml(evTime)}</td>
        <td class="py-2 px-2"><span class="badge ${badgeCls} text-[10px] font-bold">${escapeHtml(evLevel)}</span></td>
        <td class="py-2 px-2 font-mono text-[11px] text-[#0A0A0A]">${escapeHtml(evLog)}</td>
        <td class="py-2 px-2 font-bold font-mono text-[11px] text-[#0A0A0A]">ID ${evId}</td>
        <td class="py-2 px-2 font-mono text-[11px] text-[#0A0A0A] max-w-[140px] truncate" title="${escapeHtml(evSource)}">${escapeHtml(evSource)}</td>
        <td class="py-2 px-2 text-[#0A0A0A] text-xs break-words max-w-md">${escapeHtml(evMsg)}</td>
        <td class="py-2 px-2 text-right whitespace-nowrap">
          <button onclick="copyEasyText(decodeURIComponent('${encodeURIComponent(copyPayload)}'), this)" class="btn btn-ghost btn-sm text-[10px] py-0.5 px-2 border border-[#E5E5E3] hover:bg-white text-[#0A0A0A] transition" title="Salin baris event ini">
            Salin
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

// Render Safety Alerts Table (Hover & Copy Per Row)
function renderEasyAlertsTable() {
  const tbody = document.getElementById('easy-alerts-tbody');
  const countBadge = document.getElementById('easy-alerts-count');
  if (countBadge) countBadge.innerText = cachedAlerts.length;

  if (!tbody) return;

  if (cachedAlerts.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="py-6 text-center text-[#888886] font-sans">Tidak ada anomali atau ancaman keamanan aktif.</td></tr>';
    return;
  }

  tbody.innerHTML = cachedAlerts.map(a => {
    let badgeCls = 'badge-neutral';
    if (a.severity === 'CRITICAL') badgeCls = 'badge-danger';
    else if (a.severity === 'WARNING') badgeCls = 'badge-warning';
    else if (a.severity === 'INFO') badgeCls = 'badge-success';

    const copyPayload = `[${a.time}] [${a.severity}] [${a.component}] ${a.message} | Rekomendasi: ${a.action}`;

    return `
      <tr class="hover:bg-[#F4F4F2] transition group">
        <td class="py-2 px-2 text-[#888886] font-mono text-[11px] whitespace-nowrap">${escapeHtml(a.time)}</td>
        <td class="py-2 px-2"><span class="badge ${badgeCls} text-[10px] font-bold">${escapeHtml(a.severity)}</span></td>
        <td class="py-2 px-2 font-bold font-mono text-[11px] text-[#0A0A0A]">${escapeHtml(a.component)}</td>
        <td class="py-2 px-2 text-[#0A0A0A] text-xs break-words max-w-sm">${escapeHtml(a.message)}</td>
        <td class="py-2 px-2 text-[#888886] text-xs break-words max-w-xs">${escapeHtml(a.action)}</td>
        <td class="py-2 px-2 text-right whitespace-nowrap">
          <button onclick="copyEasyText(decodeURIComponent('${encodeURIComponent(copyPayload)}'), this)" class="btn btn-ghost btn-sm text-[10px] py-0.5 px-2 border border-[#E5E5E3] hover:bg-white text-[#0A0A0A] transition" title="Salin alert ini">
            Salin
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

// Tab Switcher between Events and Alerts
function switchEasyBottomTab(tab) {
  easyCurrentBottomTab = tab;
  const tabEvBtn = document.getElementById('easy-tab-events');
  const tabAlBtn = document.getElementById('easy-tab-alerts');
  const contentEv = document.getElementById('easy-tab-events-content');
  const contentAl = document.getElementById('easy-tab-alerts-content');
  const filterGroup = document.getElementById('easy-events-filter');

  if (tab === 'events') {
    if (tabEvBtn) tabEvBtn.className = "px-3 py-1 rounded-md font-bold bg-white text-[#0A0A0A] shadow-sm transition";
    if (tabAlBtn) tabAlBtn.className = "px-3 py-1 rounded-md font-medium text-[#888886] hover:text-[#0A0A0A] transition";
    if (contentEv) contentEv.classList.remove('hidden');
    if (contentAl) contentAl.classList.add('hidden');
    if (filterGroup) filterGroup.classList.remove('hidden');
  } else {
    if (tabAlBtn) tabAlBtn.className = "px-3 py-1 rounded-md font-bold bg-white text-[#0A0A0A] shadow-sm transition";
    if (tabEvBtn) tabEvBtn.className = "px-3 py-1 rounded-md font-medium text-[#888886] hover:text-[#0A0A0A] transition";
    if (contentAl) contentAl.classList.remove('hidden');
    if (contentEv) contentEv.classList.add('hidden');
    if (filterGroup) filterGroup.classList.add('hidden');
  }
}
window.switchEasyBottomTab = switchEasyBottomTab;

// Event Filter Pills
function filterEasyEvents(filter) {
  easyEventsFilter = filter;
  ['all', 'warn', 'sec'].forEach(f => {
    const btn = document.getElementById(`btn-evfilter-${f}`);
    if (btn) {
      if ((filter === 'ALL' && f === 'all') || (filter === 'WARN_ERR' && f === 'warn') || (filter === 'SEC' && f === 'sec')) {
        btn.className = "px-2 py-0.5 rounded border border-[#E5E5E3] bg-[#F4F4F2] text-[10px] font-bold text-[#0A0A0A] filter-btn-ev";
      } else {
        btn.className = "px-2 py-0.5 rounded border border-[#E5E5E3] text-[10px] text-[#888886] hover:bg-[#F4F4F2] filter-btn-ev";
      }
    }
  });
  renderEasyEventsTable();
}
window.filterEasyEvents = filterEasyEvents;

function updateEasyBackCards(data, st, ctx) {
  // 1. CPU Back View
  const cpuStatsLoad = document.getElementById('cpu-stats-load');
  if (cpuStatsLoad && st) cpuStatsLoad.innerText = fmtMinAvgMax(st.cpuLoad, 1, '%');

  const cpuStatsTemp = document.getElementById('cpu-stats-temp');
  if (cpuStatsTemp && st) {
    cpuStatsTemp.innerText = st.cpuTemp.count > 0 ? fmtMinAvgMax(st.cpuTemp, 1, '°C') : 'N/A';
  }

  const loadAvgEl = document.getElementById('cpu-loadavg-text');
  if (loadAvgEl) {
    const la = ctx.cpu.loadAvg;
    loadAvgEl.innerText = Array.isArray(la) && la.length > 0 ? la.map(x => Number(x).toFixed(2)).join(' / ') : '—';
  }

  const clockEl = document.getElementById('cpu-clock-text');
  if (clockEl) {
    const mhz = ctx.cpu.maxClockMhz || ctx.sysSpecs.maxClockMhz || ctx.sysSpecs.cpuBaseClock;
    clockEl.innerText = mhz ? `${mhz} MHz` : '—';
  }

  const coresGrid = document.getElementById('cpu-all-cores-grid');
  if (coresGrid) {
    const coreLoads = ctx.cpu.coreLoads || [];
    if (coreLoads.length > 0) {
      coresGrid.innerHTML = coreLoads.map((c, idx) => {
        const cIdx = c.Core != null ? c.Core : idx;
        const pct = Number(c.LoadPct != null ? c.LoadPct : (c.loadPct || 0));
        const barCol = pct >= 85 ? 'bg-rose-500' : (pct >= 70 ? 'bg-amber-500' : 'bg-[#16A34A]');
        return `
          <div class="p-1.5 rounded bg-[#F9F9F7] border border-[#E5E5E3]">
            <div class="flex justify-between items-center text-[9px] mb-0.5">
              <span class="text-[#888886]">Core ${cIdx}</span>
              <span class="font-bold text-[#0A0A0A]">${pct.toFixed(0)}%</span>
            </div>
            <div class="w-full bg-[#E5E5E3] rounded-full h-1 overflow-hidden">
              <div class="${barCol} h-1 rounded-full" style="width: ${Math.min(100, Math.max(0, pct))}%;"></div>
            </div>
          </div>
        `;
      }).join('');
    } else {
      coresGrid.innerHTML = '<div class="col-span-2 text-[#888886] italic text-[9px]">Menunggu data per-core (siklus inventori)...</div>';
    }
  }

  // 2. RAM Back View
  const ramStatsPct = document.getElementById('ram-stats-pct');
  if (ramStatsPct && st) ramStatsPct.innerText = fmtMinAvgMax(st.ramPct, 1, '%');

  const ramStatsGb = document.getElementById('ram-stats-gb');
  if (ramStatsGb && st) ramStatsGb.innerText = fmtMinAvgMax(st.ramUsed, 1, ' GB');

  const commitEl = document.getElementById('ram-commit-text');
  if (commitEl) {
    const cUsed = ctx.ram.committedGb != null ? Number(ctx.ram.committedGb).toFixed(1) : '—';
    const cLim = ctx.ram.commitLimitGb != null ? Number(ctx.ram.commitLimitGb).toFixed(1) : '—';
    commitEl.innerText = `${cUsed} / ${cLim} GB`;
  }

  const swapEl = document.getElementById('ram-swap-text');
  if (swapEl) {
    const sUsed = ctx.ram.swapUsedGb != null ? Number(ctx.ram.swapUsedGb).toFixed(1) : '—';
    const sTot = ctx.ram.swapTotalGb != null ? Number(ctx.ram.swapTotalGb).toFixed(1) : '—';
    swapEl.innerText = `${sUsed} / ${sTot} GB`;
  }

  const cacheEl = document.getElementById('ram-cache-text');
  if (cacheEl) {
    cacheEl.innerText = ctx.ram.cacheGb != null ? `${Number(ctx.ram.cacheGb).toFixed(2)} GB` : '—';
  }

  const ramModsEl = document.getElementById('ram-modules-detail');
  if (ramModsEl) {
    if (ctx.modules && ctx.modules.length > 0) {
      ramModsEl.innerHTML = ctx.modules.map((m, idx) => `
        <div class="p-1.5 rounded bg-[#F9F9F7] border border-[#E5E5E3] flex items-center justify-between gap-2 text-[9px]">
          <div class="min-w-0">
            <div class="font-bold text-[#0A0A0A] truncate">${escapeHtml(m.slot || `Stick ${idx + 1}`)} (${m.capacityGb || '?'} GB)</div>
            <div class="text-[#888886] truncate">${escapeHtml(m.partNumber || m.manufacturer || 'Physical RAM')}</div>
          </div>
          <span class="shrink-0 font-bold text-[#0A0A0A]">${m.speedMhz || '—'} MHz</span>
        </div>
      `).join('');
    } else {
      ramModsEl.innerHTML = '<div class="text-[#888886] italic text-[9px]">Detail slot SMBIOS belum tersedia.</div>';
    }
  }

  // 3. Storage Back View
  const stActEl = document.getElementById('storage-stats-act');
  if (stActEl && st) stActEl.innerText = fmtMinAvgMax(st.diskAct, 1, '%');

  const stReadEl = document.getElementById('storage-stats-read');
  if (stReadEl && st) stReadEl.innerText = fmtAvgMax(st.diskRead, 2, ' MB/s');

  const stWriteEl = document.getElementById('storage-stats-write');
  if (stWriteEl && st) stWriteEl.innerText = fmtAvgMax(st.diskWrite, 2, ' MB/s');

  const stDrivesEl = document.getElementById('storage-drives-detail');
  if (stDrivesEl) {
    if (ctx.storageDisks && ctx.storageDisks.length > 0) {
      stDrivesEl.innerHTML = ctx.storageDisks.map(d => {
        const dParts = (d.partitions && d.partitions.length > 0)
          ? d.partitions.map(p => `${p.drive} (${p.usedPct}% / ${p.totalGb}G)`).join(', ')
          : '';
        return `
          <div class="p-1.5 rounded bg-[#F9F9F7] border border-[#E5E5E3] space-y-0.5 text-[9px]">
            <div class="flex justify-between items-center gap-1">
              <span class="font-bold text-[#0A0A0A] truncate">${escapeHtml(d.model || 'Storage Drive')}</span>
              <span class="shrink-0 text-emerald-700 font-bold">${escapeHtml(d.status || d.health || 'OK')}</span>
            </div>
            <div class="text-[#888886] flex justify-between">
              <span>${escapeHtml(d.interface || d.mediaType || 'Fixed')} • ${d.sizeGb || '—'} GB</span>
              ${d.temp != null ? `<span>${d.temp}°C</span>` : ''}
            </div>
            ${dParts ? `<div class="text-[#4A4A48] truncate">${escapeHtml(dParts)}</div>` : ''}
          </div>
        `;
      }).join('');
    } else if (ctx.partitions && ctx.partitions.length > 0) {
      stDrivesEl.innerHTML = ctx.partitions.map(p => `
        <div class="p-1.5 rounded bg-[#F9F9F7] border border-[#E5E5E3] flex justify-between text-[9px]">
          <span class="font-bold text-[#0A0A0A]">${escapeHtml(p.drive)} (${escapeHtml(p.fileSystem || 'NTFS')})</span>
          <span class="text-[#888886]">${p.usedGb} / ${p.totalGb} GB (${p.usedPct}%)</span>
        </div>
      `).join('');
    } else {
      stDrivesEl.innerHTML = '<div class="text-[#888886] italic text-[9px]">Tidak ada drive terdeteksi.</div>';
    }
  }

  // 4. Network Back View
  const netStatsRx = document.getElementById('net-stats-rx');
  if (netStatsRx && st) netStatsRx.innerText = fmtMinAvgMax(st.netRx, 1, ' KB/s');

  const netStatsTx = document.getElementById('net-stats-tx');
  if (netStatsTx && st) netStatsTx.innerText = fmtMinAvgMax(st.netTx, 1, ' KB/s');

  const netPeakDetail = document.getElementById('net-peak-detail');
  if (netPeakDetail) netPeakDetail.innerText = `↓ ${ctx.peakRx.toFixed(1)} / ↑ ${ctx.peakTx.toFixed(1)} KB/s`;

  const netHealthDetail = document.getElementById('net-health-detail');
  if (netHealthDetail) netHealthDetail.innerText = `Discards: ${ctx.discards} • Errors: ${ctx.errors}`;
}

// Clipboard Copy Helper with Instant Visual Feedback
async function copyEasyText(text, btn) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    if (btn) {
      const originalText = btn.innerText;
      btn.innerText = '✓ Tersalin!';
      btn.classList.add('text-emerald-700', 'font-bold');
      setTimeout(() => {
        btn.innerText = originalText;
        btn.classList.remove('text-emerald-700', 'font-bold');
      }, 1500);
    }
  } catch (err) {
    console.error("Gagal menyalin teks:", err);
  }
}
window.copyEasyText = copyEasyText;

// Copy All Logs in Active Tab
function copyAllEasyBottomLogs() {
  const btn = document.getElementById('btn-copy-all-bottom');
  let fullDump = '';
  const now = new Date().toLocaleString();

  if (easyCurrentBottomTab === 'events') {
    if (cachedEvents.length === 0) {
      copyEasyText('Tidak ada event logs yang tercatat.', btn);
      return;
    }
    const lines = cachedEvents.map(e => `[${e.time || e.Time || '—'}] [${e.level || e.Level || 'Info'}] [${e.logName || e.Log || 'System'}] [Event ID: ${e.eventId != null ? e.eventId : e.id || '—'}] ${e.source || e.provider || 'Windows'}: ${e.message || e.Message || ''}`).join('\n');
    fullDump = `=== WINDOWS OS EVENT & SECURITY AUDIT FEED (${now}) ===\nTarget Node: ${activeNodeId}\n\n${lines}`;
  } else {
    if (cachedAlerts.length === 0) {
      copyEasyText('Tidak ada anomali atau safety alerts.', btn);
      return;
    }
    const lines = cachedAlerts.map(a => `[${a.time}] [${a.severity}] [${a.component}] ${a.message} | Rekomendasi: ${a.action}`).join('\n');
    fullDump = `=== SAFETY & HARDWARE ANOMALY ALERTS (${now}) ===\nTarget Node: ${activeNodeId}\n\n${lines}`;
  }

  copyEasyText(fullDump, btn);
}
window.copyAllEasyBottomLogs = copyAllEasyBottomLogs;

function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ============================================================================
// HYBRID PROFILE MODAL CONTROLLER (SSH REMOTE & WINDOWS PUSH AGENT)
// ============================================================================
function setProfileMethodMode(mode, existingAgentCreds) {
  const typeInput = document.getElementById('modal-node-type');
  const btnSsh = document.getElementById('btn-method-ssh');
  const btnAgent = document.getElementById('btn-method-agent');
  const sshGroup = document.getElementById('ssh-fields-group');
  const agentHint = document.getElementById('agent-info-hint');
  const agentCredsBox = document.getElementById('agent-credentials-box');
  const intervalLabel = document.getElementById('modal-interval-label');
  const intervalInput = document.getElementById('modal-node-interval');

  const hostInput = document.getElementById('modal-node-host');
  const portInput = document.getElementById('modal-node-port');
  const userInput = document.getElementById('modal-node-user');

  const isAgent = mode === 'PUSH_AGENT';
  if (typeInput) typeInput.value = isAgent ? 'PUSH_AGENT' : 'SSH_REMOTE';

  if (btnSsh && btnAgent) {
    btnSsh.className = !isAgent
      ? "py-1.5 px-2.5 rounded-lg font-bold bg-white text-[#0A0A0A] shadow-sm transition"
      : "py-1.5 px-2.5 rounded-lg font-medium text-[#888886] hover:text-[#0A0A0A] transition";
    btnAgent.className = isAgent
      ? "py-1.5 px-2.5 rounded-lg font-bold bg-white text-[#0A0A0A] shadow-sm transition"
      : "py-1.5 px-2.5 rounded-lg font-medium text-[#888886] hover:text-[#0A0A0A] transition";
  }

  if (sshGroup) sshGroup.classList.toggle('hidden', isAgent);
  if (hostInput) hostInput.required = !isAgent;
  if (portInput) portInput.required = !isAgent;
  if (userInput) userInput.required = !isAgent;

  if (intervalLabel) {
    intervalLabel.innerText = isAgent ? 'Interval Kirim Agent (Detik):' : 'Interval Polling (Detik):';
  }
  if (intervalInput && !document.getElementById('modal-node-id').value) {
    intervalInput.value = isAgent ? '3.0' : '2.0';
  }

  if (isAgent) {
    const hasCreds = existingAgentCreds && existingAgentCreds.nodeId && existingAgentCreds.agentToken;
    if (agentHint) agentHint.classList.toggle('hidden', !!hasCreds);
    if (agentCredsBox) agentCredsBox.classList.toggle('hidden', !hasCreds);
    if (hasCreds) {
      document.getElementById('modal-agent-server-url').value = existingAgentCreds.serverUrl || serverLanUrl;
      document.getElementById('modal-agent-node-id').value = existingAgentCreds.nodeId;
      document.getElementById('modal-agent-token').value = existingAgentCreds.agentToken;
    }
  } else {
    if (agentHint) agentHint.classList.add('hidden');
    if (agentCredsBox) agentCredsBox.classList.add('hidden');
  }
}
window.setProfileMethodMode = setProfileMethodMode;

function openEasyProfileModal(editNode) {
  const modal = document.getElementById('device-profile-modal');
  if (!modal) return;

  const titleEl = document.getElementById('modal-profile-title');
  const idInput = document.getElementById('modal-node-id');
  const nameInput = document.getElementById('modal-node-name');
  const hostInput = document.getElementById('modal-node-host');
  const portInput = document.getElementById('modal-node-port');
  const userInput = document.getElementById('modal-node-user');
  const pwdInput = document.getElementById('modal-node-password');
  const pwdStatus = document.getElementById('modal-pwd-status');
  const intervalInput = document.getElementById('modal-node-interval');
  const enabledInput = document.getElementById('modal-node-enabled');
  const deleteBtn = document.getElementById('delete-profile-btn');
  const methodWrap = document.getElementById('modal-method-selector-wrap');
  const feedbackEl = document.getElementById('modal-profile-feedback');

  if (feedbackEl) {
    feedbackEl.classList.add('hidden');
    feedbackEl.innerText = '';
  }

  if (editNode) {
    titleEl.innerText = `Edit Profil: ${editNode.name}`;
    idInput.value = editNode.id || '';
    nameInput.value = editNode.name || '';
    hostInput.value = editNode.host || '';
    portInput.value = editNode.port || 22;
    userInput.value = editNode.user || '';
    pwdInput.value = '';
    if (pwdStatus) {
      pwdStatus.innerText = editNode.hasPassword ? 'Tersimpan' : 'Belum Diisi';
      pwdStatus.className = editNode.hasPassword ? 'badge badge-success text-[10px]' : 'badge badge-warning text-[10px]';
    }
    intervalInput.value = editNode.poll_interval_seconds || (editNode.type === 'PUSH_AGENT' ? 3.0 : 2.0);
    enabledInput.checked = editNode.enabled !== false;

    const isLocal = editNode.type === 'LOCAL_HOST';
    if (deleteBtn) deleteBtn.classList.toggle('hidden', isLocal || registeredNodes.length <= 1);
    if (methodWrap) methodWrap.classList.toggle('hidden', isLocal);

    if (editNode.type === 'PUSH_AGENT') {
      setProfileMethodMode('PUSH_AGENT', {
        serverUrl: serverLanUrl,
        nodeId: editNode.id,
        agentToken: editNode.agentToken || ''
      });
    } else {
      setProfileMethodMode('SSH_REMOTE');
    }
  } else {
    titleEl.innerText = 'Tambah Endpoint Monitoring Baru';
    idInput.value = '';
    nameInput.value = '';
    hostInput.value = '';
    portInput.value = 22;
    userInput.value = '';
    pwdInput.value = '';
    if (pwdStatus) {
      pwdStatus.innerText = 'Baru';
      pwdStatus.className = 'badge badge-warning text-[10px]';
    }
    intervalInput.value = '2.0';
    enabledInput.checked = true;
    if (deleteBtn) deleteBtn.classList.add('hidden');
    if (methodWrap) methodWrap.classList.remove('hidden');
    setProfileMethodMode('SSH_REMOTE');
  }

  modal.classList.remove('hidden');
}

function closeEasyProfileModal() {
  const modal = document.getElementById('device-profile-modal');
  if (modal) modal.classList.add('hidden');
}

function showEasyProfileFeedback(msg, isError) {
  const fb = document.getElementById('modal-profile-feedback');
  if (!fb) return;
  fb.innerText = msg;
  fb.className = isError
    ? "text-center text-xs font-semibold py-1.5 px-2 rounded bg-[#FEF2F2] text-[#DC2626] border border-[#FECACA]"
    : "text-center text-xs font-semibold py-1.5 px-2 rounded bg-[#F0FDF4] text-[#15803D] border border-[#BBF7D0]";
  fb.classList.remove('hidden');
}

function initEasyProfileModal() {
  const addBtn = document.getElementById('btn-add-profile');
  const manageBtn = document.getElementById('btn-manage-profile');
  const closeBtn = document.getElementById('close-profile-modal-btn');
  const cancelBtn = document.getElementById('cancel-profile-modal-btn');
  const deleteBtn = document.getElementById('delete-profile-btn');
  const regenBtn = document.getElementById('btn-regen-agent-token');
  const form = document.getElementById('device-profile-form');

  if (addBtn) addBtn.addEventListener('click', () => openEasyProfileModal(null));
  if (manageBtn) {
    manageBtn.addEventListener('click', () => {
      const current = registeredNodes.find(n => n.id === activeNodeId) || registeredNodes[0];
      openEasyProfileModal(current || null);
    });
  }
  if (closeBtn) closeBtn.addEventListener('click', closeEasyProfileModal);
  if (cancelBtn) cancelBtn.addEventListener('click', closeEasyProfileModal);

  if (regenBtn) {
    regenBtn.addEventListener('click', async () => {
      const nid = document.getElementById('modal-node-id').value;
      const name = document.getElementById('modal-node-name').value.trim();
      if (!nid) return;
      if (!confirm('Buat ulang Agent Token? PC target harus memperbarui token agar tetap terhubung.')) return;
      try {
        const res = await fetch('/api/nodes/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: nid,
            name: name || 'Push Agent',
            type: 'PUSH_AGENT',
            poll_interval_seconds: parseFloat(document.getElementById('modal-node-interval').value || '3'),
            enabled: document.getElementById('modal-node-enabled').checked,
            regenerate_token: true
          })
        });
        const data = await res.json();
        if (res.ok && data.agentToken) {
          document.getElementById('modal-agent-token').value = data.agentToken;
          if (data.serverLanUrl) document.getElementById('modal-agent-server-url').value = data.serverLanUrl;
          showEasyProfileFeedback('✓ Token baru berhasil dibuat! Salin token baru ke PC target.', false);
          loadNodes();
        }
      } catch (err) {
        showEasyProfileFeedback('Gagal regenerate token.', true);
      }
    });
  }

  if (deleteBtn) {
    deleteBtn.addEventListener('click', async () => {
      const nid = document.getElementById('modal-node-id').value;
      if (!nid) return;
      if (!confirm('Hapus profil endpoint ini dari dashboard?')) return;
      try {
        const res = await fetch(`/api/nodes?id=${encodeURIComponent(nid)}`, { method: 'DELETE' });
        const data = await res.json();
        if (res.ok && data.status === 'success') {
          activeNodeId = data.activeNodeId || null;
          closeEasyProfileModal();
          loadNodes();
        } else {
          showEasyProfileFeedback(data.message || 'Gagal menghapus profil.', true);
        }
      } catch (err) {
        showEasyProfileFeedback('Kesalahan koneksi saat menghapus profil.', true);
      }
    });
  }

  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const nid = document.getElementById('modal-node-id').value.trim();
      const ntype = document.getElementById('modal-node-type').value || 'SSH_REMOTE';
      const payload = {
        id: nid || null,
        name: document.getElementById('modal-node-name').value.trim(),
        type: ntype,
        host: document.getElementById('modal-node-host').value.trim(),
        port: parseInt(document.getElementById('modal-node-port').value || '22', 10),
        user: document.getElementById('modal-node-user').value.trim(),
        password: document.getElementById('modal-node-password').value,
        poll_interval_seconds: parseFloat(document.getElementById('modal-node-interval').value || (ntype === 'PUSH_AGENT' ? '3' : '2')),
        enabled: document.getElementById('modal-node-enabled').checked
      };

      try {
        const res = await fetch('/api/nodes/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (res.ok && data.status === 'success') {
          activeNodeId = data.nodeId || activeNodeId;
          await loadNodes();
          if (ntype === 'PUSH_AGENT' && data.agentToken) {
            document.getElementById('modal-node-id').value = data.nodeId;
            document.getElementById('delete-profile-btn').classList.remove('hidden');
            setProfileMethodMode('PUSH_AGENT', {
              serverUrl: data.serverLanUrl || serverLanUrl,
              nodeId: data.nodeId,
              agentToken: data.agentToken
            });
            showEasyProfileFeedback('✓ Profil Push Agent tersimpan! Salin 3 data di atas untuk install_agent_1click.bat.', false);
          } else {
            closeEasyProfileModal();
          }
        } else {
          showEasyProfileFeedback(data.message || 'Gagal menyimpan profil.', true);
        }
      } catch (err) {
        showEasyProfileFeedback('Kesalahan jaringan saat menyimpan profil.', true);
      }
    });
  }
}

// Bootstrap
window.addEventListener('DOMContentLoaded', () => {
  savePreferredMode('easy');
  initTheme();
  initCanvasDots();
  initEasyProfileModal();

  const themeBtn = document.getElementById('theme-toggle-btn');
  if (themeBtn) themeBtn.addEventListener('click', toggleTheme);

  loadNodes();
  pollTimer = setInterval(fetchMetrics, 2500);
});
