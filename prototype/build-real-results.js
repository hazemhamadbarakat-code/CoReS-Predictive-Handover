// Builds the valid real switching tests into CoReS_Handover_Lab_REAL_DATA.html, so the page can compare
// the simulation with what was actually measured. Run it again after adding or removing tests:
//   node build-real-results.js
//
// Only the runs listed in RUNS below are used, and only from competition-recordings\ (never from invalid\).
// Each run's measured path data (delay, loss, jitter, signal, up/down per 200 ms) goes in, so the page's simulator
// can replay it, together with what really happened to the call (from the .meta.json and .switches.csv files).
'use strict';
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'competition-recordings');
const HTML = path.join(__dirname, 'CoReS_Handover_Lab_REAL_DATA.html');
const START = '/*REAL_RUNS_START*/', END = '/*REAL_RUNS_END*/';

// group: walk = Wi-Fi fades while walking away, cut = sudden Wi-Fi loss (adapter switched off), planned = both links healthy
// version: which switcher build ran (see RESULTS.md)
const V1 = 'Switcher of 9 Nov (relay)';
const V2 = 'Switcher of 10 Nov night (relay + LINK_DOWN check)';
const V3 = 'Switcher of 10 Nov (fast failover + separate data-path thread)';
const RUNS = [
  { file: '2026-11-10_S5_baseline_walk-out_run2', group: 'walk', title: 'Walk-out, baseline', by: 'Windows + WireGuard', version: 'Baseline: no switcher',
    note: 'iPhone hotspot as Wi-Fi; the person walked to another floor. The call was dead from ~41 s; Windows declared the Wi-Fi lost at 61 s; WireGuard moved to mobile at ~70 s.' },
  { file: '2026-11-10_S6_cores_walk-out_run1', group: 'walk', title: 'Walk-out, CoReS', by: 'CoReS', version: V2,
    note: 'Same walk. At 18 s the Wi-Fi delay rose to ~123 ms with no loss yet; CoReS predicted the failure and moved the call to mobile. The Wi-Fi died ~16 s later.' },
  { file: '2026-11-10_S5_baseline_walk-out_run1', group: 'walk', title: 'Walk-out (too short), baseline', by: 'Windows + WireGuard', version: 'Baseline: no switcher',
    note: 'The person did not go far enough; the Wi-Fi never got worse. Kept for completeness, not a comparison run.' },
  ...[1, 2, 3, 4].flatMap(n => [
    { file: '2026-11-10_S7_baseline_wifi-cut_run' + n, group: 'cut', title: 'Sudden Wi-Fi cut, baseline (pair ' + n + ')', by: 'Windows + WireGuard', version: 'Baseline: no switcher',
      note: 'Wi-Fi adapter switched off at ~12 s, on again at ~30 s.' },
    { file: '2026-11-10_S7_cores_wifi-cut_fastfail_run' + n, group: 'cut', title: 'Sudden Wi-Fi cut, CoReS (pair ' + n + ')', by: 'CoReS + safety checks', version: V3,
      note: n === 1 ? 'Same cut (switch: 2 packets lost). When the Wi-Fi came back, the mobile link clogged for ~1.2 s (a traffic burst, not the switcher); the call then moved to the returning Wi-Fi 330 ms later than necessary (fixed after this run). That gives this run\'s longest outage.'
        : n === 3 ? 'Same cut. Also a 60 ms mobile blip 6 s after the cut.' : 'Same cut.' }
  ]),
  { file: '2026-11-09_S3_baseline_wifi-cut_run2', group: 'cut', title: 'Sudden Wi-Fi cut, baseline (9 Nov)', by: 'Windows + WireGuard', version: 'Baseline: no switcher',
    note: 'Earlier day, hotel Wi-Fi. Compare with the CoReS run of the same day.' },
  { file: '2026-11-09_S4_cores_wifi-cut_run4', group: 'cut', title: 'Sudden Wi-Fi cut, CoReS before the fixes (9 Nov)', by: 'CoReS + LINK_DOWN check', version: V1,
    note: 'Before the fast-failover fix: waited for Windows to report the Wi-Fi gone (~330 ms later than needed). Shown to document the improvement.' },
  { file: '2026-11-10_S8_manual_datapath_run1', group: 'planned', title: 'Planned switches (latest version)', by: 'Person (manual)', version: V3,
    note: '4 switches Wi-Fi ⇄ mobile while both links were healthy; every switch confirmed by the relay\'s byte counts.' },
  { file: '2026-11-09_S1_manual_relay_run2', group: 'planned', title: 'Planned switches, 300 ms overlap', by: 'Person (manual)', version: V1,
    note: '4 switches; the relay sent each packet on both links for 300 ms after a switch. The few call packets lost happened at 21 s on mobile, between switches.' },
  { file: '2026-11-09_S2_hardswitch_overlap0_run1', group: 'planned', title: 'Planned switches, no overlap', by: 'Person (manual)', version: V1,
    note: '4 switches with no duplicate sending: still 0 lost.' }
];

const KEEP = ['t_ms', 'path_id', 'rssi_dbm', 'rtt_ms', 'loss_pct', 'jitter_ms', 'bw_mbps', 'link_up', 'rssi_source', 'bw_source', 'network'];

function slimCSV(text) {
  const lines = text.trim().split(/\r?\n/);
  const head = lines[0].split(','), ix = KEEP.map(k => head.indexOf(k));
  if (ix.some(i => i < 0)) throw new Error('missing column');
  const lastNet = {};
  const out = [KEEP.join(',')];
  for (const l of lines.slice(1)) {
    const c = l.split(','), row = ix.map(i => c[i]);
    const id = row[1], net = row[10];
    row[10] = lastNet[id] === net ? '' : net;          // the page only needs the network name when it changes
    lastNet[id] = net;
    out.push(row.join(','));
  }
  return out.join('\n');
}

function readSwitches(file) {
  const p = path.join(DIR, file + '.switches.csv');
  if (!fs.existsSync(p)) return [];
  const lines = fs.readFileSync(p, 'utf8').trim().split(/\r?\n/);
  const h = lines[0].split(',');
  return lines.slice(1).map(l => {
    const c = l.split(','), g = k => c[h.indexOf(k)];
    return { n: +g('switch_no'), t: +g('t_ms') / 1000, from: g('from_path'), to: g('to_path'), reason: g('reason'), by: g('decided_by'),
      lost: +g('call_packets_lost'), sent: +g('call_packets_sent'), gapMs: +g('longest_gap_ms'), seen: (g('tunnel_seen_on') || '').split(' ')[0] };
  });
}

const runs = RUNS.map(r => {
  if (/invalid/.test(r.file)) throw new Error('invalid run listed: ' + r.file);
  const csvPath = path.join(DIR, r.file + '.csv'), metaPath = path.join(DIR, r.file + '.meta.json');
  if (!fs.existsSync(csvPath) || !fs.existsSync(metaPath)) throw new Error('missing files for ' + r.file);
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const cs = meta.callStream || {};
  return Object.assign({}, r, {
    id: r.file.replace(/^\d{4}-\d\d-\d\d_/, ''),
    date: r.file.slice(0, 10),
    measured: {
      mode: meta.mode, seconds: meta.seconds, wifiNetwork: meta.wifiNetwork, phone: meta.phoneOperator,
      sent: cs.sent, lost: meta.callPacketsLost != null ? meta.callPacketsLost : (cs.sent != null ? cs.sent - cs.answeredInTime : null),
      longestMs: meta.longestCallOutageMs != null ? meta.longestCallOutageMs : null,
      longestAtS: meta.longestCallOutageStartS != null ? meta.longestCallOutageStartS : null,
      switches: readSwitches(r.file)
    },
    csv: slimCSV(fs.readFileSync(csvPath, 'utf8'))
  });
});

let html = fs.readFileSync(HTML, 'utf8');
const a = html.indexOf(START), b = html.indexOf(END);
if (a < 0 || b < 0) throw new Error('markers ' + START + ' / ' + END + ' not found in the HTML');
const js = 'window.REAL_RUNS = ' + JSON.stringify(runs).replace(/<\//g, '<\\/') + ';';
html = html.slice(0, a + START.length) + '\n' + js + '\n' + html.slice(b);
fs.writeFileSync(HTML, html);
console.log('Built ' + runs.length + ' real runs into ' + path.basename(HTML) + ' (' + Math.round(js.length / 1024) + ' KB of data).');
