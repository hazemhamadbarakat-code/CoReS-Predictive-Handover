/* reproduce-report.js: ADDITIONAL evaluation helper supplied with the First Phase Edge Report.
   It is not part of the approved demo. It calls the existing simulation API in "handover-core 2.js"
   and "demo-scenarios.js" without changing either file, and prints the report's aggregation:

     quality-problem time  = stats.disrupted (s), the existing metric
     original-packet loss  = pkt.lost / pkt.generated * 100, computed per run
     extra copies          = pkt.redundantSent / pkt.generated * 100, computed per run

   Each value is averaged over the seeds; "sd" is the sample standard deviation (n - 1).
   Printed values are rounded to two decimals with toFixed(2); unrounded values go to the JSON file.

   Usage (run from the folder that contains the simulation files):
     node reproduce-report.js                         all eight report scenarios, seeds 1-20
     node reproduce-report.js wall                    one scenario (ids: wall gradual sudden dip allbad hover controlled multiwifi)
     node reproduce-report.js wall --seeds 1-20       explicit seed range
     node reproduce-report.js all --slow-poll-ms 200  supplementary equal-polling run (arms A and B check every 200 ms)

   The two custom scenarios use the report configuration below, not the demo-scenarios.js defaults.
   Output: console table, plus report-results/<label>.json and report-results/<label>_per_seed.csv
   under the current working directory. */
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('./handover-core 2.js');
const Demo = require('./demo-scenarios.js');

const REPORT_CONFIG = {
  wifiCount: 3,
  wifiStrengths: [-50, -65, -78],
  outages: { count: 3, duration: 3, target: 'wifi' },
  parameters: { prepareFailProb: 0, recoverSlope: 0.15, packetRate: 50 }
};
const ARMS = ['B', 'A', 'E', 'C', 'D'];

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
const which = positional[0] || 'all';
const [s0, s1] = String(opt('--seeds', '1-20')).split('-').map(Number);
const slowPollMs = opt('--slow-poll-ms', null);

const demo = Demo.create(REPORT_CONFIG);
const P = Object.assign({}, H.DEFAULTS, REPORT_CONFIG.parameters, { transportMode: 'udp' });
if (slowPollMs !== null) P.slowPollMs = Number(slowPollMs);
const ids = which === 'all' ? demo.scenarios.map(s => s.id) : [which];
if (!ids.every(id => demo.scenarios.some(s => s.id === id))) {
  console.error('Unknown scenario. Ids: ' + demo.scenarios.map(s => s.id).join(', '));
  process.exit(1);
}

const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const sd = a => { const m = mean(a); return a.length > 1 ? Math.sqrt(a.reduce((s, x) => s + (x - m) * (x - m), 0) / (a.length - 1)) : 0; };
const strideOf = arm => (arm === 'A' || arm === 'B') ? Math.max(1, Math.round(P.slowPollMs / P.dt)) : 1;

const label = (which === 'all' ? 'all' : which) + '_seeds' + s0 + '-' + s1 + '_slowPoll' + P.slowPollMs;
const perSeed = ['scenario,seed,arm,check_interval_ms,quality_problem_s,generated,lost,original_loss_pct,extra_copies,extra_copies_pct,switches'];
const summary = { helper: 'reproduce-report.js', seeds: [s0, s1], parameters: { dt: P.dt, slowPollMs: P.slowPollMs, packetRate: P.packetRate, transportMode: P.transportMode, recoverSlope: P.recoverSlope, prepareFailProb: P.prepareFailProb }, customConfig: REPORT_CONFIG, scenarios: {} };

console.log('Seeds ' + s0 + '-' + s1 + ', udp-like, ' + P.packetRate + ' packets/s. Check interval: A and B ' + (strideOf('A') * P.dt) + ' ms (slowPollMs ' + P.slowPollMs + '), C, D and E ' + P.dt + ' ms.');
console.log('Values: mean ± sample SD over seeds; loss and extra copies are means of per-run percentages.\n');
console.log('scenario    arm  quality-problem s   original loss %   extra copies %   (check ms)');
for (const id of ids) {
  const v = {}; ARMS.forEach(a => v[a] = { q: [], loss: [], extra: [], sw: [] });
  for (let seed = s0; seed <= s1; seed++) {
    const r = demo.run(id, seed, P);
    for (const a of ARMS) {
      const st = r.arms[a].stats, pk = r.arms[a].pkt;
      const loss = pk.lost / pk.generated * 100, extra = pk.redundantSent / pk.generated * 100;
      v[a].q.push(st.disrupted); v[a].loss.push(loss); v[a].extra.push(extra); v[a].sw.push(st.switches);
      perSeed.push([id, seed, a, strideOf(a) * P.dt, st.disrupted, pk.generated, pk.lost, loss, pk.redundantSent, extra, st.switches].join(','));
    }
  }
  summary.scenarios[id] = {};
  for (const a of ARMS) {
    const x = v[a], row = {
      checkIntervalMs: strideOf(a) * P.dt,
      qualityProblemS: { mean: mean(x.q), sd: sd(x.q) },
      originalLossPct: { mean: mean(x.loss), sd: sd(x.loss) },
      extraCopiesPct: { mean: mean(x.extra), sd: sd(x.extra) },
      switches: { mean: mean(x.sw) }
    };
    summary.scenarios[id][a] = row;
    if (a === 'C' || a === 'D') continue;   // internal controls: in the JSON/CSV only
    const f = o => (o.mean.toFixed(2) + ' ± ' + o.sd.toFixed(2)).padStart(16);
    console.log(id.padEnd(11), a.padEnd(4), f(row.qualityProblemS), ' ', f(row.originalLossPct), ' ', f(row.extraCopiesPct), String(row.checkIntervalMs).padStart(9));
  }
  console.log('            internal controls, mean quality-problem s: C ' + summary.scenarios[id].C.qualityProblemS.mean.toFixed(2) + ', D ' + summary.scenarios[id].D.qualityProblemS.mean.toFixed(2));
}
const outDir = path.join(process.cwd(), 'report-results');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, label + '.json'), JSON.stringify(summary, null, 2));
fs.writeFileSync(path.join(outDir, label + '_per_seed.csv'), perSeed.join('\n'));
console.log('\nwrote report-results/' + label + '.json and report-results/' + label + '_per_seed.csv');
