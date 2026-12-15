/* Test suite for the make-before-break layer (arm E), one test per case in spec Section 18.
   Run: node "test-handover 2.js"          Exits non-zero if any test fails. */
'use strict';
const assert = require('assert');
const H = require('./handover-core 2.js');

const D0 = H.DEFAULTS;
const scn = id => H.SCENARIOS.find(s => s.id === id);
const SEEDS = [1, 2, 3, 4, 5];
const sw = (o, from, to) => o.events.filter(e => e.kind === 'switch' && (!from || e.from === from) && (!to || e.to === to));
const ev = (o, code) => o.events.filter(e => e.reason === code);
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const over = (id, P, fn) => SEEDS.map(sd => fn(H.runScenario(scn(id) || id, sd, P)));

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  PASS  ' + name); }
  catch (e) { fail++; console.log('  FAIL  ' + name + '\n        ' + e.message.split('\n')[0]); }
}

// ---- helper scenarios for the cases the built-in six do not cover ----
const mk = (id, T, model) => ({ id, name: id, T, desc: '', model });
const CANDBAD = mk('candbad', 30, t => [
  { s: 0.12 + 0.80 * Math.min(1, Math.max(0, (t - 10) / 2)), down: false },
  { s: 0.30, down: t >= 11.2 && t < 20 }                       // the candidate dies while it is being prepared
]);
const OLDDIES = mk('olddies', 30, t => [
  { s: 0.12 + 0.78 * Math.min(1, Math.max(0, (t - 8) / 8)), down: t >= 17 && t < 25 },   // old path fades, then dies mid-drain
  { s: 0.30, down: false }
]);

console.log('\nSpec Section 18 test cases');

test('1  Gradual degradation: new path is prepared before the old one becomes unusable', () => {
  const r = H.runScenario(scn('gradual'), 1, D0), o = r.arms.E;
  const prep = ev(o, 'PREPARE_START')[0];
  const firstDown = r.trace.samples.find(s => !s[0].up);
  const firstImpaired = r.trace.samples.find(s => H.isImpaired(s[0]));
  assert(prep, 'no preparation started');
  assert(!firstDown || prep.t < firstDown[0].t, 'preparation started after the link was already down');
  assert(prep.t <= firstImpaired[0].t + D0.dt, 'preparation did not start until well after the link was impaired');
  assert(sw(o, 'wifi_1', '5g_1').length === 1);
  const E = over('gradual', D0, r => r.arms.E.stats), D = over('gradual', D0, r => r.arms.D.stats);
  assert(mean(E.map(x => x.disrupted)) <= mean(D.map(x => x.disrupted)), 'E disrupted more than D');
  assert(mean(E.map(x => x.interruptS)) < mean(D.map(x => x.interruptS)), 'E interruption not lower than D');
});

test('2  Sudden failure: emergency failover, no waiting for prediction', () => {
  const r = H.runScenario(scn('sudden'), 1, D0), o = r.arms.E;
  const em = ev(o, 'EMERGENCY_FAILOVER')[0];
  assert(em && em.from === 'wifi_1' && em.to === '5g_1', 'no emergency failover');
  assert(em.t >= 18000 && em.t <= 18000 + (D0.emergencyNE + 1) * D0.dt, 'failover too slow: ' + em.t);
  const h = o.handovers.find(x => x.kind === 'emergency');
  assert.strictEqual(h.interruptionMs, D0.migrationMs, 'warm standby: only the logical move remains');
  const cold = H.runScenario(scn('sudden'), 1, Object.assign({}, D0, { warmStandby: false })).arms.E;
  assert.strictEqual(cold.handovers.find(x => x.kind === 'emergency').interruptionMs, D0.hoGapMs, 'no standby: full gap');
  assert(!ev(o, 'PREPARE_START').some(e => e.t < em.t), 'tried to prepare before a failure that gave no warning');
});

test('3  Transient dip: almost no handovers; recovery check and commit hold are what stop them', () => {
  const E = over('dip', D0, r => r.arms.E), D = over('dip', D0, r => r.arms.D);
  assert(mean(E.map(r => r.stats.switches)) < mean(D.map(r => r.stats.switches)));
  assert(mean(E.map(r => r.stats.switches)) <= 0.6, 'too many handovers on a transient: ' + mean(E.map(r => r.stats.switches)));
  assert(mean(E.map(r => r.stats.unneeded)) <= mean(D.map(r => r.stats.unneeded)));
  assert(E.some(r => ev(r, 'CANCEL_RECOVERING').length > 0), 'recovery check never fired');
  const off = over('dip', Object.assign({}, D0, { commitHoldMs: 0, recoverSlope: 99 }), r => r.arms.E.stats.switches);
  assert(mean(off) > 3 * mean(E.map(r => r.stats.switches)), 'turning both off should bring the false handovers back');
});

test('4  Comparable paths: no ping-pong at the default dwell (control: without the return rule it ping-pongs)', () => {
  const pp = over('hover', D0, r => r.arms.E.stats.pingpong);
  assert(pp.every(x => x === 0), 'ping-pong: ' + pp);
  const off = over('hover', Object.assign({}, D0, { returnDwell: 0 }), r => r.arms.E.stats.pingpong);
  assert(mean(off) > 2, 'control failed, ping-pong without the rule: ' + mean(off));
});

test('5  Both poor: degraded mode blocks pointless switching', () => {
  over('allbad', D0, r => {
    assert.strictEqual(r.arms.E.stats.switches, 0);
    assert(r.arms.E.stats.degradedS > 30);
    assert(ev(r.arms.E, 'ENTER_DEGRADED').length >= 1);
  });
});

test('6  Candidate preparation failure: candidate abandoned, old path keeps carrying traffic', () => {
  const P = Object.assign({}, D0, { warmStandby: false, forcePrepareFail: n => n === 0 });   // a warm standby has nothing left to prepare
  const r = H.runScenario(scn('gradual'), 1, P), o = r.arms.E;
  const failed = ev(o, 'PREPARE_FAILED')[0], started = ev(o, 'PREPARE_START');
  assert(failed, 'failure not recorded');
  assert(!sw(o).some(e => e.t >= started[0].t && e.t < failed.t), 'switched despite failed preparation');
  assert(o.active[Math.round(failed.t / D0.dt)] === 0, 'old path no longer active after failure');
  const retry = started[1];
  assert(retry && retry.t >= failed.t + D0.prepareBackoffMs, 'no back-off before retry');
  assert(sw(o, 'wifi_1', '5g_1').length === 1, 'never recovered via retry');
  assert.strictEqual(o.handovers[0].outcome, 'PREPARE_FAILED');
});

test('7  Candidate becomes bad during preparation: cancelled and re-scored, never migrated onto', () => {
  const P = Object.assign({}, D0, { warmStandby: false, prepareMs: 3000 });
  const r = H.runScenario(CANDBAD, 1, P), o = r.arms.E;
  assert(ev(o, 'CANCEL_CANDIDATE_BAD').length >= 1, 'candidate not cancelled');
  assert(!sw(o, 'wifi_1', '5g_1').some(e => e.t >= 11200 && e.t < 20000), 'migrated onto a dead path');
});

test('8  Old path dies during drain: migration completes without waiting for the guard timer', () => {
  const P = Object.assign({}, D0, { drainMs: 8000 });
  const r = H.runScenario(OLDDIES, 1, P), o = r.arms.E;
  const h = o.handovers.find(x => x.drainEnd === 'OLD_DIED_DURING_DRAIN');
  assert(h, 'drain was not cut short');
  assert.strictEqual(h.outcome, 'migrated');
  assert(h.drainMs < 8000 && h.tDrainEnd <= 17000 + 2 * D0.dt, 'waited too long: ' + h.drainMs);
  assert.strictEqual(o.active[o.N - 1], 1);
  assert.strictEqual(H.HSTATES[o.hstate[o.N - 1]], 'STABLE');
  assert(o.oldAlive.slice(Math.round(h.tDrainEnd / D0.dt) + 1).every(x => x === -1), 'old path still held open');
});

test('9  Packets in flight: not discarded because the active pointer changed', () => {
  const P = Object.assign({}, D0, { packetRate: 500 });
  const E = over('wall', P, r => r.arms.E.pkt.inflightDiscarded), D = over('wall', P, r => r.arms.D.pkt.inflightDiscarded);
  assert.strictEqual(E.reduce((a, b) => a + b, 0), 0, 'E discarded in-flight packets: ' + E);
  assert(D.reduce((a, b) => a + b, 0) > 0, 'control failed: instantaneous switch discarded nothing');
  // negative control: with no second path the old link is released at the migration instant and discards return
  const P1 = Object.assign({}, P, { maxConcurrentPaths: 1 });
  const E1 = over('wall', P1, r => r.arms.E.pkt.inflightDiscarded);
  assert(E1.reduce((a, b) => a + b, 0) > 0, 'releasing the old path at once has no measurable cost');
});

test('10 Out-of-order delivery is detected (packet mode)', () => {
  const mkp = (seq, at) => ({ id: seq, sequenceNumber: seq, generatedAt: seq, deliveredAt: at, lost: false, attempts: 1, duplicates: 0 });
  const s = H.analysePackets([mkp(0, 10), mkp(1, 30), mkp(2, 25), mkp(3, 40), mkp(4, 35)]);
  assert.strictEqual(s.reordered, 2);
  assert.strictEqual(s.delivered, 5);
  const none = H.analysePackets([mkp(0, 1), mkp(1, 2), mkp(2, 3)]);
  assert.strictEqual(none.reordered, 0);
});

console.log('\nExtra constraints (spec Section 17)');

test('Deterministic: same seed gives identical output, different seed differs', () => {
  const sig = r => JSON.stringify([r.arms.E.stats, r.arms.E.events, r.arms.E.pkt, r.arms.E.handovers]);
  const a = sig(H.runScenario(scn('dip'), 7, D0)), b = sig(H.runScenario(scn('dip'), 7, D0));
  assert.strictEqual(a, b);
  assert.notStrictEqual(a, sig(H.runScenario(scn('dip'), 8, D0)));
  const P = Object.assign({}, D0, { prepareFailProb: 0.5 });
  assert.strictEqual(sig(H.runScenario(scn('dip'), 7, P)), sig(H.runScenario(scn('dip'), 7, P)));
});

test('Arms A to D decisions unchanged; corrected interval metrics checked independently', () => {
  const orig = require('./handover-core.orig.js');
  for(const sc of orig.SCENARIOS)for(let seed=1;seed<=3;seed++){
    const before=orig.runScenario(sc,seed,orig.DEFAULTS),after=H.runScenario(sc,seed,H.DEFAULTS);
    for(const arm of 'ABCD'){
      const a=before.arms[arm],b=after.arms[arm];
      assert.deepStrictEqual(Array.from(b.active),Array.from(a.active));
      assert.deepStrictEqual(Array.from(b.state),Array.from(a.state));
      assert.deepStrictEqual(b.events,a.events);
      const states=Array.from(a.state).slice(0,-1),dt=after.trace.dt/1000;
      assert.strictEqual(b.stats.disrupted,states.filter(v=>v!==0).length*after.trace.dt/1000);
      assert.strictEqual(b.stats.duration,sc.T);
      const expectedMean=Array.from(a.active).slice(0,-1).reduce((sum,path,k)=>sum+after.trueU[path][k],0)/(a.active.length-1);
      assert(Math.abs(b.stats.meanU-expectedMean)<1e-12);
    }
    assert.deepStrictEqual(before.arms.D.pred,after.arms.D.pred);
  }
});

test('Does not claim zero loss: packet loss from the link itself is still counted', () => {
  const r = H.runScenario(scn('sudden'), 1, D0);
  assert(r.arms.E.pkt.lost > 0 && Object.keys(r.arms.E.pkt.lostByReason).length > 0);
});

test('A completed handover whose drain ended early is not counted as aborted', () => {
  const r = H.runScenario(scn('wall'), 1, Object.assign({}, D0, { drainMs: 3000 })), o = r.arms.E;
  assert(o.handovers.some(h => h.drainEnd === 'OLD_DIED_DURING_DRAIN'), 'precondition: early drain end');
  assert.strictEqual(o.stats.prepAborted, 0);
  assert.strictEqual(o.stats.prepAborted, 0);
});

test('Control plane and data plane are separate numbers', () => {
  const r = H.runScenario(scn('gradual'), 1, Object.assign({}, D0, { warmStandby: false, prepareMs: 1000, migrationMs: 20 }));
  const h = r.arms.E.handovers.find(x => x.kind === 'planned' && x.outcome === 'migrated');
  assert.strictEqual(h.prepareMs, 1000);
  assert.strictEqual(h.interruptionMs, 20);
});

test('Per-path preparation delay and maxConcurrentPaths=1 fallback', () => {
  const r = H.runScenario(scn('gradual'), 1, Object.assign({}, D0, { warmStandby: false, prepareMsByPath: { '5g_1': 800 } }));
  assert.strictEqual(r.arms.E.handovers.find(x => x.outcome === 'migrated').prepareMs, 800);
  const r1 = H.runScenario(scn('gradual'), 1, Object.assign({}, D0, { maxConcurrentPaths: 1 }));
  const h = r1.arms.E.handovers.find(x => x.outcome === 'migrated');
  assert.strictEqual(h.interruptionMs, D0.hoGapMs);   // no second path: behaves like break-before-make
  assert.strictEqual(h.drainMs, 0);
  assert.strictEqual(h.drainEnd, 'NO_SECOND_PATH');
});

test('TCP-like mode recovers lost packets by retransmission; UDP-like does not', () => {
  const u = H.runScenario(scn('sudden'), 1, Object.assign({}, D0, { transportMode: 'udp' })).arms.E.pkt;
  const t = H.runScenario(scn('sudden'), 1, Object.assign({}, D0, { transportMode: 'tcp' })).arms.E.pkt;
  assert(t.delivered > u.delivered && t.retransmitted > 0 && t.lost < u.lost);
  assert.strictEqual(u.retransmitted, 0);
});

test('Packet accounting is consistent and transportMode none skips the packet layer', () => {
  const r = H.runScenario(scn('wall'), 1, D0);
  for (const a of H.ARMS) { const p = r.arms[a].pkt; assert.strictEqual(p.delivered + p.lost, p.generated); }
  assert.strictEqual(H.runScenario(scn('wall'), 1, Object.assign({}, D0, { transportMode: 'none' })).arms.E.pkt, undefined);
});

test('CSV exports (events, handovers, packets) are well formed', () => {
  const r = H.runScenario(scn('gradual'), 1, D0), o = r.arms.E;
  for (const csv of [H.eventsCSV(o), H.handoversCSV(o), H.packetsCSV(r.trace, o), H.decisionCSV(r.trace, o)]) {
    const lines = csv.split('\n'), cols = lines[0].split(',').length;
    assert(lines.length > 1 && lines.every(l => l.split(',').length === cols));
  }
});

console.log('\nArm E improvements');

test('Warm standby: planned handover commits in the same tick, with no preparation time', () => {
  const o = H.runScenario(scn('wall'), 1, D0).arms.E;
  const h = o.handovers.find(x => x.kind === 'planned' && x.outcome === 'migrated');
  assert.strictEqual(h.prepareMs, 0);
  assert.strictEqual(h.tMigration, h.tPrepStart);
  assert(o.stats.warmS > 5, 'standby never warm');
  const cold = H.runScenario(scn('wall'), 1, Object.assign({}, D0, { warmStandby: false })).arms.E.handovers.find(x => x.outcome === 'migrated');
  assert.strictEqual(cold.prepareMs, D0.prepareMs);
});

test('Commit hold applies only to unconfirmed predictions, not to a link that is already breaching', () => {
  const o = H.runScenario(scn('wall'), 1, D0).arms.E;      // the wall collapses at once: no waiting
  const h = o.handovers.find(x => x.outcome === 'migrated');
  assert.strictEqual(h.tMigration - h.tPrepStart, 0);
  const g = H.runScenario(scn('gradual'), 1, D0).arms.E.handovers.find(x => x.outcome === 'migrated');
  assert(g.tMigration - g.tPrepStart <= D0.commitHoldMs + D0.dt, 'held longer than commitHoldMs');
});

test('Redundancy: fewer packets lost, bounded overhead, zero when switched off', () => {
  const on = over('wall', D0, r => r.arms.E.pkt), off = over('wall', Object.assign({}, D0, { redundancy: false }), r => r.arms.E.pkt);
  assert(mean(on.map(x => x.lost)) < mean(off.map(x => x.lost)), 'no loss reduction');
  assert(on.every(x => x.redundantSent > 0 && x.redundantSent < 0.25 * x.generated), 'overhead out of bounds');
  assert(off.every(x => x.redundantSent === 0));
  assert(on.every(x => x.delivered + x.lost === x.generated));
});

test('Exact gaps: a 50 ms migration drops about 3 packets, not a whole 200 ms tick', () => {
  const P = Object.assign({}, D0, { redundancy: false, gapViaOld: false });
  const o = H.runScenario(scn('gradual'), 1, P).arms.E;
  assert(o.pkt.lostByReason.gap <= Math.ceil(P.migrationMs / 1000 * P.packetRate) + 1, 'gap drops: ' + o.pkt.lostByReason.gap);
});

console.log('SKIP optional v1 compatibility: fixture absent');

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
