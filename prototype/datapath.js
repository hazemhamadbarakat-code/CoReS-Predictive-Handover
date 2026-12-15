// Data path of switcher.js, run in its own thread (worker). It carries the call, so nothing else may hold it up.
// Measured 2026-11-10: the main thread pauses for 40-600 ms now and then (starting netsh/adb, Windows busy while
// an adapter switches off). With the relay in the main thread, each pause was a real hiccup for the call.
//
// What runs here:
//   - the WireGuard relay: WireGuard -> 127.0.0.1:<port> -> server, out of the active path (see switcher.js);
//   - the test call stream: 50 packets/s through the tunnel to the echo server, with send and reply times;
//   - fast failover on send errors: if sending on the active path fails and the other path is healthy (as last
//     reported by the main thread), the relay moves at once and tells the main thread afterwards.
'use strict';
const dgram = require('dgram');
const fs = require('fs');
const { parentPort, workerData: W } = require('worker_threads');
const { performance } = require('perf_hooks');

const abs = () => performance.timeOrigin + performance.now();   // same clock in both threads
let t0Abs = abs();
const traceOut = W.tracePath ? fs.createWriteStream(W.tracePath) : null;
if (traceOut) traceOut.write('ms,event,a,b\n');
function tr(ev, a, b) { if (traceOut) traceOut.write((abs() - t0Abs).toFixed(1) + ',' + ev + ',' + (a == null ? '' : a) + ',' + (b == null ? '' : b) + '\n'); }

// ---------- relay ----------
const relay = { sock: null, srvHost: null, srvPort: null, wgAddr: null, active: 0, dupUntil: 0, bytes: [0, 0], lastFromWg: 0 };
const paths = [0, 1].map(idx => ({ idx, ip: null, sock: null, ready: false, healthy: false, failUntil: 0 }));

function startRelay(m) {
  relay.srvHost = m.srvHost; relay.srvPort = m.srvPort;
  const s = dgram.createSocket('udp4');
  s.on('error', e => parentPort.postMessage({ type: 'relayError', msg: e.message }));
  s.on('message', (msg, r) => { relay.wgAddr = r; relay.lastFromWg = abs(); tr('wg', r.port, msg.length); relaySend(msg); });
  s.bind({ address: '127.0.0.1', port: m.port }, () => { relay.sock = s; parentPort.postMessage({ type: 'relayReady' }); });
}
// Encrypted tunnel packet from WireGuard: out of the active path (and, during the overlap, the other one too).
function relaySend(msg) {
  const out = abs() < relay.dupUntil ? [relay.active, 1 - relay.active] : [relay.active];
  for (const i of out) {
    const p = paths[i];
    if (p.sock && p.ready) {
      p.sock.send(msg, relay.srvPort, relay.srvHost, err => { if (err) { tr('err', i, err.code); sendError(i); } });
      relay.bytes[i] += msg.length; tr('out', i, msg.length);
    } else tr('nosock', i);
  }
}
// Each path's relay socket, tied to that adapter's IP. Replies from the server go back to WireGuard.
function setPath(idx, ip) {
  const p = paths[idx];
  if (p.ip === ip && p.sock) return;
  if (p.sock) { try { p.sock.close(); } catch (e) {} p.sock = null; p.ready = false; }
  p.ip = ip;
  if (!ip || !relay.sock) return;
  const s = dgram.createSocket('udp4');
  s.on('error', () => {});
  s.on('message', (msg, r) => {
    if (r.address !== relay.srvHost || !relay.wgAddr) return;
    relay.sock.send(msg, relay.wgAddr.port, relay.wgAddr.address, () => {}); tr('in', idx, msg.length);
  });
  p.sock = s;
  s.bind({ address: ip, port: 0 }, () => { if (p.sock === s) p.ready = true; });
}
function setActive(to, overlap) {
  if (to === relay.active && !overlap) return;
  if (overlap && to !== relay.active) relay.dupUntil = abs() + W.overlapMs;
  relay.active = to;
  tr('active', to);
}
// A send error appears about 20 ms after an adapter drops (Windows removes its address only ~300 ms later).
function sendError(i) {
  const now = abs(), p = paths[i], o = paths[1 - i];
  const first = p.failUntil < now;
  p.failUntil = now + W.holdMs;
  if (first) parentPort.postMessage({ type: 'sendError', idx: i, atAbs: now });
  if (relay.active !== i || !W.steering) return;
  if (!o.healthy || o.failUntil > now || !o.sock || !o.ready) return;
  setActive(1 - i, true);
  tr('fail', i, 'SEND_ERROR');
  parentPort.postMessage({ type: 'switched', from: i, to: 1 - i, why: 'SEND_ERROR', atAbs: now });
}

// ---------- test call stream (through the tunnel) ----------
const call = { sock: null, seq: 0, sent: [], recv: [], t0: 0, timer: null };
function startCall(m) {
  t0Abs = m.t0Abs; call.t0 = m.t0Abs;
  const s = dgram.createSocket('udp4');
  s.on('error', () => {});
  s.on('message', msg => {
    if (msg.length < 16 || msg.toString('ascii', 0, 4) !== 'CRS1' || msg.readUInt8(4) !== 2 || msg.readUInt32BE(8) !== W.runId) return;
    const seq = msg.readUInt32BE(12), now = abs();
    call.recv.push([seq, now]); tr('cr', seq);
  });
  s.bind({ port: 0 }, () => {
    call.sock = s;
    let sentDue = 0;
    call.timer = setInterval(() => {     // catch up to probeRate per second, never more than 3 at once
      const now = abs(), due = Math.floor((now - call.t0) * W.probeRate / 1000);
      if (sentDue < due - 3) sentDue = due - 1;
      for (let i = 0; i < 3 && sentDue < due; i++, sentDue++) {
        const buf = Buffer.alloc(64);
        buf.write('CRS1', 0, 'ascii'); buf.writeUInt8(2, 4); buf.writeUInt32BE(W.runId, 8); buf.writeUInt32BE(call.seq, 12);
        call.sent.push([call.seq, now]); tr('cs', call.seq);
        call.seq++;
        s.send(buf, W.port, W.tunnel, () => {});
      }
    }, 5);
  });
  setInterval(flush, 50);
}
function flush() {
  if (call.sent.length || call.recv.length) {
    parentPort.postMessage({ type: 'call', sent: call.sent, recv: call.recv });
    call.sent = []; call.recv = [];
  }
}
setInterval(() => parentPort.postMessage({ type: 'stat', bytes: relay.bytes, lastFromWgAbs: relay.lastFromWg }), 250);

// ---------- messages from the main thread ----------
parentPort.on('message', m => {
  if (m.type === 'relay') startRelay(m);
  else if (m.type === 'path') setPath(m.idx, m.ip);
  else if (m.type === 'active') setActive(m.to, m.overlap);
  else if (m.type === 'health') m.ok.forEach((ok, i) => { paths[i].healthy = ok; });
  else if (m.type === 'start') startCall(m);
  else if (m.type === 'pause') { if (call.timer) clearInterval(call.timer); call.timer = null; }
  else if (m.type === 'stop') {
    if (call.timer) clearInterval(call.timer);
    flush();
    const done = () => parentPort.postMessage({ type: 'stopped' });
    if (traceOut) traceOut.end(done); else done();
  }
});
