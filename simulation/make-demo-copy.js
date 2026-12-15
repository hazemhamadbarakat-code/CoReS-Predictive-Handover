/* make-demo-copy.js: writes a copy of CoReS_Handover_Lab.html with different default check intervals, for screenshots.
   Usage: node make-demo-copy.js <evaluation folder> <out folder> [--slow-poll-ms 200] [--cores-poll-ms 2000]
   --slow-poll-ms N   MADM SAW (B) and RSSI (A) check every N ms (only the default value changes; no logic is touched)
   --cores-poll-ms N  CoReS (E) and control D also check every N ms (applies the in-memory patches from rebase-2s.js)
   The approved demo file itself is never modified. */
'use strict';
const fs = require('fs'), path = require('path');
const [evalDir, outDir] = process.argv.slice(2, 4).map(p => path.resolve(p));
const opt = (n) => { const i = process.argv.indexOf(n); return i > 0 ? Number(process.argv[i + 1]) : null; };
const slow = opt('--slow-poll-ms'), cores = opt('--cores-poll-ms');
let html = fs.readFileSync(path.join(evalDir, 'CoReS_Handover_Lab.html'), 'utf8').replace(/\r\n/g, '\n');
const anchor = '    slowPollMs: 2000,   // polling interval of arms A and B\n';
if (html.split(anchor).length !== 2) throw new Error('DEFAULTS anchor not unique');
let repl = anchor;
if (slow) repl = repl.replace('slowPollMs: 2000,', 'slowPollMs: ' + slow + ',');
if (cores) {
  html = require(path.join(evalDir, 'rebase-2s.js')).patchSource(html);
  repl += '    coresPollMs: ' + cores + ',  // demo copy: arms D and E check every ' + cores + ' ms\n';
}
html = html.replace(anchor, repl);
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'CoReS_Handover_Lab.html'), html);
console.log('wrote', path.join(outDir, 'CoReS_Handover_Lab.html'), '(A/B every ' + (slow || 2000) + ' ms, CoReS every ' + (cores || 200) + ' ms)');
