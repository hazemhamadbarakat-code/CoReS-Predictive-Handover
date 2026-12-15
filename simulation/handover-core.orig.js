/* Handover core: scoring, prediction, switching rules and the four test arms.
   Implements Task 1 (baseline) and Task 2 (predictive layer) of the CoReS project.
   Pure functions, no DOM. Runs in a browser or in Node. */
(function (root) {
  'use strict';

  // ---------- Parameters (Task 2, Section 7) ----------
  const DEFAULTS = {
    dt: 200,            // sampling interval of the fast arms (ms)
    W: 2.0,             // sliding window (s)
    tau: 3.0,           // prediction horizon (s)
    delta: 0.10,        // hysteresis margin
    K: 3,               // consecutive confirmations
    dwell: 5.0,         // min time between switches (s), arm D
    Umin: 0.35,         // minimum usable score
    Ucrit: 0.45,        // baseline critical trigger (arms B, C)
    exitMargin: 0.05,   // extra margin to leave degraded mode
    slopeMin: -0.02,    // candidate trend floor (score per second)
    emergencyN: 3,      // consecutive total-loss samples before emergency failover
    lossTotal: 95,      // loss % treated as total loss
    hoGapMs: 300,       // stream gap paid by every handover
    rssiThr: -75,       // Gen-1 RSSI trigger (dBm)
    slowPollMs: 2000,   // polling interval of arms A and B
    baseDwell: 0,       // dwell for baseline arms B, C (s); Task 1 baseline has none
    flagThr: 0.5,       // p_fail at or above this counts as a failure warning
    truthMode: 'down',  // prediction scoring: 'down' = link_up only, 'impaired' = also video call thresholds
    pingWindowS: 10,    // a switch back within this time is a ping-pong
    unneededWindowS: 5  // a switch is unneeded if the old link stayed healthy this long
  };

  const WEIGHTS = { R: 0.15, B: 0.20, L: 0.30, P: 0.25, J: 0.10 };

  // Section 2.2 normalisation bounds
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  function normalise(s) {
    return {
      R: clamp((s.rssi + 85) / 40, 0, 1),   // -85 -> 0, -45 -> 1
      B: clamp(s.bw / 25, 0, 1),            // 0 -> 0, 25 Mbps -> 1
      L: clamp(s.rtt / 200, 0, 1),          // cost: 0 ms -> 0, 200 ms -> 1
      P: clamp(s.loss / 5, 0, 1),           // cost: 0 % -> 0, 5 % -> 1
      J: clamp(s.jit / 50, 0, 1)            // cost: 0 ms -> 0, 50 ms -> 1
    };
  }
  // Section 2.1 corrected utility, range 0..1
  function utility(s) {
    const n = normalise(s), w = WEIGHTS;
    return w.R * n.R + w.B * n.B + w.L * (1 - n.L) + w.P * (1 - n.P) + w.J * (1 - n.J);
  }

  // ---------- Prediction (Section 4) ----------
  function lsSlope(ts, xs) {
    const n = xs.length;
    if (n < 3) return 0;                     // cold start: no history yet
    let mt = 0, mx = 0;
    for (let i = 0; i < n; i++) { mt += ts[i]; mx += xs[i]; }
    mt /= n; mx /= n;
    let num = 0, den = 0;
    for (let i = 0; i < n; i++) { num += (ts[i] - mt) * (xs[i] - mx); den += (ts[i] - mt) * (ts[i] - mt); }
    return den > 1e-12 ? num / den : 0;
  }

  // Critical thresholds from the Task 1 video call profile. dir = +1 means failing when it rises.
  const THETA = {
    rtt: { th: 150, dir: +1 },
    jit: { th: 30, dir: +1 },
    loss: { th: 2, dir: +1 },
    rssi: { th: -80, dir: -1 }
  };

  // Time to failure: minimum time-to-threshold over all metrics.
  // A metric already past its threshold counts as failed now, unless it is recovering
  // fast enough to come back inside the threshold within tau.
  function timeToFail(cur, slopes, tau) {
    let ttf = Infinity, which = null;
    for (const m in THETA) {
      const { th, dir } = THETA[m];
      const remain = (th - cur[m]) * dir;      // > 0: distance still to go
      const toward = slopes[m] * dir;          // > 0: moving toward failure
      let ttt = Infinity;
      if (remain <= 0) {
        if (toward < 0 && (-remain) / (-toward) < tau) ttt = Infinity;   // recovering
        else ttt = 0;
      } else if (toward > 1e-9) {
        ttt = remain / toward;
      }
      if (ttt < ttf) { ttf = ttt; which = m; }
    }
    return { ttf, which };
  }

  // ---------- Scenarios (synthetic link profiles) ----------
  // Each model returns, per path, a stress value s (0 = excellent, 1 = unusable) and a forced-down flag.
  const sig = x => 1 / (1 + Math.exp(-x));
  const bump = (t, t0, rise, hold, fall) => {
    if (t < t0 || t > t0 + rise + hold + fall) return 0;
    if (t < t0 + rise) return (t - t0) / rise;
    if (t < t0 + rise + hold) return 1;
    return 1 - (t - t0 - rise - hold) / fall;
  };
  const TWO_PI = Math.PI * 2;

  const SCENARIOS = [
    {
      id: 'wall', name: 'Walk through exterior wall', T: 40,
      desc: 'Task 1 test scenario. The user leaves the building at about 15 s. Wi-Fi collapses over roughly 2.5 s while 5G improves outdoors.',
      model: t => [
        { s: 0.12 + 0.04 * Math.min(t, 13) / 13 + 1.19 * sig((t - 15) / 0.55), down: false },
        { s: 0.30 - 0.18 * sig((t - 15) / 2.5), down: false }
      ]
    },
    {
      id: 'gradual', name: 'Gradual walk away', T: 60,
      desc: 'Wi-Fi fades steadily as the user walks down a long corridor. The easy case for trend prediction.',
      model: t => [
        { s: 0.12 + 0.95 * clamp((t - 6) / 44, 0, 1), down: false },
        { s: 0.35 + 0.04 * Math.sin(t / 5), down: false }
      ]
    },
    {
      id: 'sudden', name: 'Sudden failure', T: 45,
      desc: 'The access point drops dead at 18 s with no warning and returns at 32 s. Prediction cannot help here; emergency failover must.',
      model: t => [
        { s: 0.12, down: t >= 18 && t < 32 },
        { s: 0.28, down: false }
      ]
    },
    {
      id: 'dip', name: 'Transient dip (false alarm test)', T: 40,
      desc: 'Wi-Fi dips twice and recovers without failing. Any switch the predictive system makes here is a false positive.',
      model: t => [
        { s: 0.15 + 0.43 * bump(t, 15, 0.8, 0.4, 0.8) + 0.35 * bump(t, 30, 0.7, 0.2, 0.7), down: false },
        { s: 0.30, down: false }
      ]
    },
    {
      id: 'allbad', name: 'Both networks poor', T: 60,
      desc: 'Basement lift lobby. Both links hover near unusable and swap places. Tests degraded mode against needless switching.',
      model: t => [
        { s: 0.86 + 0.08 * Math.sin(TWO_PI * t / 16) + 0.03 * Math.sin(TWO_PI * t / 5.3), down: false },
        { s: 0.84 + 0.08 * Math.sin(TWO_PI * t / 16 + 2.5) + 0.03 * Math.sin(TWO_PI * t / 4.1), down: false }
      ]
    },
    {
      id: 'hover', name: 'Standing at the coverage edge', T: 60,
      desc: 'The user lingers where Wi-Fi and 5G are comparable and both wobble. Classic ping-pong territory for Gen-1.',
      model: t => [
        { s: 0.55 + 0.22 * Math.sin(TWO_PI * t / 9), down: false },
        { s: 0.50 + 0.22 * Math.sin(TWO_PI * t / 9 + 2.2), down: false }
      ]
    }
  ];

  const TECH = [
    { id: 'wifi_1', label: 'Wi-Fi 6', lat0: 12, jit0: 3, loss0: 0.1, bw0: 120, rssiOff: 0 },
    { id: '5g_1', label: '5G Sub-6', lat0: 28, jit0: 6, loss0: 0.3, bw0: 90, rssiOff: -6 }
  ];

  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function gauss(r) {
    let u = 0, v = 0;
    while (u === 0) u = r();
    while (v === 0) v = r();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(TWO_PI * v);
  }
  const r2 = x => Math.round(x * 100) / 100;

  function generateTrace(scn, seed, dt) {
    const rng = mulberry32((seed * 7919 + scn.id.length * 131 + scn.T) >>> 0);
    const N = Math.floor(scn.T * 1000 / dt) + 1;
    const phi = Math.exp(-dt / 1000), innov = 0.02 * Math.sqrt(1 - phi * phi);
    const ar = TECH.map(() => 0);
    const samples = [];
    for (let k = 0; k < N; k++) {
      const t = k * dt, model = scn.model(t / 1000), row = [];
      for (let p = 0; p < TECH.length; p++) {
        const tech = TECH[p];
        ar[p] = phi * ar[p] + innov * gauss(rng);
        const s = model[p].s + ar[p];
        const sc = clamp(s, 0, 1.2);
        const down = model[p].down || s > 1.05;
        if (down) {
          row.push({ t, rssi: -100, rtt: 999, loss: 100, jit: 100, bw: 0, up: false });
          continue;
        }
        let loss = tech.loss0 + 6 * Math.pow(sc, 2.5) + Math.abs(gauss(rng)) * 0.08;
        if (rng() < (p === 1 ? 0.012 : 0.006)) loss += 2.5 + rng() * 2;   // one-sample burst
        row.push({
          t,
          rssi: r2(-45 - 40 * s + tech.rssiOff + gauss(rng) * 0.8),
          rtt: r2(Math.max(1, (tech.lat0 + 220 * sc * sc) * (1 + gauss(rng) * 0.05))),
          loss: r2(Math.max(0, loss)),
          jit: r2(Math.max(0.2, (tech.jit0 + 55 * sc * sc) * (1 + gauss(rng) * 0.12))),
          bw: r2(Math.max(0, tech.bw0 * Math.pow(Math.max(0, 1 - sc), 1.3) * (1 + gauss(rng) * 0.04))),
          up: true
        });
      }
      samples.push(row);
    }
    return {
      dt, name: scn.name, T: scn.T, scenarioId: scn.id,
      paths: TECH.map(x => ({ id: x.id, label: x.label })), samples, startPath: 0
    };
  }

  // ---------- CSV in and out (Task 2, Section 8) ----------
  function traceToCSV(trace) {
    const lines = ['t_ms,path_id,rssi_dbm,rtt_ms,loss_pct,jitter_ms,bw_mbps,link_up'];
    for (const row of trace.samples) {
      row.forEach((s, p) => lines.push([s.t, trace.paths[p].id, s.rssi, s.rtt, s.loss, s.jit, s.bw, s.up].join(',')));
    }
    return lines.join('\n');
  }
  function parseTraceCSV(text) {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 3) throw new Error('The file needs a header row and at least two samples.');
    const head = lines[0].split(',').map(h => h.trim().toLowerCase());
    const need = ['t_ms', 'path_id', 'rssi_dbm', 'rtt_ms', 'loss_pct', 'jitter_ms', 'bw_mbps', 'link_up'];
    const idx = {};
    for (const n of need) {
      idx[n] = head.indexOf(n);
      if (idx[n] < 0) throw new Error('Missing column: ' + n);
    }
    const pathIds = [], byT = new Map();
    for (let i = 1; i < lines.length; i++) {
      const c = lines[i].split(',');
      const id = c[idx.path_id].trim();
      if (!pathIds.includes(id)) pathIds.push(id);
      const t = +c[idx.t_ms];
      if (!byT.has(t)) byT.set(t, {});
      byT.get(t)[id] = {
        t, rssi: +c[idx.rssi_dbm], rtt: +c[idx.rtt_ms], loss: +c[idx.loss_pct],
        jit: +c[idx.jitter_ms], bw: +c[idx.bw_mbps], up: /^(true|1|yes)$/i.test(c[idx.link_up].trim())
      };
    }
    if (pathIds.length < 2) throw new Error('Need at least two networks (path_id values).');
    const times = [...byT.keys()].sort((a, b) => a - b);
    const samples = [];
    let prev = null;
    for (const t of times) {
      const rec = byT.get(t), row = [];
      pathIds.forEach((id, p) => {
        const s = rec[id] || (prev ? Object.assign({}, prev[p], { t }) : null);
        if (!s) throw new Error('Network ' + id + ' has no sample at t=' + t);
        row.push(s);
      });
      samples.push(row); prev = row;
    }
    const dt = times.length > 1 ? times[1] - times[0] : 200;
    return {
      dt, name: 'Imported trace', T: (times[times.length - 1] - times[0]) / 1000, scenarioId: 'import',
      paths: pathIds.map(id => ({ id, label: id })), samples, startPath: 0
    };
  }

  // ---------- Test arms ----------
  const isImpaired = s => !s.up || s.rtt > 150 || s.jit > 30 || s.loss > 2;

  function simulate(trace, arm, P) {
    const dt = trace.dt, N = trace.samples.length, np = trace.paths.length;
    const samples = trace.samples;
    const stride = (arm === 'A' || arm === 'B') ? Math.max(1, Math.round(P.slowPollMs / dt)) : 1;
    const predictive = arm === 'D';
    const mk = () => trace.paths.map(() => new Float32Array(N));
    const out = {
      arm, stride, N, dt, active: new Int8Array(N), state: new Uint8Array(N), degraded: new Uint8Array(N),
      U: mk(), Ueff: mk(), pfail: mk(), ttf: mk(), slopeU: mk(), events: [], rows: []
    };
    const Wn = Math.max(3, Math.round(P.W * 1000 / dt));
    const buf = trace.paths.map(() => ({ t: [], rssi: [], rtt: [], loss: [], jit: [], U: [] }));
    const cur = {
      U: new Array(np).fill(0), Ueff: new Array(np).fill(0), pfail: new Array(np).fill(0),
      ttf: new Array(np).fill(Infinity), slopeU: new Array(np).fill(0)
    };
    let active = trace.startPath || 0;
    let lastSwitchT = -1e12, gapUntil = -1;
    let candId = -1, candCnt = 0, emerg = 0, allBadCnt = 0, exitCnt = 0, degraded = false, lastBlock = '';
    const pid = p => trace.paths[p].id;

    for (let k = 0; k < N; k++) {
      const t = samples[k][0].t;
      let switched = false;
      const doSwitch = (to, reason) => {
        out.events.push({ k, t, kind: 'switch', from: pid(active), to: pid(to), reason });
        active = to; lastSwitchT = t; gapUntil = t + P.hoGapMs; switched = true;
        candCnt = 0; candId = -1; emerg = 0;
      };
      const info = reason => out.events.push({ k, t, kind: 'info', from: pid(active), to: '', reason });

      if (k % stride === 0) {
        const obs = samples[k];
        for (let p = 0; p < np; p++) {
          const s = obs[p];
          cur.U[p] = utility(s);
          if (predictive) {
            const b = buf[p];
            b.t.push(t / 1000); b.rssi.push(s.rssi); b.rtt.push(s.rtt); b.loss.push(s.loss); b.jit.push(s.jit); b.U.push(cur.U[p]);
            if (b.t.length > Wn) for (const key in b) b[key].shift();
            const slopes = {
              rssi: lsSlope(b.t, b.rssi), rtt: lsSlope(b.t, b.rtt),
              loss: lsSlope(b.t, b.loss), jit: lsSlope(b.t, b.jit)
            };
            cur.slopeU[p] = lsSlope(b.t, b.U);
            const r = timeToFail({ rssi: s.rssi, rtt: s.rtt, loss: s.loss, jit: s.jit }, slopes, P.tau);
            cur.ttf[p] = r.ttf;
            cur.pfail[p] = clamp(1 - r.ttf / P.tau, 0, 1);
            cur.Ueff[p] = cur.U[p] * (1 - cur.pfail[p]);
          } else {
            cur.Ueff[p] = cur.U[p]; cur.pfail[p] = 0; cur.ttf[p] = Infinity; cur.slopeU[p] = 0;
          }
          out.rows.push({ t, path: pid(p), U: cur.U[p], slopeU: cur.slopeU[p], ttf: cur.ttf[p], pfail: cur.pfail[p], ueff: cur.Ueff[p], k });
        }

        // ----- decisions -----
        if (arm === 'A') {
          const a = obs[active];
          if (a.rssi < P.rssiThr) {
            let best = -1;
            for (let p = 0; p < np; p++) if (p !== active && (best < 0 || obs[p].rssi > obs[best].rssi)) best = p;
            if (best >= 0 && obs[best].rssi > a.rssi) doSwitch(best, 'RSSI_THRESHOLD');
          }
        } else if (arm === 'B' || arm === 'C') {
          let best = -1;
          for (let p = 0; p < np; p++) if (p !== active && (best < 0 || cur.U[p] > cur.U[best])) best = p;
          const ua = cur.U[active];
          if (best >= 0 && ua < P.Ucrit && cur.U[best] > ua + P.delta) {
            if (best === candId) candCnt++; else { candId = best; candCnt = 1; }
          } else { candCnt = 0; candId = -1; }
          if (candCnt >= P.K && (t - lastSwitchT) >= P.baseDwell * 1000) doSwitch(best, 'BETTER_CANDIDATE');
        } else {
          // Arm D: emergency failover, degraded mode, then the four conditions
          const a = obs[active];
          emerg = a.loss >= P.lossTotal ? emerg + 1 : 0;
          if (emerg >= P.emergencyN) {
            let best = -1;
            for (let p = 0; p < np; p++) {
              if (p === active || obs[p].loss >= P.lossTotal) continue;
              if (best < 0 || cur.Ueff[p] > cur.Ueff[best]) best = p;
            }
            if (best >= 0) doSwitch(best, 'EMERGENCY_FAILOVER'); else emerg = 0;
          }
          if (!switched) {
            const allBadNow = cur.U.every(u => u < P.Umin);
            if (!degraded) {
              allBadCnt = allBadNow ? allBadCnt + 1 : 0;
              if (allBadCnt >= P.K) {
                degraded = true; exitCnt = 0; lastBlock = '';
                let best = 0;
                for (let p = 1; p < np; p++) if (cur.U[p] > cur.U[best]) best = p;
                if (best !== active && cur.U[best] >= cur.U[active] + P.delta) doSwitch(best, 'ENTER_DEGRADED');
                else info('ENTER_DEGRADED');
              }
            } else {
              const okNow = cur.U.some(u => u >= P.Umin + P.exitMargin);
              exitCnt = okNow ? exitCnt + 1 : 0;
              if (exitCnt >= P.K) { degraded = false; allBadCnt = 0; candCnt = 0; candId = -1; info('EXIT_DEGRADED'); }
            }
          }
          if (!switched) {
            if (degraded) {
              if (lastBlock !== 'BLOCKED_ALL_BAD') { info('BLOCKED_ALL_BAD'); lastBlock = 'BLOCKED_ALL_BAD'; }
            } else {
              let best = -1;
              for (let p = 0; p < np; p++) if (p !== active && (best < 0 || cur.Ueff[p] > cur.Ueff[best])) best = p;
              if (best >= 0) {
                const marginOK = cur.Ueff[best] >= cur.Ueff[active] + P.delta;
                if (marginOK) { if (best === candId) candCnt++; else { candId = best; candCnt = 1; } }
                else { candCnt = 0; candId = -1; }
                const trendOK = cur.slopeU[best] >= P.slopeMin;
                const floorOK = cur.U[best] >= P.Umin;
                const dwellOK = (t - lastSwitchT) >= P.dwell * 1000;
                const stressed = cur.Ueff[active] < P.Ucrit || cur.pfail[active] >= 0.25;
                if (marginOK && candCnt >= P.K && trendOK && floorOK && dwellOK) {
                  doSwitch(best, cur.pfail[active] >= 0.25 ? 'PREDICTED_FAIL' : 'BETTER_CANDIDATE');
                  lastBlock = '';
                } else if (stressed) {
                  let code = null;
                  if (!marginOK || !trendOK || !floorOK) code = 'BLOCKED_NO_IMPROVEMENT';
                  else if (!dwellOK) code = 'BLOCKED_DWELL';
                  if (code && code !== lastBlock) { info(code); lastBlock = code; }
                } else lastBlock = '';
              }
            }
          }
        }
      }

      for (let p = 0; p < np; p++) {
        out.U[p][k] = cur.U[p]; out.Ueff[p][k] = cur.Ueff[p]; out.pfail[p][k] = cur.pfail[p];
        out.ttf[p][k] = cur.ttf[p]; out.slopeU[p][k] = cur.slopeU[p];
      }
      out.active[k] = active;
      out.degraded[k] = degraded ? 1 : 0;
      const s = samples[k][active];
      out.state[k] = t < gapUntil ? 3 : !s.up ? 2 : isImpaired(s) ? 1 : 0;
    }
    return out;
  }

  function computeStats(trace, out, P, trueU) {
    const dt = trace.dt, N = out.N, ids = trace.paths.map(p => p.id);
    let hard = 0, imp = 0, sumU = 0, deg = 0;
    for (let k = 0; k < N; k++) {
      const st = out.state[k];
      if (st === 1) imp++; else if (st >= 2) hard++;
      sumU += trueU[out.active[k]][k];
      deg += out.degraded[k];
    }
    const sw = out.events.filter(e => e.kind === 'switch');
    let pingpong = 0, allBadSwitches = 0, unneeded = 0;
    const winSteps = Math.round(P.unneededWindowS * 1000 / dt);
    sw.forEach((e, i) => {
      if (i > 0 && sw[i - 1].from === e.to && (e.t - sw[i - 1].t) <= P.pingWindowS * 1000) pingpong++;
      if (trueU.every(u => u[e.k] < P.Umin)) allBadSwitches++;
      const fp = ids.indexOf(e.from);
      let needed = false;
      for (let k = e.k; k < Math.min(N, e.k + winSteps); k++) if (isImpaired(trace.samples[k][fp])) { needed = true; break; }
      if (!needed) unneeded++;
    });
    const sec = n => n * dt / 1000;
    return {
      disrupted: sec(hard + imp), hard: sec(hard), impaired: sec(imp), switches: sw.length,
      pingpong, allBadSwitches, unneeded, meanU: sumU / N, degradedS: sec(deg), duration: sec(N)
    };
  }

  // Section 8.3: detection rate, false positive rate, mean lead time, scored against link_up
  function predictionAccuracy(trace, outD, P) {
    const dt = trace.dt, N = outD.N, np = trace.paths.length;
    const tauSteps = Math.round(P.tau * 1000 / dt);
    const failures = [], episodes = [];
    const raised = trace.paths.map(() => new Uint8Array(N));
    for (let p = 0; p < np; p++) {
      let on = false;
      // Ground truth failure: the link is bad for K samples in a row, after at least 1 s of being fine.
      // truthMode 'down' uses link_up (Section 8.3); 'impaired' also counts the video call thresholds.
      const bad = s => (P.truthMode === 'impaired' ? isImpaired(s) : !s.up);
      let prevEnd = -1e9, runLen = 0, runStart = 0;
      for (let k = 0; k < N; k++) {
        if (bad(trace.samples[k][p])) {
          if (runLen === 0) runStart = k;
          runLen++;
          if (runLen === P.K && (runStart - prevEnd) * dt > 1000) failures.push({ p, k: runStart });
        } else if (runLen > 0) { prevEnd = k - 1; runLen = 0; }
      }
      // A warning is raised once p_fail has stayed at or above flagThr for K consecutive samples,
      // the same persistence rule the switching logic uses, so one-sample noise is not counted.
      let run = 0;
      for (let k = 0; k < N; k++) {
        run = outD.pfail[p][k] >= P.flagThr ? run + 1 : 0;
        raised[p][k] = run >= P.K ? 1 : 0;
        const f = raised[p][k] === 1;
        if (f && !on && !isImpaired(trace.samples[Math.max(0, k - P.K + 1)][p])) episodes.push({ p, k });
        on = f;
      }
    }
    let detected = 0; const leads = [];
    for (const f of failures) {
      let first = -1;
      for (let k = Math.max(0, f.k - tauSteps); k <= f.k; k++) if (raised[f.p][k]) { first = k; break; }
      if (first >= 0) { detected++; leads.push((f.k - first) * dt / 1000); }
    }
    let falsePos = 0;
    for (const ep of episodes) {
      const hit = failures.some(f => f.p === ep.p && f.k >= ep.k && f.k <= ep.k + tauSteps);
      if (!hit) falsePos++;
    }
    return {
      nFail: failures.length, detected, nFlags: episodes.length, falsePos,
      detRate: failures.length ? detected / failures.length : null,
      fpRate: episodes.length ? falsePos / episodes.length : null,
      meanLead: leads.length ? leads.reduce((a, b) => a + b, 0) / leads.length : null,
      failures, episodes
    };
  }

  function runTrace(trace, P) {
    const trueU = trace.paths.map((_, p) => Float32Array.from(trace.samples, row => utility(row[p])));
    const arms = {};
    for (const a of ['A', 'B', 'C', 'D']) {
      const out = simulate(trace, a, P);
      out.stats = computeStats(trace, out, P, trueU);
      arms[a] = out;
    }
    arms.D.pred = predictionAccuracy(trace, arms.D, P);
    return { trace, trueU, arms };
  }

  function runScenario(scn, seed, P) { return runTrace(generateTrace(scn, seed, P.dt), P); }

  // Mean of each statistic over several seeds
  function aggregate(scn, seeds, P) {
    const keys = ['disrupted', 'hard', 'impaired', 'switches', 'pingpong', 'allBadSwitches', 'unneeded', 'meanU'];
    const acc = {};
    for (const a of ['A', 'B', 'C', 'D']) { acc[a] = {}; keys.forEach(k => acc[a][k] = 0); }
    const pred = { nFail: 0, detected: 0, nFlags: 0, falsePos: 0, leadSum: 0, leadN: 0 };
    for (let i = 1; i <= seeds; i++) {
      const r = runScenario(scn, i, P);
      for (const a of ['A', 'B', 'C', 'D']) keys.forEach(k => acc[a][k] += r.arms[a].stats[k] / seeds);
      const pr = r.arms.D.pred;
      pred.nFail += pr.nFail; pred.detected += pr.detected; pred.nFlags += pr.nFlags; pred.falsePos += pr.falsePos;
      if (pr.meanLead != null) { pred.leadSum += pr.meanLead * pr.detected; pred.leadN += pr.detected; }
    }
    pred.detRate = pred.nFail ? pred.detected / pred.nFail : null;
    pred.fpRate = pred.nFlags ? pred.falsePos / pred.nFlags : null;
    pred.meanLead = pred.leadN ? pred.leadSum / pred.leadN : null;
    return { arms: acc, pred };
  }

  // ---------- Output formatting (Section 8.2) ----------
  const f3 = x => (x === Infinity ? 'inf' : (Math.round(x * 1000) / 1000).toString());
  function decisionCSV(trace, out) {
    const lines = ['t_ms,path_id,U,slope_U,ttf_s,p_fail,u_eff,is_active'];
    for (const r of out.rows) {
      const act = trace.paths[out.active[r.k]].id === r.path;
      lines.push([r.t, r.path, f3(r.U), f3(r.slopeU), f3(r.ttf), f3(r.pfail), f3(r.ueff), act ? 1 : 0].join(','));
    }
    return lines.join('\n');
  }
  function eventsCSV(out) {
    const lines = ['t_ms,from_path,to_path,reason_code'];
    for (const e of out.events) lines.push([e.t, e.from, e.to, e.reason].join(','));
    return lines.join('\n');
  }

  const api = {
    DEFAULTS, WEIGHTS, THETA, SCENARIOS, TECH, utility, normalise, lsSlope, timeToFail, generateTrace,
    simulate, computeStats, predictionAccuracy, runTrace, runScenario, aggregate,
    traceToCSV, parseTraceCSV, decisionCSV, eventsCSV, isImpaired
  };
  root.HandoverCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
