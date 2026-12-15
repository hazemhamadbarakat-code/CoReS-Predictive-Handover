/* seed1-events.js: seed-1 event timings behind the report's page 7 narrative.
   Usage: node seed1-events.js <evaluation folder> [--slow-poll-ms 200] [--cores-poll-ms 2000]
   --slow-poll-ms sets the check interval of MADM SAW (B) and RSSI (A); the unmodified core is used.
   --cores-poll-ms (optional) also checks CoReS every N ms, through the in-memory patch in rebase-2s.js. */
'use strict';
const fs = require('fs'), path = require('path'), Module = require('module');
const evalDir = path.resolve(process.argv[2]);
const opt = (n) => { const i = process.argv.indexOf(n); return i > 0 ? Number(process.argv[i + 1]) : null; };
const slow = opt('--slow-poll-ms'), cores = opt('--cores-poll-ms');
const corePath = path.join(evalDir, 'handover-core 2.js');
if (cores) {
  const { patchSource } = require(path.join(evalDir, 'rebase-2s.js'));
  const m = new Module(corePath, module); m.filename = corePath; m.paths = Module._nodeModulePaths(evalDir);
  m._compile(patchSource(fs.readFileSync(corePath, 'utf8')), corePath); m.loaded = true; require.cache[corePath] = m;
}
const H = require(corePath);
const Demo = require(path.join(evalDir, 'demo-scenarios.js'));
const demo = Demo.create({ wifiCount: 3, wifiStrengths: [-50, -65, -78], outages: { count: 3, duration: 3, target: 'wifi' },
  parameters: { prepareFailProb: 0, recoverSlope: 0.15, packetRate: 50 } });
const P = Object.assign({}, H.DEFAULTS, { prepareFailProb: 0, recoverSlope: 0.15, packetRate: 50, transportMode: 'udp' });
if (slow) P.slowPollMs = slow;
if (cores) P.coresPollMs = cores;
console.log('check interval: A and B ' + P.slowPollMs + ' ms, CoReS ' + (cores || P.dt) + ' ms; seed 1');
for (const id of ['wall', 'sudden', 'allbad', 'hover']) {
  const r = demo.run(id, 1, P);
  const wifi = 0, N = r.arms.E.N, dt = r.trace.dt;
  let kImp = -1, kDown = -1, kWarn = -1;
  for (let k = 0; k < N; k++) { const s = r.trace.samples[k][wifi]; if (kImp < 0 && H.isImpaired(s)) kImp = k; if (kDown < 0 && !s.up) kDown = k; if (kWarn < 0 && r.arms.E.pfail[wifi][k] >= 0.25) kWarn = k; }
  const firstDup = [...r.arms.E.dupTo].findIndex(v => v >= 0);
  console.log('\n' + id + ': Wi-Fi first impaired ' + (kImp * dt / 1000) + ' s, first down ' + (kDown < 0 ? '-' : kDown * dt / 1000 + ' s') +
    ', CoReS warning >= 0.25 at ' + (kWarn < 0 ? '-' : kWarn * dt / 1000 + ' s') + ', first protective copy ' + (firstDup < 0 ? '-' : firstDup * dt / 1000 + ' s'));
  for (const a of ['B', 'A', 'E']) {
    const x = r.arms[a];
    const sw = x.events.filter(e => e.kind === 'switch').map(e => (e.t / 1000).toFixed(1) + ' s ' + e.from + '->' + e.to + ' ' + e.reason);
    const ho = (x.handovers || []).map(h => h.kind + ' move ' + (h.tMigration / 1000).toFixed(1) + ' s, gap ' + h.interruptionMs + ' ms, old path released ' + (h.tDrainEnd == null ? '-' : (h.tDrainEnd / 1000).toFixed(2) + ' s'));
    console.log('  ' + a + ': lost ' + x.pkt.lost + ' of ' + x.pkt.generated + '; switches ' + sw.length + (sw.length <= 6 ? ': ' + sw.join('; ') : '') + (a === 'E' && ho.length ? '\n     ' + ho.join('\n     ') : ''));
  }
}
