/* CLI for the handover simulator.
   node run-sim.js                      comparison table, all scenarios, 20 seeds
   node run-sim.js wall 3 [udp|tcp] [settings.json]         one scenario + seed, writes out/*.csv (events, handovers, packets)  */
'use strict';
const fs = require('fs');
const H = require('./handover-core 2.js');
const [, , id, seedArg, mode, settingsFile] = process.argv;
const config=settingsFile?JSON.parse(fs.readFileSync(settingsFile,'utf8')):{};
const demo=require('./demo-scenarios.js').create(config);
const P = Object.assign({}, H.DEFAULTS, config.parameters||{}, mode ? { transportMode: mode } : {});
const f = (x, d = 1) => x.toFixed(d);

if (!id) {
  const SEEDS = 20;
  console.log('Mean over ' + SEEDS + ' seeds, udp-like packets at ' + P.packetRate + '/s. B = threshold-based MADM (SAW), A = RSSI threshold, E = CoReS predictive make-before-break\n');
  console.log('scenario  arm  disrupted  interrupt  switches  pingpong  unneeded  emerg  pktLost  inflightDiscard');
  for (const s of demo.scenarios) {
    const a={};for(const arm of ['B','A','E'])a[arm]={};
    for(let seed=1;seed<=SEEDS;seed++){const r=demo.run(s.id,seed,P);for(const arm of ['B','A','E']){for(const [key,val] of Object.entries(r.arms[arm].stats))if(typeof val==='number')a[arm][key]=(a[arm][key]||0)+val/SEEDS;for(const [key,val] of Object.entries(r.arms[arm].pkt||{}))if(typeof val==='number')a[arm]['pkt_'+key]=(a[arm]['pkt_'+key]||0)+val/SEEDS;}}
    for (const m of ['B', 'A', 'E']) {
      const x = a[m];
      console.log(s.id.padEnd(9), m.padEnd(4), f(x.disrupted).padStart(9), f(x.interruptS, 2).padStart(10), f(x.switches).padStart(9),
        f(x.pingpong).padStart(9), f(x.unneeded).padStart(9), f(x.emergencies).padStart(6), f(x.pkt_lost).padStart(8), f(x.pkt_inflightDiscarded).padStart(16));
    }
  }
} else {
  const scn = demo.scenarios.find(s => s.id === id);
  if (!scn) { console.error('scenarios: ' + demo.scenarios.map(s => s.id).join(', ')); process.exit(1); }
  const seed = +seedArg || 1, r = demo.run(scn.id, seed, P), o = r.arms.E;
  fs.mkdirSync('out', { recursive: true });
  const base = 'out/' + id + '_seed' + seed;
  fs.writeFileSync(base + '_trace.csv', H.traceToCSV(r.trace));
  fs.writeFileSync(base + '_decisions.csv', H.decisionCSV(r.trace, o));
  fs.writeFileSync(base + '_events.csv', H.eventsCSV(o));
  fs.writeFileSync(base + '_handovers.csv', H.handoversCSV(o));
  if (o.packets) fs.writeFileSync(base + '_packets.csv', H.packetsCSV(r.trace, o));
  console.log(scn.name + ', seed ' + seed + '\n');
  o.events.forEach(e => console.log(String(e.t).padStart(6) + ' ms  ' + e.kind.padEnd(6) + e.from + (e.to ? ' -> ' + e.to : '') + '  ' + e.reason));
  console.log('\nE stats', o.stats, '\nE packets', o.pkt, '\nwrote ' + base + '_*.csv');
}
