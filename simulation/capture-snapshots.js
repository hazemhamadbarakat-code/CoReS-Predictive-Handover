/* capture-snapshots.js: ADDITIONAL helper supplied with the First Phase Edge Report (not part of the approved demo).
   Opens the unmodified CoReS_Handover_Lab.html in headless Microsoft Edge, sets the scenario through the page's own
   controls, and saves PNG screenshots of the timeline and the network readout at the default cursor (the first
   CoReS switch). Nothing in the page is altered; values are read back from the page and written to snapshots.json.

   Requires: the demo served over HTTP, e.g.  python -m http.server 8771 --bind 127.0.0.1  (run in this folder)
   Usage:    node capture-snapshots.js [baseUrl] [outDir]
             defaults: http://localhost:8771  ../figures                                                        */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const base = process.argv[2] || 'http://localhost:8771';
const outDir = path.resolve(process.argv[3] || path.join(__dirname, '..', 'figures'));
const PORT = 9333;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cores-edge-'));
  const edge = spawn(EDGE, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile,
    '--no-first-run', '--hide-scrollbars', '--force-color-profile=srgb', 'about:blank'], { stdio: 'ignore' });
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    try { target = (await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json()).find(t => t.type === 'page'); } catch (e) { }
  }
  if (!target) throw Error('Edge did not start');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r, { once: true }));
  let id = 0; const pending = new Map(), waiters = [];
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method) waiters.filter(w => w.method === m.method).forEach(w => { w.resolve(m); waiters.splice(waiters.indexOf(w), 1); });
  });
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, m => m.error ? rej(Error(method + ': ' + m.error.message)) : res(m.result)); ws.send(JSON.stringify({ id: i, method, params })); });
  const once = method => new Promise(resolve => waiters.push({ method, resolve }));
  const evaluate = async expr => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw Error(r.exceptionDetails.text + ' ' + JSON.stringify(r.exceptionDetails.exception)); return r.result.value; };

  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  const loaded = once('Page.loadEventFired');
  await send('Page.navigate', { url: base + '/CoReS_Handover_Lab.html' });
  await loaded;
  await evaluate('document.fonts.ready.then(() => true)');
  await sleep(800);

  const rectOf = sel => evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }; })()`);
  async function shot(sel, file, pad = 0) {
    const r = await rectOf(sel);
    const clip = { x: Math.max(0, r.x - pad), y: Math.max(0, r.y - pad), width: r.width + 2 * pad, height: r.height + 2 * pad, scale: 1 };
    const img = await send('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: true });
    fs.writeFileSync(path.join(outDir, file), Buffer.from(img.data, 'base64'));
    return file;
  }
  const state = () => evaluate(`(() => { const s = window.labReviewState(); const rows = [...document.querySelectorAll('#readout tbody tr')].map(tr => [...tr.cells].map(c => c.innerText)); const o = { scenario: s.scenario, seed: +document.getElementById('seed').value, time: document.querySelector('#readout .tt').innerText, rows }; if (s.scenario === 'multiwifi') o.wifiStrengths = s.wifiStrengths.slice(0, s.wifiCount); return o; })()`);

  const manifest = { page: 'CoReS_Handover_Lab.html', capturedAt: new Date().toISOString(), viewport: '1280x900 CSS px at 2x', snapshots: [] };

  // 1. Building exit (default scenario 'wall'), seed 1, default cursor = first CoReS switch.
  let s = await state();
  manifest.snapshots.push(Object.assign(s, { files: [await shot('#readout .tablewrap', 'snapshot_wall_seed1_readout.png'), await shot('#chartbox', 'snapshot_wall_seed1_timeline.png')] }));

  // 2. Multiple Wi-Fi: three candidates at -50, -65, -78 dBm via the page's own controls.
  await evaluate(`(() => { const c = document.getElementById('wifiCount'); c.value = 3; c.dispatchEvent(new Event('change')); return true; })()`);
  await sleep(400);
  await evaluate(`(() => { const v = [-50, -65, -78]; for (let i = 0; i < 3; i++) { const e = document.getElementById('wifi_' + i); e.value = v[i]; e.dispatchEvent(new Event('change')); } return true; })()`);
  await sleep(800);
  s = await state();
  manifest.snapshots.push(Object.assign(s, { files: [await shot('#readout .tablewrap', 'snapshot_multiwifi_seed1_readout.png'), await shot('#chartbox', 'snapshot_multiwifi_seed1_timeline.png')] }));

  fs.writeFileSync(path.join(outDir, 'snapshots.json'), JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify(manifest.snapshots.map(x => ({ scenario: x.scenario, seed: x.seed, wifi: x.wifiStrengths, time: x.time, rows: x.rows.map(r => r.join(' | ')) })), null, 1));
  ws.close(); edge.kill();
  await sleep(500);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { }
}
main().catch(e => { console.error(e); process.exit(1); });
