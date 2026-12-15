// Reads the phone's mobile signal strength (RSRP) from Android's "dumpsys telephony.registry",
// over the USB cable using ADB. Nothing needs installing on the phone; USB debugging must be on.
'use strict';

const INVALID = 2147483647;   // Android's value for "no reading"
const OPERATORS = { '424-02': 'e&', '424-03': 'du' };

function valid(v) { return Number.isFinite(v) && v !== INVALID && v < 0 && v > -160; }

// Returns one entry per SIM: { sim, dbm, type, operator, hasData }.
function parseRegistry(text) {
  const sims = [];
  let parts = text.split(/Phone Id=/).slice(1);
  const labelled = parts.length > 0;
  // Without "Phone Id" headings (filtered output), each mSignalStrength starts a new SIM.
  if (!labelled) parts = text.split(/(?=mSignalStrength=)/).filter(p => /^mSignalStrength=/.test(p));
  parts.forEach((block, i) => {
    const sim = labelled ? parseInt(block, 10) : i;
    const m = block.match(/mSignalStrength=.*/);
    if (!m) return;
    const line = m[0];
    const lte = line.match(/mLte=CellSignalStrengthLte:[^,]*?\brsrp=(-?\d+)/);
    const nr = line.match(/ssRsrp\s*=\s*(-?\d+)/);
    const nrDbm = nr ? +nr[1] : NaN, lteDbm = lte ? +lte[1] : NaN;
    const primaryNr = /primary=CellSignalStrengthNr/.test(line);
    let dbm = null, type = null;
    if (valid(nrDbm) && (primaryNr || !valid(lteDbm))) { dbm = nrDbm; type = 'nr'; }
    else if (valid(lteDbm)) { dbm = lteDbm; type = 'lte'; }
    const reg = block.match(/mRegistered=YES[\s\S]*?mMcc=(\d+)\s+mMnc=(\d+)/);
    const operator = reg ? (OPERATORS[reg[1] + '-' + reg[2]] || reg[1] + '-' + reg[2]) : '';
    sims.push({ sim, dbm, type, operator, hasData: /mDataConnectionState=2\b/.test(block) });
  });
  return sims;
}

// Which SIM to use: the one asked for, otherwise the one with an active data connection.
function chooseSim(sims, wanted) {
  if (wanted != null) return sims.find(s => s.sim === wanted) || null;
  const active = sims.filter(s => s.hasData && s.dbm != null);
  return active.length === 1 ? active[0] : null;
}

module.exports = { parseRegistry, chooseSim };
