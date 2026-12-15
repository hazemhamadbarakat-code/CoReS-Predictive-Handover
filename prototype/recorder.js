// CoReS measuring program ("recorder").
// Measures the Wi-Fi path and the mobile (4G/5G) path at the same time and saves a CSV
// that CoReS_Handover_Lab_REAL_DATA.html can load with its "Load recording" button.
//
// How it measures each path:
//   delay / loss / jitter  - 50 small UDP test messages per second, sent from that adapter's own
//                            IP address to the echo server, which sends them straight back.
//   Wi-Fi signal           - Windows "netsh wlan show interfaces" (needs Location turned on).
//   Mobile signal          - the phone's own reading (RSRP), read over the USB cable with ADB (adb-signal.js).
//   bandwidth              - Wi-Fi: link rate reported by Windows (an estimate). Mobile: fixed estimate.
//
// Usage (see HOW-TO.md):
//   node recorder.js --list
//   node recorder.js --server <server IP> --name T1_walk-out_run1
'use strict';
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { parseRegistry, chooseSim } = require('./adb-signal.js');
const { performance } = require('perf_hooks');

// ---------- settings ----------
const args = parseArgs(process.argv.slice(2));
const CFG = {
  server: args.server,
  port: +(args.port || 9000),
  name: (args.name || 'test').replace(/[^\w.-]+/g, '-'),
  wifiAdapter: args.wifi || null,
  cellAdapter: args.cell || null,
  durationS: args.duration ? +args.duration : 0,
  probeRate: 50,            // test messages per second, per path (same as the simulator's packet rate)
  rowMs: 200,               // one CSV row per path every 200 ms (the simulator's sampling interval)
  windowMs: 1000,           // delay, jitter and loss are worked out over the last 1 s (50 messages, so loss moves in 2 % steps)
  lateMs: 500,              // a reply later than this is counted as lost (too late to be useful in a video call)
  warmupMs: 1500,           // wait before the first row so the first window is full
  cellOffsetDb: args['cell-offset'] != null ? +args['cell-offset'] : 30,  // input adaptation, see HOW-TO.md
  cellBwMbps: args['cell-bw'] != null ? +args['cell-bw'] : 25,            // fixed estimate (bandwidth is 20 % of the score)
  adb: args.adb || findAdb(),
  sim: args.sim != null ? +args.sim : null,   // 0 = first SIM, 1 = second SIM; default: the SIM with active data
  allowMissingSignal: !!args['allow-missing-signal'],
  outDir: path.join(__dirname, 'competition-recordings')   // competition-only folder (from 2026-11-09)
};
const NEUTRAL_DBM = -65;    // used ONLY when a signal reading is unavailable; flagged in every row as "unavailable"
const DOWN_DBM = -100;      // adapter missing: same value the simulator uses for a dead link

if (args.list) { listAdapters(); process.exit(0); }
if (!CFG.server) { console.log('Missing --server <IP>. Example:\n  node recorder.js --server 20.74.1.2 --name T1_walk-out_run1\nRun "node recorder.js --list" to see the network adapters.'); process.exit(1); }
const selfTest = /^127\./.test(CFG.server);

// ---------- find the two adapters ----------
const adapters = getAdapters();
const wifiA = CFG.wifiAdapter || (adapters.find(a => isWifi(a)) || {}).Name;
const cellA = CFG.cellAdapter || (adapters.find(a => isCell(a)) || {}).Name;
if (!wifiA) { console.log('No Wi-Fi adapter found. Run --list and pass --wifi "<name>".'); process.exit(1); }
if (!cellA) console.log('WARNING: no phone (USB tethering) adapter found yet. The mobile path will be recorded as DOWN until it appears.\n  Plug in the P30 Pro and turn on USB tethering, or pass --cell "<name>" (see --list).');

const paths = [
  { idx: 0, id: 'wifi_1', kind: 'wifi', adapter: wifiA },
  { idx: 1, id: '5g_1', kind: 'cell', adapter: cellA || '(not found)' }
];
for (const p of paths) Object.assign(p, { ip: null, sock: null, probes: [], bySeq: new Map(), seq: 0, sentTotal: 0, sig: null });

// ---------- Wi-Fi signal (netsh) ----------
let wifiInfo = null, wifiErr = null;
function pollWifi() {
  execFile('netsh', ['wlan', 'show', 'interfaces'], { timeout: 3000, windowsHide: true }, (err, out) => {
    out = String(out || '');
    if (/location permission/i.test(out)) { wifiErr = 'location'; return; }
    if (err && !out) { wifiErr = err.message; return; }
    // netsh can list several Wi-Fi cards; take the block whose Name matches our adapter.
    const blocks = out.split(/\r?\n\s*\r?\n/).filter(b => /^\s*Name\s*:/m.test(b));
    const b = blocks.find(x => new RegExp('^\\s*Name\\s*:\\s*' + escRe(wifiA) + '\\s*$', 'mi').test(x)) || blocks[0];
    if (!b) { wifiErr = 'no Wi-Fi block in netsh output'; return; }
    const g = re => { const m = b.match(re); return m ? m[1].trim() : null; };
    const state = g(/^\s*State\s*:\s*(.+)$/mi);
    const pct = g(/^\s*Signal\s*:\s*(\d+)\s*%/mi);
    const rssi = g(/^\s*Rssi\s*:\s*(-?\d+)/mi);          // newer Windows builds report true dBm
    const rx = g(/^\s*Receive rate \(Mbps\)\s*:\s*([\d.]+)/mi);
    const ssid = g(/^\s*SSID\s*:\s*(.+)$/mi);
    wifiErr = null;
    wifiInfo = {
      at: performance.now(), connected: /^connected$/i.test(state || ''), ssid,
      dbm: rssi != null ? +rssi : pct != null ? +pct / 2 - 100 : null,
      src: rssi != null ? 'netsh_rssi_dbm' : pct != null ? 'netsh_percent_converted' : 'unavailable',
      rx: rx != null ? +rx : null
    };
  });
}

// ---------- mobile signal (ADB over the USB cable) ----------
let cellInfo = null, adbBusy = false, adbNote = '';
function pollPhone() {
  if (adbBusy) return;
  adbBusy = true;
  execFile(CFG.adb, ['shell', 'dumpsys telephony.registry'], { timeout: 4000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
    adbBusy = false;
    let note = '';
    if (err) note = 'Cannot read the phone signal with ADB. Is USB debugging on and the phone allowed? (' + String(err.message).split('\n')[0] + ')';
    else {
      const sims = parseRegistry(String(out));
      const s = chooseSim(sims, CFG.sim);
      if (s && s.dbm != null) cellInfo = { at: performance.now(), dbm: s.dbm, type: s.type, operator: s.operator, sim: s.sim };
      else note = 'Cannot tell which SIM carries the data. Found: ' + sims.map(x => 'SIM ' + x.sim + ' ' + (x.operator || '?') + ' ' + x.dbm + ' dBm').join(', ') + '. Add --sim 0 or --sim 1.';
    }
    if (note !== adbNote) { adbNote = note; if (note) console.log('  NOTE: ' + note); }
  });
}
// ---------- adapters, IPs and sockets ----------
function refreshPaths() {
  const ifs = os.networkInterfaces();
  for (const p of paths) {
    const ip = selfTest ? '127.0.0.1' : ((ifs[p.adapter] || []).find(a => a.family === 'IPv4' && !a.internal) || {}).address || null;
    if (ip === p.ip && p.sock) continue;
    if (p.sock) { try { p.sock.close(); } catch (e) {} p.sock = null; p.ready = false; }
    p.ip = ip;
    if (!ip) continue;
    const s = dgram.createSocket('udp4');
    s.on('error', () => {});                       // e.g. "network unreachable" while an adapter is going down
    s.on('message', msg => onReply(p, msg));
    p.sock = s; p.ready = false;
    s.bind({ address: ip, port: 0 }, () => { if (p.sock === s) p.ready = true; });
    if (!selfTest) console.log('  ' + (p.kind === 'wifi' ? 'Wi-Fi ' : 'Mobile') + ' path uses adapter "' + p.adapter + '" with IP ' + ip);
  }
}

function sendProbe(p, now) {
  const buf = Buffer.alloc(64);
  buf.write('CRS1', 0, 'ascii');
  buf.writeUInt8(p.idx, 4);
  buf.writeUInt32BE(runId, 8);
  buf.writeUInt32BE(p.seq, 12);
  const pr = { seq: p.seq, sendT: now, recvT: null };
  p.seq++; p.sentTotal++;
  p.probes.push(pr); p.bySeq.set(pr.seq, pr);
  if (p.sock && p.ready) p.sock.send(buf, CFG.port, CFG.server, () => {});
}

function onReply(p, msg) {
  const now = performance.now();
  if (msg.length < 16 || msg.toString('ascii', 0, 4) !== 'CRS1' || msg.readUInt8(4) !== p.idx || msg.readUInt32BE(8) !== runId) return;
  const pr = p.bySeq.get(msg.readUInt32BE(12));
  if (pr && pr.recvT == null) pr.recvT = now;
}

// ---------- one CSV row per path ----------
function measure(p, now) {
  const W = CFG.windowMs, L = CFG.lateMs;
  // Loss: messages sent between 1.5 s and 0.5 s ago (their fate is known by now).
  let sent = 0, lost = 0;
  // Delay and jitter: replies that arrived in the last 1 s.
  const rtts = [];
  for (const pr of p.probes) {
    if (pr.sendT > now - W - L && pr.sendT <= now - L) { sent++; if (pr.recvT == null || pr.recvT - pr.sendT > L) lost++; }
    if (pr.recvT != null && pr.recvT > now - W) rtts.push(pr.recvT - pr.sendT);
  }
  // Drop history we no longer need.
  while (p.probes.length && p.probes[0].sendT < now - W - L - 1000) p.bySeq.delete(p.probes.shift().seq);

  const up = !!p.ip && rtts.length > 0;
  const rtt = rtts.length ? rtts.reduce((a, b) => a + b, 0) / rtts.length : 999;
  let jit = 100;
  if (rtts.length >= 2) { let d = 0; for (let i = 1; i < rtts.length; i++) d += Math.abs(rtts[i] - rtts[i - 1]); jit = d / (rtts.length - 1); }
  else if (rtts.length === 1) jit = 0;
  const loss = sent ? 100 * lost / sent : (p.ip ? 0 : 100);

  let rssi, raw = '', src, bw, bwSrc, net;
  if (p.kind === 'wifi') {
    const w = wifiInfo && now - wifiInfo.at < 3000 ? wifiInfo : null;
    if (w && w.connected && w.dbm != null) { rssi = w.dbm; raw = w.dbm; src = w.src; }
    else if (w && !w.connected) { rssi = DOWN_DBM; src = 'wifi_disconnected'; }
    else { rssi = NEUTRAL_DBM; src = 'unavailable'; }
    bw = w && w.rx != null ? w.rx : 0; bwSrc = w && w.rx != null ? 'link_rate_estimate' : 'unavailable';
    net = w && w.ssid ? 'Wi-Fi ' + w.ssid : 'Wi-Fi';
  } else {
    const c = cellInfo && now - cellInfo.at < 5000 ? cellInfo : null;
    if (!p.ip) { rssi = DOWN_DBM; src = 'adapter_missing'; }
    else if (c) { raw = c.dbm; rssi = c.dbm + CFG.cellOffsetDb; src = 'phone_rsrp_plus_' + CFG.cellOffsetDb + 'dB'; }
    else { rssi = NEUTRAL_DBM; src = 'unavailable'; }
    bw = p.ip ? CFG.cellBwMbps : 0; bwSrc = 'fixed_estimate';
    net = 'Mobile ' + (c ? (c.type.toUpperCase() + (c.operator ? ' ' + c.operator : '')) : '4G/5G');
  }
  return {
    rssi: r1(rssi), raw: raw === '' ? '' : r1(raw), src, rtt: r1(rtt), loss: r1(loss), jit: r1(jit), bw: r1(bw), bwSrc, up,
    net: net.replace(/[,\r\n]/g, ' '), sent, lost, replies: rtts.length
  };
}

// ---------- main ----------
const runId = (Math.random() * 0xffffffff) >>> 0;
fs.mkdirSync(CFG.outDir, { recursive: true });
const stamp = localDate();
let base = path.join(CFG.outDir, stamp + '_' + CFG.name), file = base + '.csv', n = 2;
while (fs.existsSync(file)) file = base + '_' + (n++) + '.csv';
const out = fs.createWriteStream(file);
out.write('t_ms,path_id,rssi_dbm,rtt_ms,loss_pct,jitter_ms,bw_mbps,link_up,rssi_raw_dbm,rssi_source,bw_source,network,probes_counted,probes_lost,replies,wall_clock\n');

console.log('\nCoReS recorder' + (selfTest ? '  [SELF-TEST: echo server on this laptop, numbers are NOT a real network test]' : ''));
console.log('  Server ' + CFG.server + ':' + CFG.port + '   Saving to ' + file);
refreshPaths();
pollWifi(); pollPhone();

// Check the Wi-Fi signal can be read before recording starts.
setTimeout(() => {
  if (wifiErr === 'location' && !CFG.allowMissingSignal) {
    console.log('\nSTOPPED: Windows will not give the Wi-Fi signal until Location is on.\n  Fix: Settings > Privacy & security > Location > turn on "Location services" AND "Let desktop apps access your location".\n  (Or run with --allow-missing-signal; rows are then marked "unavailable".)');
    out.end(); fs.unlinkSync(file); process.exit(1);
  }
  start();
}, 1200);

let t0 = 0, rowK = 0, timers = [], lastPrint = 0;
function start() {
  t0 = performance.now();
  const sentAt = [0, 0];
  timers.push(setInterval(() => {        // test messages: catch up to 50 per second per path
    const now = performance.now(), due = Math.floor((now - t0) * CFG.probeRate / 1000);
    for (const p of paths) for (let i = 0; i < 3 && sentAt[p.idx] < due; i++) { sendProbe(p, now); sentAt[p.idx]++; }
    if (sentAt[0] < due - 3) { sentAt[0] = due; sentAt[1] = due; }  // after a long pause, don't burst
  }, 5));
  timers.push(setInterval(refreshPaths, 1000));
  timers.push(setInterval(pollWifi, 1000));
  timers.push(setInterval(pollPhone, 1000));
  timers.push(setInterval(writeRows, CFG.rowMs));
  console.log('  Recording. Press Ctrl+C to stop and save.\n');
}

function writeRows() {
  const now = performance.now();
  if (now - t0 < CFG.warmupMs) return;
  const t = rowK++ * CFG.rowMs, clock = new Date().toISOString();
  const m = paths.map(p => measure(p, now));
  paths.forEach((p, i) => {
    const r = m[i];
    out.write([t, p.id, r.rssi, r.rtt, r.loss, r.jit, r.bw, r.up, r.raw, r.src, r.bwSrc, r.net, r.sent, r.lost, r.replies, clock].join(',') + '\n');
  });
  if (now - lastPrint >= 1000) {
    lastPrint = now;
    const s = (r, name) => name + ' ' + (r.up ? 'UP  ' : 'DOWN') + ' sig ' + pad(r.rssi, 6) + ' dBm  delay ' + pad(r.rtt, 5) + ' ms  loss ' + pad(r.loss, 5) + '%  jitter ' + pad(r.jit, 5) + ' ms';
    console.log(pad((t / 1000).toFixed(1), 6) + ' s | ' + s(m[0], 'Wi-Fi') + ' | ' + s(m[1], 'Mobile') + (m[0].src === 'unavailable' || m[1].src === 'unavailable' ? '  (some signal readings unavailable)' : ''));
  }
  if (CFG.durationS && t / 1000 >= CFG.durationS) stop();
}

let stopping = false;
function stop() {
  if (stopping) return; stopping = true;
  timers.forEach(clearInterval);
  for (const p of paths) if (p.sock) try { p.sock.close(); } catch (e) {}
  const meta = {
    file: path.basename(file), started: new Date(Date.now() - (performance.now() - t0)).toISOString(), stopped: new Date().toISOString(),
    seconds: rowK * CFG.rowMs / 1000, computer: os.hostname(), selfTest,
    server: CFG.server + ':' + CFG.port, wifiAdapter: wifiA, cellAdapter: cellA || null, phoneSim: cellInfo && cellInfo.sim, phoneOperator: cellInfo && cellInfo.operator, wifiNetwork: wifiInfo && wifiInfo.ssid,
    settings: { probeRate: CFG.probeRate, rowMs: CFG.rowMs, windowMs: CFG.windowMs, lateMs: CFG.lateMs },
    adjustments: [
      'Mobile signal: phone RSRP + ' + CFG.cellOffsetDb + ' dB so it fits the algorithm\'s Wi-Fi signal scale (raw value kept in rssi_raw_dbm). Competition quick fix; future versions give each technology its own scale.',
      'Wi-Fi signal: from netsh; when only a percentage is available, dBm = % / 2 - 100 (approximation).',
      'Bandwidth: Wi-Fi uses the link rate Windows reports (an estimate); mobile uses a fixed ' + CFG.cellBwMbps + ' Mbps estimate.',
      'Rows with rssi_source "unavailable" use a neutral ' + NEUTRAL_DBM + ' dBm because no reading existed.',
      'Delay, loss and jitter are measured, not adjusted.'
    ]
  };
  fs.writeFileSync(file.replace(/\.csv$/, '.meta.json'), JSON.stringify(meta, null, 2));
  out.end(() => {
    console.log('\nSaved ' + rowK + ' rows per path (' + meta.seconds.toFixed(1) + ' s) to:\n  ' + file + '\nOpen CoReS_Handover_Lab_REAL_DATA.html and press "Load recording".');
    process.exit(0);
  });
}
process.on('SIGINT', stop);

// ---------- helpers ----------
function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) {
    if (!a[i].startsWith('--')) continue;
    const k = a[i].slice(2);
    if (i + 1 < a.length && !a[i + 1].startsWith('--')) o[k] = a[++i]; else o[k] = true;
  }
  return o;
}
function getAdapters() {
  try {
    const j = execFileSync('powershell', ['-NoProfile', '-Command', 'Get-NetAdapter | Select-Object Name,InterfaceDescription,@{n=\'Status\';e={[string]$_.Status}} | ConvertTo-Json'], { encoding: 'utf8', windowsHide: true });
    const v = JSON.parse(j); return Array.isArray(v) ? v : [v];
  } catch (e) { return []; }
}
function findAdb() {
  const local = ['adb.exe', 'D:\\androidDeveloper\\termux.apk\\adb.exe'].map(x => path.resolve(__dirname, x)).find(x => fs.existsSync(x));
  return local || 'adb';
}
function isWifi(a) { return /wi-?fi|wireless|802\.11|wlan/i.test(a.Name + ' ' + a.InterfaceDescription) && !/virtual|hyper-v|bluetooth/i.test(a.InterfaceDescription); }
function isCell(a) { return /ndis|apple mobile device ethernet|mobile broadband|android|huawei|tether/i.test(a.InterfaceDescription) && !/virtual|hyper-v|bluetooth|wi-?fi/i.test(a.InterfaceDescription); }
function listAdapters() {
  const list = getAdapters();
  console.log('Network adapters on this laptop:');
  for (const a of list) console.log('  ' + pad(a.Name, 30, true) + ' ' + pad(String(a.Status), 13, true) + a.InterfaceDescription + (isWifi(a) ? '   <- Wi-Fi path' : isCell(a) ? '   <- Mobile path (phone)' : ''));
}
function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function r1(x) { return Math.round(x * 10) / 10; }
function pad(x, n, right) { x = String(x); while (x.length < n) x = right ? x + ' ' : ' ' + x; return x; }
function localDate() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
