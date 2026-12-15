// node ablate.js [seeds]: switch each improvement off alone and show the effect on arm E (sums over all six scenarios)
const H = require('./handover-core 2.js'); const n = +process.argv[2] || 20;
const variants = {
  'all improvements on': {},
  'v1 behaviour (all off)': { warmStandby: false, commitHoldMs: 0, recoverSlope: 99, returnDwell: 0, emergencyNE: 3, redundancy: false },
  '- warm standby': { warmStandby: false },
  '- commit hold': { commitHoldMs: 0 },
  '- recovery check': { recoverSlope: 99 },
  '- anti ping-pong': { returnDwell: 0 },
  '- fast emergency': { emergencyNE: 3 },
  '- redundancy': { redundancy: false },
};
const per = ['sudden', 'dip', 'hover', 'wall'];
console.log('variant'.padEnd(26), 'disrupted interrupt switches pingpong unneeded pktLost dupCopies | sudden.disr dip.sw hover.pp wall.lost');
for (const [name, ov] of Object.entries(variants)) {
  const P = Object.assign({}, H.DEFAULTS, ov), t = { disrupted: 0, interruptS: 0, switches: 0, pingpong: 0, unneeded: 0, pkt_lost: 0, pkt_redundantSent: 0 }, by = {};
  for (const s of H.SCENARIOS) { const e = H.aggregate(s, n, P).arms.E; for (const k in t) t[k] += e[k]; by[s.id] = e; }
  const f = (x, d = 1) => x.toFixed(d).padStart(9);
  console.log(name.padEnd(26), f(t.disrupted), f(t.interruptS, 2), f(t.switches), f(t.pingpong), f(t.unneeded), f(t.pkt_lost), f(t.pkt_redundantSent, 0), '|', f(by.sudden.disrupted), f(by.dip.switches), f(by.hover.pingpong), f(by.wall.pkt_lost));
}
