/* rebase-2s.js: every number the First Phase Edge Report V2 needs, with every method checking every 2 s.
   Loads the team's unmodified "handover-core 2.js" and patches it IN MEMORY only:
     1. arms D and E use a check stride of P.coresPollMs / dt (A and B keep slowPollMs, as before);
     2. the trend window is counted in checks: max(3, W / check interval), i.e. 3 checks at 2 s;
     3. between two CoReS checks the last decision on protective copies / warm standby is held.
   With coresPollMs unset the patched core reproduces the original results exactly (--verify).
   Usage: node rebase-2s.js <evaluation folder> <out folder> [--verify] */
'use strict';
const fs = require('fs');
const path = require('path');
const Module = require('module');

const evalDir = path.resolve(process.argv[2]);
const outDir = path.resolve(process.argv[3]);
const verify = process.argv.includes('--verify');
fs.mkdirSync(outDir, { recursive: true });

const PATCHES = [
  ["const stride = (arm === 'A' || arm === 'B') ? Math.max(1, Math.round(P.slowPollMs / dt)) : 1;",
   "const stride = (arm === 'A' || arm === 'B') ? Math.max(1, Math.round(P.slowPollMs / dt)) : ((arm === 'D' || arm === 'E') && P.coresPollMs) ? Math.max(1, Math.round(P.coresPollMs / dt)) : 1;"],
  ["const Wn = Math.max(3, Math.round(P.W * 1000 / dt));",
   "const Wn = Math.max(3, Math.round(P.W * 1000 / (dt * stride)));"],
  ["      for (let p = 0; p < np; p++) {\n        out.U[p][k] = cur.U[p];",
   "      if (arm === 'E' && stride > 1 && k % stride !== 0 && k > 0) { out.dupTo[k] = out.dupTo[k - 1]; out.warm[k] = out.warm[k - 1]; }\n      for (let p = 0; p < np; p++) {\n        out.U[p][k] = cur.U[p];"]
];
function patchSource(src) {
  src = src.replace(/\r\n/g, '\n');
  for (const [from, to] of PATCHES) {
    const n = src.split(from).length - 1;
    if (n !== 1) throw new Error('patch anchor found ' + n + ' times: ' + from.slice(0, 70));
    src = src.replace(from, to);
  }
  return src;
}
module.exports = { PATCHES, patchSource };
if (require.main !== module) return;

const corePath = path.join(evalDir, 'handover-core 2.js');
const m = new Module(corePath, module);
m.filename = corePath; m.paths = Module._nodeModulePaths(evalDir);
m._compile(patchSource(fs.readFileSync(corePath, 'utf8')), corePath);
m.loaded = true; require.cache[corePath] = m;
const H = m.exports;
const Demo = require(path.join(evalDir, 'demo-scenarios.js'));

const REPORT_CONFIG = { wifiCount: 3, wifiStrengths: [-50, -65, -78], outages: { count: 3, duration: 3, target: 'wifi' },
  parameters: { prepareFailProb: 0, recoverSlope: 0.15, packetRate: 50 } };
const demo = Demo.create(REPORT_CONFIG);
const BASE = Object.assign({}, H.DEFAULTS, REPORT_CONFIG.parameters, { transportMode: 'udp' });
const P2 = Object.assign({}, BASE, { coresPollMs: 2000 });
const IDS = ['wall', 'gradual', 'sudden', 'dip', 'allbad', 'hover', 'controlled', 'multiwifi'];
const ARMS = ['B', 'A', 'D', 'E'];
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const sd = a => { const mu = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - mu) ** 2, 0) / (a.length - 1)); };

function table(P, ids) {
  const res = {}, perSeed = [];
  for (const id of ids) {
    res[id] = {};
    const v = {}; ARMS.forEach(a => v[a] = { q: [], loss: [], extra: [], sw: [], pp: [], allBadSw: [] });
    for (let seed = 1; seed <= 20; seed++) {
      const r = demo.run(id, seed, P);
      for (const a of ARMS) {
        const st = r.arms[a].stats, pk = r.arms[a].pkt;
        v[a].q.push(st.disrupted); v[a].loss.push(pk.lost / pk.generated * 100); v[a].extra.push(pk.redundantSent / pk.generated * 100);
        v[a].sw.push(st.switches); v[a].pp.push(st.pingpong); v[a].allBadSw.push(st.allBadSwitches);
        perSeed.push([id, seed, a, r.arms[a].stride * P.dt, st.disrupted, pk.generated, pk.lost, pk.redundantSent, st.switches].join(','));
      }
    }
    for (const a of ARMS) res[id][a] = { check: null, q: mean(v[a].q), qsd: sd(v[a].q), loss: mean(v[a].loss), extra: mean(v[a].extra), sw: mean(v[a].sw), pp: mean(v[a].pp), allBadSw: mean(v[a].allBadSw) };
  }
  return { res, perSeed };
}

const out = {};
if (verify) {
  const t = table(BASE, ['wall', 'gradual', 'sudden', 'dip', 'allbad', 'hover']);
  out.verify200 = t.res;
  console.log('verify (CoReS 200 ms, should equal report Tables 6 and 7):');
  for (const id in t.res) console.log(id.padEnd(10), ARMS.map(a => a + ' ' + t.res[id][a].q.toFixed(2) + '/' + t.res[id][a].loss.toFixed(2) + '/' + t.res[id][a].extra.toFixed(2)).join('  '));
}
const t2 = table(P2, IDS);
out.all2s = t2.res;
console.log('\nall methods every 2 s:');
for (const id in t2.res) console.log(id.padEnd(10), ARMS.map(a => a + ' ' + t2.res[id][a].q.toFixed(2) + '±' + t2.res[id][a].qsd.toFixed(2) + '/' + t2.res[id][a].loss.toFixed(2) + '/' + t2.res[id][a].extra.toFixed(2) + ' sw' + t2.res[id][a].sw.toFixed(1)).join('  '));
fs.writeFileSync(path.join(outDir, 'all2s_per_seed.csv'), ['scenario,seed,arm,check_interval_ms,quality_problem_s,generated,lost,extra_copies,switches'].concat(t2.perSeed).join('\n'));

// feature-removal (same variants and aggregation as ablate.js), CoReS checking every 2 s
const variants = {
  'all improvements on': {}, '- commit hold': { commitHoldMs: 0 }, '- recovery check': { recoverSlope: 99 },
  '- anti ping-pong': { returnDwell: 0 }, '- fast emergency': { emergencyNE: 3 }, '- redundancy': { redundancy: false }
};
out.ablate2s = {};
console.log('\nfeature removal at 2 s (sums over H.SCENARIOS, 20 seeds):');
for (const [name, ov] of Object.entries(variants)) {
  const P = Object.assign({}, H.DEFAULTS, ov, { coresPollMs: 2000 });
  const t = { disrupted: 0, switches: 0, pingpong: 0, pkt_lost: 0, pkt_redundantSent: 0 }, by = {};
  for (const s of H.SCENARIOS) { const e = H.aggregate(s, 20, P).arms.E; for (const k in t) t[k] += e[k]; by[s.id] = e; }
  out.ablate2s[name] = { total: t, suddenDisr: by.sudden.disrupted, dipSw: by.dip.switches, hoverPp: by.hover.pingpong, wallLost: by.wall.pkt_lost };
  console.log(name.padEnd(22), 'lost', t.pkt_lost.toFixed(1), 'copies', t.pkt_redundantSent.toFixed(0), '| sudden.disr', by.sudden.disrupted.toFixed(2), 'dip.sw', by.dip.switches.toFixed(2), 'hover.pp', by.hover.pingpong.toFixed(2));
}

// seed-1 event timelines
function events(id) {
  const r = demo.run(id, 1, P2), o = {};
  for (const a of ARMS) {
    const x = r.arms[a];
    o[a] = { switches: x.events.filter(e => e.kind === 'switch').map(e => ({ t: e.t, from: e.from, to: e.to, reason: e.reason })),
      info: x.events.filter(e => e.kind === 'info').map(e => ({ t: e.t, reason: e.reason, to: e.to })),
      lost: x.pkt.lost, generated: x.pkt.generated, extra: x.pkt.redundantSent };
  }
  const E = r.arms.E, N = E.N, dt = r.trace.dt;
  o.E.handovers = E.handovers;
  const firstDup = [...E.dupTo].findIndex(v => v >= 0);
  o.E.firstCopiesT = firstDup >= 0 ? firstDup * dt : null;
  const wifi = 0;
  let kWarn = -1; for (let k = 0; k < N; k++) if (E.pfail[wifi][k] >= 0.25) { kWarn = k; break; }
  o.E.firstWarningT = kWarn >= 0 ? kWarn * dt : null;
  let kImp = -1; for (let k = 0; k < N; k++) { const s = r.trace.samples[k][wifi]; if (H.isImpaired(s)) { kImp = k; break; } }
  o.wifiFirstImpairedT = kImp >= 0 ? kImp * dt : null;
  let kDown = -1; for (let k = 0; k < N; k++) if (!r.trace.samples[k][wifi].up) { kDown = k; break; }
  o.wifiFirstDownT = kDown >= 0 ? kDown * dt : null;
  o.paths = r.trace.paths.map(p => p.id);
  return o;
}
out.events = { wall: events('wall'), sudden: events('sudden'), multiwifi: events('multiwifi') };
console.log('\nwall seed 1:', JSON.stringify({ warn: out.events.wall.E.firstWarningT, copies: out.events.wall.E.firstCopiesT, imp: out.events.wall.wifiFirstImpairedT, down: out.events.wall.wifiFirstDownT,
  E: out.events.wall.E.switches, Eho: out.events.wall.E.handovers.map(h => [h.kind, h.tPrepStart, h.tMigration, h.tDrainEnd, h.interruptionMs]), A: out.events.wall.A.switches, B: out.events.wall.B.switches,
  lost: ARMS.map(a => a + ':' + out.events.wall[a].lost + '/' + out.events.wall[a].generated) }));
console.log('sudden seed 1:', JSON.stringify({ down: out.events.sudden.wifiFirstDownT, E: out.events.sudden.E.switches, A: out.events.sudden.A.switches, B: out.events.sudden.B.switches }));
console.log('multiwifi seed 1:', JSON.stringify({ paths: out.events.multiwifi.paths, E: out.events.multiwifi.E.switches }));
fs.writeFileSync(path.join(outDir, 'rebase-2s-results.json'), JSON.stringify(out, null, 1));
console.log('\nwrote', path.join(outDir, 'rebase-2s-results.json'));
