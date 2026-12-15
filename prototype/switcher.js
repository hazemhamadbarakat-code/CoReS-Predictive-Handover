// CoReS live switcher: REAL network switching, steered by the unchanged CoReS algorithm (arm E).
//
// What it does, 5 times per second:
//   1. Measures the Wi-Fi path and the mobile path (same method as recorder.js: 50 UDP test
//      messages per second per path to the echo server, plus Wi-Fi and phone signal readings).
//   2. Gives the measurements to handover-core.js (arm E, predictive make-before-break) and reads
//      which path CoReS wants. The algorithm code and its settings are NOT changed.
//   3. If CoReS wants the other path, moves the WireGuard tunnel there. WireGuard sends its encrypted
//      packets to a small relay inside this program, and the relay sends them out of the chosen adapter.
//      Anything inside the tunnel (the call) keeps its address and goes on.
//   4. Sends its own 50-per-second "call stream" THROUGH the tunnel and counts the packets lost
//      around every switch. That gives the real handover gap (ms) and packet loss.
//
// Modes:
//   --mode cores    CoReS decides (default).          Keys: w = force Wi-Fi, m = force mobile, a = back to CoReS
//   --mode manual   You decide with the w / m keys.   Use this first, to test the switching itself
//   --mode watch    Never switches. Windows does its own failover. This is the BASELINE run
//
// Usage (see SWITCHING.md). Needs PowerShell opened with "Run as administrator", except watch mode and --dry-run.
//   node switcher.js --server <SERVER_IP> --tunnel 10.8.0.1 --name S1_manual_run1 --mode manual
//   node switcher.js --server <SERVER_IP> --tunnel 10.8.0.1 --name S2_cores_walk-out_run1
'use strict';
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { performance } = require('perf_hooks');
const core = require('./handover-core.js');
const { parseRegistry, chooseSim } = require('./adb-signal.js');

// ---------- settings ----------
const args = parseArgs(process.argv.slice(2));
const CFG = {
  server: args.server,
  port: +(args.port || 9000),
  tunnel: args.tunnel || (/^127\./.test(args.server || '') ? args.server : null),  // echo server's address INSIDE the tunnel
  name: (args.name || 'switch').replace(/[^\w.-]+/g, '-'),
  mode: args.mode || 'cores',
  dryRun: !!args['dry-run'],
  wifiAdapter: args.wifi || null,
  cellAdapter: args.cell || null,
  durationS: args.duration ? +args.duration : 0,
  probeRate: 50,            // test messages per second, per path and for the call stream
  rowMs: 200,               // one decision every 200 ms (the algorithm's sampling interval)
  windowMs: 1000,           // delay, jitter and loss are worked out over the last 1 s
  lateMs: 500,              // a reply later than this is counted as lost
  warmupMs: 1500,
  gapBeforeMs: 1000,        // a switch's packet loss is counted from 1 s before ...
  gapAfterMs: 2000,         // ... to 2 s after the switch command
  overlapMs: args.overlap != null ? +args.overlap : 300,   // make-before-break: after a switch, tunnel packets go out on both paths this long
  silenceMs: args['silence-ms'] != null ? +args['silence-ms'] : 200,   // fast failover: active path silent this long while the other answers
  holdMs: 3000,             // after a fast failover, the failed path is not used again for this long
  cellOffsetDb: args['cell-offset'] != null ? +args['cell-offset'] : 30,  // same input adaptation as recorder.js
  cellBwMbps: args['cell-bw'] != null ? +args['cell-bw'] : 25,
  adb: args.adb || findAdb(),
  sim: args.sim != null ? +args.sim : null,
  allowMissingSignal: !!args['allow-missing-signal'],
  outDir: path.join(__dirname, args['dry-run'] || /^127\./.test(args.server || '') ? 'test-runs' : 'competition-recordings')   // tests stay out of the competition folder
};
const NEUTRAL_DBM = -65, DOWN_DBM = -100;
const P = Object.assign({}, core.DEFAULTS, { seed: 1 });   // the algorithm's own settings, unchanged

if (args.list) { listAdapters(); process.exit(0); }
if (!CFG.server || !CFG.tunnel) {
  console.log('Missing --server <public IP> or --tunnel <tunnel IP>. Example:\n  node switcher.js --server <SERVER_IP> --tunnel 10.8.0.1 --name S1_manual_run1 --mode manual');
  process.exit(1);
}
if (!['cores', 'manual', 'watch'].includes(CFG.mode)) { console.log('--mode must be cores, manual or watch'); process.exit(1); }
const selfTest = /^127\./.test(CFG.server);
const steering = CFG.mode !== 'watch';
const live = steering && !CFG.dryRun && !selfTest;   // only then is the tunnel really steered

// ---------- find the two adapters ----------
const adapters = getAdapters();
const pick = (want, test) => want ? adapters.find(a => a.Name === want) || { Name: want } : adapters.find(test) || {};
const wifiA = pick(CFG.wifiAdapter, isWifi), cellA = pick(CFG.cellAdapter, isCell);
if (!wifiA.Name) { console.log('No Wi-Fi adapter found. Run --list and pass --wifi "<name>".'); process.exit(1); }
if (!cellA.Name && steering && !selfTest) { console.log('No phone (USB tethering) adapter found. Turn on USB tethering, or pass --cell "<name>" (see --list).'); process.exit(1); }

const paths = [
  { idx: 0, id: 'wifi_1', kind: 'wifi', adapter: wifiA.Name, ifIndex: wifiA.ifIndex },
  { idx: 1, id: '5g_1', kind: 'cell', adapter: cellA.Name || '(not found)', ifIndex: cellA.ifIndex }
];
const stream = { idx: 2, id: 'tunnel', kind: 'tunnel' };     // the "call": goes through the WireGuard tunnel
for (const p of [...paths, stream]) Object.assign(p, { ip: null, sock: null, probes: [], bySeq: new Map(), seq: 0, sentTotal: 0, gotTotal: 0 });
stream.ip = 'tunnel';     // its packets are sent and timed by datapath.js

if (live && !isAdmin()) {
  console.log('STOPPED: switching needs administrator rights.\n  Close this window, right-click PowerShell, choose "Run as administrator", and run the same command again.\n  (Or add --dry-run to see what would happen without changing anything.)');
  process.exit(1);
}

// ---------- Wi-Fi signal (netsh), same as recorder.js ----------
let wifiInfo = null, wifiErr = null;
function pollWifi() {
  execFile('netsh', ['wlan', 'show', 'interfaces'], { timeout: 3000, windowsHide: true }, (err, out) => {
    out = String(out || '');
    if (/location permission/i.test(out)) { wifiErr = 'location'; return; }
    if (err && !out) { wifiErr = err.message; return; }
    const blocks = out.split(/\r?\n\s*\r?\n/).filter(b => /^\s*Name\s*:/m.test(b));
    const b = blocks.find(x => new RegExp('^\\s*Name\\s*:\\s*' + escRe(wifiA.Name) + '\\s*$', 'mi').test(x)) || blocks[0];
    if (!b) { wifiErr = 'no Wi-Fi block in netsh output'; return; }
    const g = re => { const m = b.match(re); return m ? m[1].trim() : null; };
    const state = g(/^\s*State\s*:\s*(.+)$/mi), pct = g(/^\s*Signal\s*:\s*(\d+)\s*%/mi), rssi = g(/^\s*Rssi\s*:\s*(-?\d+)/mi);
    const rx = g(/^\s*Receive rate \(Mbps\)\s*:\s*([\d.]+)/mi), ssid = g(/^\s*SSID\s*:\s*(.+)$/mi);
    wifiErr = null;
    wifiInfo = {
      at: performance.now(), connected: /^connected$/i.test(state || ''), ssid,
      dbm: rssi != null ? +rssi : pct != null ? +pct / 2 - 100 : null,
      src: rssi != null ? 'netsh_rssi_dbm' : pct != null ? 'netsh_percent_converted' : 'unavailable',
      rx: rx != null ? +rx : null
    };
  });
}

// ---------- mobile signal (ADB), same as recorder.js ----------
let cellInfo = null, adbBusy = false, adbNote = '';
function pollPhone() {
  if (adbBusy) return;
  adbBusy = true;
  execFile(CFG.adb, ['shell', 'dumpsys telephony.registry'], { timeout: 4000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
    adbBusy = false;
    let note = '';
    if (err) note = 'Cannot read the phone signal with ADB (' + String(err.message).split('\n')[0] + ')';
    else {
      const sims = parseRegistry(String(out));
      const s = chooseSim(sims, CFG.sim);
      if (s && s.dbm != null) cellInfo = { at: performance.now(), dbm: s.dbm, type: s.type, operator: s.operator, sim: s.sim };
      else note = 'Cannot tell which SIM carries the data. Add --sim 0 or --sim 1.';
    }
    if (note !== adbNote) { adbNote = note; if (note) console.log('  NOTE: ' + note); }
  });
}

// ---------- sockets ----------
// Path probes are tied to each adapter's own IP, so they measure that adapter whatever the metrics say.
// The adapter list is read in a background thread: reading it can freeze for seconds while an adapter is switching
// off or on (seen 2026-11-09), and the measurements must not stop then.
let ifSnapshot = os.networkInterfaces();
const { Worker } = require('worker_threads');
const ifWorker = selfTest ? null : new Worker(
  "const os = require('os'); const { parentPort } = require('worker_threads');" +
  "setInterval(() => parentPort.postMessage(os.networkInterfaces()), 100);", { eval: true });
if (ifWorker) { ifWorker.on('message', m => { ifSnapshot = m; if (t0) linkWatch(); }); ifWorker.unref(); }

function refreshPaths() {
  const ifs = ifSnapshot;
  for (const p of paths) {
    const ip = selfTest ? '127.0.0.1' : ((ifs[p.adapter] || []).find(a => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) || {}).address || null;
    if (ip === p.ip && p.sock) continue;
    if (p.sock) { try { p.sock.close(); } catch (e) {} p.sock = null; p.ready = false; }
    p.ip = ip;
    openRelaySock(p, ip);
    if (!ip) continue;
    openSock(p, ip);
    if (!selfTest) console.log('  ' + (p.kind === 'wifi' ? 'Wi-Fi ' : 'Mobile') + ' path uses adapter "' + p.adapter + '" with IP ' + ip);
  }
}
function openSock(p, ip) {
  const s = dgram.createSocket('udp4');
  s.on('error', () => {});
  s.on('message', msg => onReply(p, msg));
  p.sock = s; p.ready = false;
  s.bind(ip ? { address: ip, port: 0 } : { port: 0 }, () => { if (p.sock === s) p.ready = true; });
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
  if (p.sock && p.ready) p.sock.send(buf, CFG.port, p === stream ? CFG.tunnel : CFG.server, err => { if (err && p !== stream) fastFail(p.idx, 'SEND_ERROR'); });
  if (p === stream) tr('cs', pr.seq);
}
function onReply(p, msg) {
  const now = performance.now();
  if (msg.length < 16 || msg.toString('ascii', 0, 4) !== 'CRS1' || msg.readUInt8(4) !== p.idx || msg.readUInt32BE(8) !== runId) return;
  const pr = p.bySeq.get(msg.readUInt32BE(12));
  if (p !== stream) p.lastReply = now;
  if (pr && pr.recvT == null) { pr.recvT = now; if (now - pr.sendT <= CFG.lateMs) p.gotTotal++; if (p === stream) tr('cr', pr.seq, r1(now - pr.sendT)); }
}

// Delay, jitter and loss over the last window (same rules as recorder.js).
function linkStats(p, now, keepMs) {
  const W = CFG.windowMs, L = CFG.lateMs;
  let sent = 0, lost = 0;
  const rtts = [];
  for (const pr of p.probes) {
    if (pr.sendT > now - W - L && pr.sendT <= now - L) { sent++; if (pr.recvT == null || pr.recvT - pr.sendT > L) lost++; }
    if (pr.recvT != null && pr.recvT > now - W) rtts.push(pr.recvT - pr.sendT);
  }
  while (p.probes.length && p.probes[0].sendT < now - keepMs) p.bySeq.delete(p.probes.shift().seq);
  const rtt = rtts.length ? rtts.reduce((a, b) => a + b, 0) / rtts.length : 999;
  let jit = 100;
  if (rtts.length >= 2) { let d = 0; for (let i = 1; i < rtts.length; i++) d += Math.abs(rtts[i] - rtts[i - 1]); jit = d / (rtts.length - 1); }
  else if (rtts.length === 1) jit = 0;
  const loss = sent ? 100 * lost / sent : (p.ip ? 0 : 100);
  return { up: !!p.ip && rtts.length > 0, rtt, jit, loss, sent, lost, replies: rtts.length };
}

function measure(p, now) {
  const st = linkStats(p, now, CFG.windowMs + CFG.lateMs + 1000);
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
    rssi: r1(rssi), raw: raw === '' ? '' : r1(raw), src, rtt: r1(st.rtt), loss: r1(st.loss), jit: r1(st.jit), bw: r1(bw), bwSrc, up: st.up,
    net: net.replace(/[,\r\n]/g, ' '), sent: st.sent, lost: st.lost, replies: st.replies
  };
}

// ---------- switching: the tunnel relay ----------
// WireGuard sends its encrypted packets to this relay (127.0.0.1) instead of straight to the server. The relay
// forwards them to the server from the Wi-Fi or the mobile adapter (each socket is tied to that adapter's own IP),
// whichever path is active. Switching = sending from the other socket: instant, no Windows settings involved.
// Make-before-break: for overlapMs after a switch every packet goes out on BOTH paths. The server's WireGuard drops
// the second copy (replay protection) and follows the newest sender address (roaming), so the call keeps going.
// Tested 2026-11-09: changing Windows adapter and route priorities moved the tunnel unreliably, so that was dropped.
const WG = 'C:\\Program Files\\WireGuard\\wg.exe';
const relay = { port: +(args['relay-port'] || 51821), bytes: [0, 0], lastFromWg: 0,
  tunnelName: null, peer: null, endpoint: null, srvHost: null, srvPort: null, installed: false };
let tunnelSeen = '?';

function setupRelay(done) {
  const t = adapters.find(a => /wireguard/i.test(a.InterfaceDescription || '') && a.Status === 'Up');
  if (!t) return done(new Error('No active WireGuard tunnel. Activate it in the WireGuard app.'));
  relay.tunnelName = t.Name;
  let line;
  try { line = execFileSync(WG, ['show', t.Name, 'endpoints'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/)[0]; }
  catch (e) { return done(new Error('Cannot read the tunnel with wg.exe (' + String(e.message).split('\n')[0] + ')')); }
  const [peer, ep] = line.split(/\s+/);
  if (!peer || !ep || ep === '(none)') return done(new Error('Cannot read the tunnel endpoint (' + line + ')'));
  relay.peer = peer;
  if (/^127\./.test(ep)) {            // a previous run did not finish: the tunnel still points at the relay
    relay.endpoint = CFG.server + ':' + (args['wg-port'] || 51820);
    console.log('  NOTE: the tunnel still pointed at the relay from an earlier run; it will be put back to ' + relay.endpoint);
  } else relay.endpoint = ep;
  const m = relay.endpoint.match(/^(.*):(\d+)$/);
  relay.srvHost = m[1]; relay.srvPort = +m[2];
  relayWait = m => {
    relayWait = null;
    if (m.type === 'relayError') return done(new Error('Relay port ' + relay.port + ' is busy (' + m.msg + '). Add --relay-port 51822'));
    try { execFileSync(WG, ['set', relay.tunnelName, 'peer', relay.peer, 'endpoint', '127.0.0.1:' + relay.port], { windowsHide: true }); }
    catch (e) { return done(new Error('Could not point the tunnel at the relay (' + String(e.message).split('\n')[0] + ')')); }
    relay.installed = true;
    console.log('  Tunnel "' + relay.tunnelName + '" now goes: WireGuard -> relay 127.0.0.1:' + relay.port + ' -> ' + relay.endpoint + ' via the chosen adapter');
    // WireGuard on the laptop also "roams": a reply from the server that reaches it directly (sent before the server
    // learned the relay's address) points it back at the server. Tested 2026-11-09: that happened at once.
    // So: whenever WireGuard has sent nothing to the relay for 600 ms, point it at the relay again.
    relay.keeper = setInterval(() => {
      if (!relay.installed || relay.setting || performance.now() - (relay.lastFromWg || 0) < 600) return;
      relay.setting = true; relay.resets = (relay.resets || 0) + 1;
      execFile(WG, ['set', relay.tunnelName, 'peer', relay.peer, 'endpoint', '127.0.0.1:' + relay.port], { windowsHide: true }, () => { relay.setting = false; });
    }, 250);
    done(null);
  };
  dp.postMessage({ type: 'relay', port: relay.port, srvHost: relay.srvHost, srvPort: relay.srvPort });
}
let relayWait = null;
function restoreRelay() {
  if (!relay.installed) return;
  relay.installed = false;
  clearInterval(relay.keeper);
  try { execFileSync(WG, ['set', relay.tunnelName, 'peer', relay.peer, 'endpoint', relay.endpoint], { windowsHide: true }); console.log('  Tunnel endpoint put back to ' + relay.endpoint + '.'); }
  catch (e) { console.log('  WARNING: could not put the tunnel endpoint back. In the WireGuard app, deactivate and activate the tunnel.'); }
}
// Each path's relay socket (in datapath.js) is tied to that adapter's IP.
function openRelaySock(p, ip) { if (relay.installed) dp.postMessage({ type: 'path', idx: p.idx, ip }); }
// Which paths the data path may fail over to on its own: answering, connected, not recently failed.
function postHealth() {
  const now = performance.now();
  dp.postMessage({ type: 'health', ok: paths.map(p => !!p.ip && !p.linkDown && (p.failUntil || 0) < now && !!p.lastReply && now - p.lastReply < 300) });
}
// Proof of the path: bytes the relay sent on each adapter in the last second.
function startRelayStats() {
  let last = [0, 0];
  timers.push(setInterval(() => {
    const rate = relay.bytes.map((b, i) => (b - last[i]) / 1024); last = relay.bytes.slice();
    if (!relay.installed) return;
    tunnelSeen = rate[0] > 2 * rate[1] && rate[0] > 1 ? 'Wi-Fi' : rate[1] > 2 * rate[0] && rate[1] > 1 ? 'Mobile' : 'both/unclear';
    tunnelSeen += ' (tunnel KB/s Wi-Fi ' + r1(rate[0]) + ', Mobile ' + r1(rate[1]) + '; relay re-pointed ' + (relay.resets || 0) + 'x)';
  }, 1000));
}

let routeActive = -1;       // path the tunnel is really using
const switches = [];
function applyPath(to, reason, who, atOverride, doneByDatapath) {
  if (to === routeActive) return true;
  const target = paths[to], last = lastRow[to];
  // Safety rule (outside the algorithm): only move traffic to a path whose own test messages are coming back right now,
  // and whose adapter Windows still reports as connected.
  if (!doneByDatapath && routeActive >= 0 && (!target.ip || target.linkDown || (target.failUntil || 0) > performance.now() || !last || !last.up)) {
    if (refusedNote !== to) { refusedNote = to; log('REFUSED: ' + label(to) + ' is not answering, traffic stays on ' + label(routeActive)); }
    return false;
  }
  refusedNote = -1;
  const from = routeActive, at = atOverride != null ? atOverride : performance.now();
  routeActive = to;
  tr('switch', from, to);
  if (!doneByDatapath) dp.postMessage({ type: 'active', to, overlap: from >= 0 });
  if (from < 0) return true;                                         // first placement at start, not a handover
  const ev = { n: switches.length + 1, at, t: tNow(), wall: new Date().toISOString(), from: paths[from].id, to: target.id, reason, who, cmdMs: performance.now() - at };
  switches.push(ev);
  log('SWITCH ' + ev.n + ': ' + label(from) + ' -> ' + label(to) + '  (' + who + ', ' + reason + (relay.installed ? ', both paths for ' + CFG.overlapMs + ' ms' : ', relay not active: nothing really moves') + ')');
  setTimeout(() => measureGap(ev), CFG.gapAfterMs + CFG.lateMs + 100);
  return true;
}
let refusedNote = -1;

// Packet loss of the call stream around one switch: the real result of the handover.
function measureGap(ev) {
  const from = ev.at - CFG.gapBeforeMs, to = ev.at + CFG.gapAfterMs;
  let sent = 0, lost = 0, run = 0, longest = 0, maxRtt = 0;
  for (const pr of stream.probes) {
    if (pr.sendT < from || pr.sendT > to) continue;
    sent++;
    const ok = pr.recvT != null && pr.recvT - pr.sendT <= CFG.lateMs;
    if (ok) { run = 0; maxRtt = Math.max(maxRtt, pr.recvT - pr.sendT); } else { lost++; run++; longest = Math.max(longest, run); }
  }
  Object.assign(ev, { sent, lost, gapMs: longest * 1000 / CFG.probeRate, maxRtt, seen: tunnelSeen });
  evOut.write([ev.n, ev.t, ev.wall, ev.from, ev.to, ev.reason, ev.who, r1(ev.cmdMs), sent, lost, r1(100 * lost / Math.max(1, sent)), ev.gapMs, r1(maxRtt), tunnelSeen.replace(/,/g, ';')].join(',') + '\n');
  log('  RESULT switch ' + ev.n + ': call stream lost ' + lost + ' of ' + sent + ' packets, longest gap ' + ev.gapMs + ' ms, worst delay ' + Math.round(maxRtt) + ' ms');
  log('         tunnel traffic now seen on: ' + tunnelSeen + (tunnelSeen.startsWith(label(paths.findIndex(p => p.id === ev.to))) ? '  OK, the tunnel really moved' : '  WARNING: the tunnel may NOT have moved'));
}

// ---------- CoReS decision ----------
const trace = { dt: CFG.rowMs, name: 'Live', paths: paths.map(p => ({ id: p.id, label: p.id })), samples: [], startPath: 0 };
let coresWant = 0, coresState = 'STABLE', override = CFG.mode === 'manual' ? 0 : null;
function decide() {
  // The algorithm is causal: running it again on everything so far gives the same past decisions,
  // and its decision for the newest sample is the live one.
  const out = core.simulate(trace, 'E', P);
  const k = trace.samples.length - 1;
  coresWant = out.active[k]; coresState = core.HSTATES[out.hstate[k]];
  for (const e of out.events) if (e.k === k) log('CoReS: ' + e.reason + (e.to ? ' -> ' + e.to : ''));
  const eventsNow = out.events.filter(e => e.k === k && e.kind === 'switch');
  return eventsNow.length ? eventsNow[eventsNow.length - 1].reason : 'CORES';
}

// ---------- main ----------
const runId = (Math.random() * 0xffffffff) >>> 0;
fs.mkdirSync(CFG.outDir, { recursive: true });
let base = path.join(CFG.outDir, localDate() + '_' + CFG.name), file = base + '.csv', n = 2;
while (fs.existsSync(file)) file = base + '_' + (n++) + '.csv';
const out = fs.createWriteStream(file);
out.write('t_ms,path_id,rssi_dbm,rtt_ms,loss_pct,jitter_ms,bw_mbps,link_up,rssi_raw_dbm,rssi_source,bw_source,network,probes_counted,probes_lost,replies,traffic_on,cores_choice,cores_state,mode,call_rtt_ms,call_loss_pct,wall_clock\n');
const evFile = file.replace(/\.csv$/, '.switches.csv');
const evOut = fs.createWriteStream(evFile);
// Optional per-packet trace (--trace) to find where a gap comes from. Off by default.
const traceOut = args.trace ? fs.createWriteStream(file.replace(/\.csv$/, '.trace.csv')) : null;
if (traceOut) traceOut.write('ms,event,a,b\n');
function tr(ev, a, b) { if (traceOut) traceOut.write((performance.now() - (t0 || 0)).toFixed(1) + ',' + ev + ',' + (a == null ? '' : a) + ',' + (b == null ? '' : b) + '\n'); }
// The relay and the test call run in their own thread (datapath.js), so pauses in this thread cannot hold up the call.
const dp = new Worker(path.join(__dirname, 'datapath.js'), { workerData: {
  runId, tunnel: CFG.tunnel, port: CFG.port, probeRate: CFG.probeRate, overlapMs: CFG.overlapMs, holdMs: CFG.holdMs, steering,
  tracePath: args.trace ? file.replace(/\.csv$/, '.trace-datapath.csv') : null } });
let dpStopped = null;
dp.on('message', m => {
  const toMain = a => a - performance.timeOrigin;
  if (m.type === 'call') {
    for (const [seq, t] of m.sent) { const pr = { seq, sendT: toMain(t), recvT: null }; stream.probes.push(pr); stream.bySeq.set(seq, pr); stream.sentTotal++; }
    for (const [seq, t] of m.recv) { const pr = stream.bySeq.get(seq); if (pr && pr.recvT == null) { pr.recvT = toMain(t); if (pr.recvT - pr.sendT <= CFG.lateMs) stream.gotTotal++; } }
  } else if (m.type === 'stat') { relay.bytes = m.bytes; if (m.lastFromWgAbs) relay.lastFromWg = toMain(m.lastFromWgAbs); }
  else if (m.type === 'sendError') { paths[m.idx].failUntil = toMain(m.atAbs) + CFG.holdMs; tr('senderr', m.idx); }
  else if (m.type === 'switched') applyPath(m.to, m.why, 'safety', toMain(m.atAbs), true);
  else if (m.type === 'relayReady' || m.type === 'relayError') { if (relayWait) relayWait(m); }
  else if (m.type === 'stopped') { if (dpStopped) dpStopped(); }
});
evOut.write('switch_no,t_ms,wall_clock,from_path,to_path,reason,decided_by,command_ms,call_packets_sent,call_packets_lost,call_loss_pct,longest_gap_ms,worst_call_rtt_ms,tunnel_seen_on\n');

console.log('\nCoReS live switcher  mode: ' + CFG.mode.toUpperCase() + (CFG.dryRun ? '  [DRY-RUN: no settings are changed]' : '') + (selfTest ? '  [SELF-TEST: nothing is switched, numbers are NOT a real network test]' : ''));
console.log('  Server ' + CFG.server + ':' + CFG.port + '   call stream to ' + CFG.tunnel + ' (inside the tunnel)');
console.log('  Wi-Fi = "' + wifiA.Name + '" (index ' + wifiA.ifIndex + ')   Mobile = "' + (cellA.Name || 'not found') + '" (index ' + cellA.ifIndex + ')');
console.log('  Saving to ' + file);
if (live) setupRelay(err => { if (err) { console.log('\nSTOPPED: ' + err.message); process.exit(1); } for (const p of paths) openRelaySock(p, p.ip); });
refreshPaths(); pollWifi(); pollPhone();

setTimeout(() => {
  if (wifiErr === 'location' && !CFG.allowMissingSignal) {
    console.log('\nSTOPPED: Windows will not give the Wi-Fi signal until Location is on (see HOW-TO.md, step A1).');
    out.end(); evOut.end(); try { fs.unlinkSync(file); fs.unlinkSync(evFile); } catch (e) {} process.exit(1);
  }
  start();
}, 1200);

let t0 = 0, rowK = 0, timers = [], lastPrint = 0, lastRow = [null, null];
function start() {
  t0 = performance.now();
  // CoReS starts on Wi-Fi (startPath 0); if Wi-Fi has no connection at all, the tunnel starts on mobile.
  if (steering) applyPath(override != null ? override : (!paths[0].ip && paths[1].ip ? 1 : 0), 'START', 'start');
  startRelayStats();
  dp.postMessage({ type: 'start', t0Abs: performance.timeOrigin + t0 });
  const sentAt = [0, 0];
  const all = paths;
  timers.push(setInterval(() => {
    const now = performance.now(), due = Math.floor((now - t0) * CFG.probeRate / 1000);
    for (const p of all) for (let i = 0; i < 3 && sentAt[p.idx] < due; i++) { sendProbe(p, now); sentAt[p.idx]++; }
    if (steering && routeActive >= 0) { const a = paths[routeActive]; if (a.lastReply && now - a.lastReply > CFG.silenceMs) fastFail(routeActive, 'SILENCE'); }
    if (sentAt[0] < due - 3) sentAt.fill(due);
  }, 5));
  timers.push(setInterval(refreshPaths, 1000));
  timers.push(setInterval(pollWifi, 1000));
  timers.push(setInterval(pollPhone, 1000));
  timers.push(setInterval(tick, CFG.rowMs));
  console.log('  Running. ' + (CFG.mode === 'watch' ? '' : 'Keys: w = Wi-Fi, m = mobile, a = CoReS decides. ') + 'Ctrl+C (or q) stops and saves.\n');
  keys();
}

function tick() {
  const now = performance.now();
  if (now - t0 < CFG.warmupMs) return;
  const t = rowK++ * CFG.rowMs, clock = new Date().toISOString();
  const m = paths.map(p => measure(p, now));
  lastRow = m;
  trace.samples.push(m.map(r => ({ t, rssi: r.rssi, rtt: r.rtt, loss: r.loss, jit: r.jit, bw: r.bw, up: r.up })));
  const reason = decide();
  postHealth();
  if (CFG.mode !== 'watch') {
    if (override != null) applyPath(override, 'MANUAL', 'person');
    else applyPath(coresWant, reason, 'CoReS');
  }
  judgeStream(now);
  const call = linkStats(stream, now, CFG.gapBeforeMs + CFG.gapAfterMs + 5000);
  const on = CFG.mode === 'watch' ? 'windows' : paths[routeActive] ? paths[routeActive].id : '';
  paths.forEach((p, i) => {
    const r = m[i];
    out.write([t, p.id, r.rssi, r.rtt, r.loss, r.jit, r.bw, r.up, r.raw, r.src, r.bwSrc, r.net, r.sent, r.lost, r.replies,
      on, paths[coresWant].id, coresState, CFG.mode + (override != null && CFG.mode === 'cores' ? '_override' : ''), r1(call.rtt), r1(call.loss), clock].join(',') + '\n');
  });
  if (now - lastPrint >= 1000) {
    lastPrint = now;
    const s = (r, nm) => nm + ' ' + (r.up ? 'UP  ' : 'DOWN') + pad(r.rssi, 6) + ' dBm ' + pad(r.rtt, 5) + ' ms ' + pad(r.loss, 4) + '%';
    console.log(pad((t / 1000).toFixed(1), 6) + ' s | ' + s(m[0], 'Wi-Fi') + ' | ' + s(m[1], 'Mobile') +
      ' || call via ' + (CFG.mode === 'watch' ? 'Windows choice' : label(routeActive)) + ': ' + (call.up ? Math.round(call.rtt) + ' ms ' : 'NO REPLY ') + r1(call.loss) + '% loss' +
      ' | tunnel on ' + tunnelSeen.split(' (')[0] + ' | CoReS wants ' + label(coresWant) + ' (' + coresState + ')' + (override != null ? ' [manual: ' + label(override) + ']' : ''));
  }
  if (CFG.durationS && t / 1000 >= CFG.durationS) stop();
}

function keys() {
  // --script "10:m,20:w,25:q" presses keys by itself (seconds after start), for unattended tests
  if (typeof args.script === 'string') for (const s of args.script.split(',')) {
    const [sec, key] = s.split(':');
    setTimeout(() => onKey(key), +sec * 1000);
  }
  if (process.stdin.isTTY) process.stdin.setRawMode(true);   // one key press is enough; piped input (tests) also works
  process.stdin.resume(); process.stdin.setEncoding('utf8');
  process.stdin.on('data', d => onKey(d.trim() || d));
}
function onKey(k) {
  if (k === '\u0003' || k === 'q') return stop();
  if (k === 'x' || k === 'y') return cutWifi(k === 'x');           // test only: x = switch the Wi-Fi adapter off, y = on again
  if (CFG.mode === 'watch') return;
  if (k === 'w') { override = 0; log('Manual: Wi-Fi'); }
  else if (k === 'm') { override = 1; log('Manual: mobile'); }
  else if (k === 'a' && CFG.mode === 'cores') { override = null; log('CoReS decides again'); }
}

// Link-down safety layer (outside the algorithm), every 100 ms: if Windows says the active adapter has lost its
// connection (no usable IPv4 address), the tunnel moves to the other path at once. CoReS itself only sees this
// through its measurements, about 1.5 s later (tested 2026-11-09: 1640 ms outage vs 160 ms for Windows alone).
function hasLink(p) {
  return ((ifSnapshot[p.adapter] || []).some(a => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')));
}
// Fast failover (outside the algorithm). A sudden drop shows up first as send errors on that adapter's sockets
// (about 20 ms after the drop) or as silence; Windows removes the adapter's address only ~300 ms later
// (traced 2026-11-10). Either one moves the tunnel at once if the other path is answering, and the failed
// path is not used again for holdMs, so CoReS cannot move back onto a dead link.
function fastFail(i, why) {
  const now = performance.now(), p = paths[i], o = paths[1 - i];
  p.failUntil = now + CFG.holdMs;
  if (!steering || routeActive !== i) return;
  if (o.linkDown || (o.failUntil || 0) > now || !o.lastReply || now - o.lastReply > 300) return;
  tr('fail', i, why);
  applyPath(1 - i, why, 'safety');
}

function linkWatch() {
  if (selfTest) return;
  for (const p of paths) {
    const down = !hasLink(p);
    // On a link change, start testing a returning path at once, not at the next 1 s refresh.
    if (down !== !!p.linkDown) { p.linkDown = down; refreshPaths(); postHealth(); tr('link', p.idx, down ? 1 : 0); log('LINK ' + (down ? 'DOWN' : 'UP') + ': Windows reports the ' + label(p.idx) + ' adapter ' + (down ? 'lost its connection' : 'connected again')); }
  }
  if (!steering || routeActive < 0) return;
  const other = 1 - routeActive;
  if (paths[routeActive].linkDown && !paths[other].linkDown) applyPath(other, 'LINK_DOWN', 'safety');
}

// Test event: the Wi-Fi adapter is switched off (a sudden, total Wi-Fi loss) and later on again. Needs administrator.
const wifiCuts = [];
let wifiIsCut = false;
function cutWifi(off) {
  if (selfTest || CFG.dryRun) return log('WI-FI ' + (off ? 'CUT' : 'BACK') + ' (not done in a test run)');
  wifiIsCut = off;
  wifiCuts.push({ t: tNow(), what: off ? 'wifi_off' : 'wifi_on', wall: new Date().toISOString() });
  tr('cut', off ? 1 : 0);
  log('WI-FI ' + (off ? 'CUT: Wi-Fi adapter switched off' : 'BACK: Wi-Fi adapter switched on (it reconnects by itself)'));
  if (off && wifiInfo && wifiInfo.ssid) cutWifi.ssid = wifiInfo.ssid;
  execFile('netsh', ['interface', 'set', 'interface', 'name=' + wifiA.Name, 'admin=' + (off ? 'disabled' : 'enabled')], { windowsHide: true }, () => {
    // Windows does not always rejoin the network by itself after the adapter comes back (seen 2026-11-09), so ask it to.
    if (!off && cutWifi.ssid) setTimeout(() => execFile('netsh', ['wlan', 'connect', 'name=' + cutWifi.ssid, 'interface=' + wifiA.Name], { windowsHide: true }, () => {}), 3000);
  });
}

// Whole-run outage of the call stream: the longest run of packets with no reply in time, wherever it happened.
const outage = { run: 0, runStart: 0, longest: 0, longestAt: 0, lost: 0 };
function judgeStream(now) {
  for (const pr of stream.probes) {
    if (pr.judged || pr.sendT > now - CFG.lateMs) continue;
    pr.judged = true;
    if (pr.recvT != null && pr.recvT - pr.sendT <= CFG.lateMs) { outage.run = 0; continue; }
    outage.lost++;
    if (outage.run++ === 0) outage.runStart = pr.sendT;
    if (outage.run > outage.longest) { outage.longest = outage.run; outage.longestAt = outage.runStart; }
  }
}

let stopping = false;
function stop() {
  if (stopping) return; stopping = true;
  timers.forEach(clearInterval);
  dp.postMessage({ type: 'pause' });
  log('Stopping: waiting ' + ((CFG.gapAfterMs + CFG.lateMs + 300) / 1000) + ' s to finish measuring the last switch ...');
  setTimeout(finish, CFG.gapAfterMs + CFG.lateMs + 300);
}
function finish() {
  if (ifWorker) ifWorker.terminate();
  for (const p of [...paths, stream]) if (p.sock) try { p.sock.close(); } catch (e) {}
  restoreRelay();
  if (wifiIsCut) try { execFileSync('netsh', ['interface', 'set', 'interface', 'name=' + wifiA.Name, 'admin=enabled'], { windowsHide: true }); console.log('  Wi-Fi adapter switched on again.'); } catch (e) {}
  judgeStream(performance.now() + CFG.lateMs);
  const done = switches.filter(s => s.gapMs != null);
  const meta = {
    file: path.basename(file), switchesFile: path.basename(evFile), mode: CFG.mode, dryRun: CFG.dryRun, selfTest,
    started: new Date(Date.now() - (performance.now() - t0)).toISOString(), stopped: new Date().toISOString(), seconds: rowK * CFG.rowMs / 1000,
    computer: os.hostname(), server: CFG.server + ':' + CFG.port, tunnelEcho: CFG.tunnel + ':' + CFG.port,
    wifiAdapter: wifiA.Name, cellAdapter: cellA.Name || null, phoneSim: cellInfo && cellInfo.sim, phoneOperator: cellInfo && cellInfo.operator, wifiNetwork: wifiInfo && wifiInfo.ssid,
    algorithm: 'handover-core.js arm E (predictive make-before-break), default settings, unchanged',
    switching: relay.installed || switches.length ? 'Tunnel relay: WireGuard sends to 127.0.0.1:' + relay.port + '; the relay forwards each encrypted packet to ' + relay.endpoint + ' from the chosen adapter. After a switch, packets go out on both paths for ' + CFG.overlapMs + ' ms (make-before-break). The tunnel address does not change. Each switch records which path the relay sent the tunnel bytes on.' : 'none (watch mode: WireGuard and Windows choose the path)',
    tunnelBytesSent: { wifi: relay.bytes[0], mobile: relay.bytes[1] }, relayRepointed: relay.resets || 0,
    safetyRule: 'Outside the algorithm: traffic is only moved to a path whose own test messages are answered and whose adapter Windows reports connected; if the active adapter loses its connection (checked every 100 ms, LINK_DOWN), shows send errors (SEND_ERROR) or gets no replies for ' + CFG.silenceMs + ' ms (SILENCE) while the other path answers, traffic moves to the other path at once, and the failed path is not used again for ' + CFG.holdMs / 1000 + ' s.',
    callStream: { sent: stream.sentTotal, answeredInTime: stream.gotTotal, lossPct: r1(100 * (1 - stream.gotTotal / Math.max(1, stream.sentTotal))) },
    longestCallOutageMs: outage.longest * 1000 / CFG.probeRate,
    longestCallOutageStartS: outage.longest ? r1((outage.longestAt - t0 - CFG.warmupMs) / 1000) : null,
    callPacketsLost: outage.lost,
    wifiCuts,
    overlapMs: CFG.overlapMs,
    switchList: switches.map(s => ({ n: s.n, t_s: s.t / 1000, from: s.from, to: s.to, reason: s.reason, by: s.who, lost: s.lost, gapMs: s.gapMs, tunnelSeen: s.seen })),
    switches: switches.length,
    meanGapMs: done.length ? r1(done.reduce((a, s) => a + s.gapMs, 0) / done.length) : null,
    maxGapMs: done.length ? Math.max(...done.map(s => s.gapMs)) : null,
    adjustments: [
      'Same measurement method and signal adjustments as recorder.js (mobile RSRP + ' + CFG.cellOffsetDb + ' dB, Wi-Fi % converted when no dBm, bandwidth estimates).',
      'Handover gap = longest run of call-stream packets with no reply within ' + CFG.lateMs + ' ms, from ' + CFG.gapBeforeMs / 1000 + ' s before to ' + CFG.gapAfterMs / 1000 + ' s after each switch, times 20 ms.'
    ]
  };
  fs.writeFileSync(file.replace(/\.csv$/, '.meta.json'), JSON.stringify(meta, null, 2));
  if (traceOut) traceOut.end();
  evOut.end(); out.end(() => {
    console.log('\nSaved:\n  ' + file + '\n  ' + evFile);
    console.log('Call stream: ' + meta.callStream.sent + ' packets sent, ' + meta.callStream.lossPct + '% lost.  Switches: ' + meta.switches +
      (meta.meanGapMs != null ? '  (average gap ' + meta.meanGapMs + ' ms, worst ' + meta.maxGapMs + ' ms)' : ''));
    console.log('Longest call outage in the whole run: ' + meta.longestCallOutageMs + ' ms' + (meta.longestCallOutageStartS != null ? ' (starting at ' + meta.longestCallOutageStartS + ' s)' : '') + ', ' + meta.callPacketsLost + ' call packets lost in total.');
    exitAfterDatapath();
  });
}
// Let the data path finish writing its trace, then quit (at most 1.5 s).
function exitAfterDatapath() {
  const go = () => { try { dp.terminate(); } catch (e) {} process.exit(0); };
  dpStopped = go;
  dp.postMessage({ type: 'stop' });
  setTimeout(go, 1500);
}
process.on('SIGINT', stop);
process.on('uncaughtException', e => { console.log('ERROR: ' + e.stack); restoreRelay(); process.exit(1); });

// ---------- helpers ----------
function tNow() { return Math.max(0, (rowK - 1) * CFG.rowMs); }
function label(i) { return i === 0 ? 'Wi-Fi' : i === 1 ? 'Mobile' : '(none)'; }
function log(s) { console.log('  [' + (tNow() / 1000).toFixed(1) + ' s] ' + s); }
function isAdmin() { try { execFileSync('net', ['session'], { stdio: 'ignore', windowsHide: true }); return true; } catch (e) { return false; } }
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
    const j = execFileSync('powershell', ['-NoProfile', '-Command', 'Get-NetAdapter | Select-Object Name,InterfaceDescription,ifIndex,@{n=\'Status\';e={[string]$_.Status}} | ConvertTo-Json'], { encoding: 'utf8', windowsHide: true });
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
  console.log('Network adapters on this laptop:');
  for (const a of getAdapters()) console.log('  ' + pad(a.Name, 30, true) + ' index ' + pad(a.ifIndex, 3, true) + ' ' + pad(String(a.Status), 13, true) + a.InterfaceDescription + (isWifi(a) ? '   <- Wi-Fi path' : isCell(a) ? '   <- Mobile path (phone)' : ''));
}
function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function r1(x) { return Math.round(x * 10) / 10; }
function pad(x, n, right) { x = String(x); while (x.length < n) x = right ? x + ' ' : ' ' + x; return x; }
function localDate() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
