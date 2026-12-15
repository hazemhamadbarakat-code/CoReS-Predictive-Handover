# Experimental methodology

This document describes exactly how the CoReS results were produced, so that a reviewer can repeat them. All experiments are software simulations on synthetic traces. All commands below were executed during packaging (11 Oct 2026, Windows 11, Node.js v24.20.0) from `01_Source_Code/CoReS_Code`, and every result file they write was byte-identical to the team's stored result file.

## 1. What is compared

| Method | Role | Arm |
|---|---|---|
| RSSI threshold | existing mechanism (signal-based selection) | A |
| MADM SAW | existing mechanism (multi-attribute weighted score) | B |
| CoReS | proposed mechanism | E |
| MADM SAW at 200 ms | internal control (always 200 ms) | C |
| Trend warning + CoReS switch rules, plain 300 ms switch | internal control | D |

The rules of each arm are in `Algorithm_Explanation.md` §2 and §10. C and D are internal controls; they are not separate published mechanisms.

## 2. The three monitoring configurations

The decision rules never change between configurations; only how often each method measures and decides.

| Configuration | A and B check every | C, D, E check every | How it is produced | Used for |
|---|---|---|---|---|
| **Equal 200 ms** (main comparison) | 200 ms | 200 ms | `node reproduce-report.js all --slow-poll-ms 200` sets `slowPollMs` = 200 through the existing parameter; the core is loaded unchanged | Proposal Tables 4, 6, 7 (rows B, D, E), 8; Figures 3, 4, 6; executive summary |
| **Equal 2 s** (monitoring sensitivity) | 2,000 ms | D and E: 2,000 ms (C is not run) | `node rebase-2s.js . report-results/v2_all-2s --verify` (in-memory patch, see below) | Proposal Table 3 check-rate row, Table 7 last row, page 9 guideline, executive summary |
| **Default** | 2,000 ms | 200 ms | `node reproduce-report.js all`, `node run-sim.js`, and the approved browser demo | Not used by the V2 proposal. It is the basis of the approved browser demo's default view and of the demo video. |

The 2,000 ms default of the references is a configuration value (`slowPollMs`) from the team's Task 1 notes, not a requirement of MADM SAW or RSSI-threshold switching. Because the default configuration lets CoReS check ten times as often as the references, it does not isolate the effect of prediction; this is why the proposal's main comparison uses equal 200 ms checks.

### How the equal-2 s run works

`rebase-2s.js` reads the unmodified `handover-core 2.js`, changes three places in the source text **in memory only** (two lines replaced, one line inserted), and compiles the result (the file on disk is never written):

1. arms D and E use a check stride of `coresPollMs / dt` (2,000 / 200 = 10 ticks), like A and B;
2. the trend window is counted in checks, `max(3, round(W·1000 / (dt·stride)))` = 3 checks, which span 4 s at a 2 s rate (10 checks would span 18 s);
3. between two CoReS checks the last decision on protective copies and warm standby is kept (otherwise the core's per-tick arrays would reset to "no copy").

Every patch anchor must match exactly once, otherwise the script stops. With `coresPollMs` unset the patched core behaves like the original: the `--verify` block prints the default-configuration results (references 2 s; D and E 200 ms) for the six original scenarios, and during packaging all 24 scenario × arm means (B, A, D, E) were identical to `all_seeds1-20_slowPoll2000.json`. The block only prints; it does not compare by itself. Consequence: in the 2 s run the CoReS control loop, including the 600 ms commit hold, 400 ms preparation and 600 ms drain, can only act at its 2 s checks. The proposal's wording "a helper script sets CoReS's interval without changing the core logic" understates this: the decision rules and thresholds are unchanged, but the window length (in samples) and the between-check hold are adapted (see the Verification Report, consistency audit).

The measurement of quality-problem time is unchanged in every configuration: the state of the active path is sampled every 200 ms for every method.

## 3. Scenarios

Six original scenarios (`SCENARIOS` in `handover-core 2.js`) and two campus extensions (`demo-scenarios.js`). Each path's condition is a *stress* value s (0 = excellent, about 1.05 and above = link down) from which the measurements are derived.

| Scenario (id) | Duration | Wi-Fi stress model | Mobile (5G) stress model |
|---|---|---|---|
| Building exit (`wall`) | 40 s | 0.12 + 0.04·min(t,13)/13 + 1.19·σ((t−15)/0.55): collapses over about 2.5 s around 15 s | 0.30 − 0.18·σ((t−15)/2.5): improves outdoors |
| Gradual departure (`gradual`) | 60 s | 0.12 + 0.95·clamp((t−6)/44) | 0.35 + 0.04·sin(t/5) |
| Sudden failure (`sudden`) | 45 s | 0.12, link down for 18 ≤ t < 32 s | 0.28 |
| Brief dips (`dip`) | 40 s | 0.15 + 0.43·bump at 15 s + 0.35·bump at 30 s (recovers) | 0.30 |
| Both paths poor (`allbad`) | 60 s | 0.86 + 0.08·sin(2πt/16) + 0.03·sin(2πt/5.3) | 0.84 + 0.08·sin(2πt/16 + 2.5) + 0.03·sin(2πt/4.1) |
| Coverage edge (`hover`) | 60 s | 0.55 + 0.22·sin(2πt/9) | 0.50 + 0.22·sin(2πt/9 + 2.2) |
| Repeated outages (`controlled`) | 60 s | 0.15, down for three 3 s outages starting at 8, 28 and 48 s | 0.28 |
| Multiple Wi-Fi (`multiwifi`) | 60 s | three Wi-Fi paths starting at −50, −65, −78 dBm, each following a deterministic signal curve (no noise) | 0.28 (seeded noise) |

σ is the logistic function; "bump" is a trapezoid (rise, hold, fall). The campus extensions use the report configuration in `reproduce-report.js` (`REPORT_CONFIG`; identical to `report-settings.json`). `run-sim.js` without a settings file uses the demo's default two-Wi-Fi setting (−50, −72 dBm) instead, so its `multiwifi` row is not the proposal's.

## 4. Trace generation

`generateTrace()` produces one sample per path every `dt` = 200 ms, for t = 0 … T inclusive (201 samples for 40 s). For each path:

- seeded noise: a first-order autoregressive term with φ = e^(−0.2) and innovation 0.02·√(1−φ²) (stationary SD 0.02 in stress units) is added to the model's stress s; sc = clamp(s, 0, 1.2);
- the link is down when the model says so or when s > 1.05; a down link reports RSSI −100 dBm, RTT 999 ms, loss 100 %, jitter 100 ms, bandwidth 0;
- otherwise (these formulas apply to the six original scenarios, the repeated outages and the mobile path of the multiple Wi-Fi scenario; the Wi-Fi paths of that scenario are deterministic functions of their signal curve in `demo-scenarios.js`, without noise or bursts, and are down at −90 dBm or below): RSSI = −45 − 40·s + offset + N(0, 0.8); RTT = (base + 220·sc²)·(1 + N(0, 0.05)); jitter = (base + 55·sc²)·(1 + N(0, 0.12)); loss = base + 6·sc^2.5 + |N(0, 0.08)|, plus a one-sample burst of 2.5–4.5 % with probability 0.6 % (Wi-Fi) or 1.2 % (5G); bandwidth = base·(1 − sc)^1.3·(1 + N(0, 0.04)); values rounded to 0.01;
- technology bases (`TECH`): Wi-Fi 6 RTT 12 ms, jitter 3 ms, loss 0.1 %, 120 Mbps, RSSI offset 0; 5G Sub-6 RTT 28 ms, jitter 6 ms, loss 0.3 %, 90 Mbps, RSSI offset −6 dB.

The random generator is `mulberry32`, seeded with `seed·7919 + id.length·131 + T`, so a given scenario and seed always give the same trace.

## 5. Traffic and packet model

`simulatePackets()` replays each arm's decisions with a UDP-like real-time stream:

- one original packet every 20 ms (50 packets/s) for t = 0 … T inclusive, so a 40 s run has 2,001 originals; no retransmission;
- each packet is sent on the path carrying new traffic at that instant; during an exact gap window it uses the old path if that path is still open (CoReS), otherwise it is lost ("gap");
- a transmission is lost if the path is down, with the path's loss probability, if the path is released before arrival ("released", the cost of break-before-make), or if the path is down at arrival; one-way delay is max(1, RTT/2 + 0.5·jitter·N(0,1)) ms;
- when CoReS sends a protective copy, the packet counts as delivered if either copy arrives;
- **paired randomness:** every random draw is derived from (seed, packet id, attempt) via `pktRand()`, so for a given seed all arms see the same trace and the same packet luck.

## 6. Seeds and repetitions

Every scenario runs with seeds 1–20 for every arm (paired: the same seed gives every arm the same trace and packet luck). The proposal reports twenty paired runs per scenario; no other seed set is used in the reported results. In the multiple-Wi-Fi extension the Wi-Fi paths are deterministic, so quality-problem times do not vary by seed (SD 0.00); packet loss still varies.

## 7. Metrics

| Metric | Definition (code) | Unit |
|---|---|---|
| Quality-problem time | `stats.disrupted`: sum over the 200 ms samples k = 0 … N−2 (the final zero-length sample excluded) where the active path is in a switching gap, down, or above 150 ms RTT, 30 ms jitter or 2 % loss | s |
| Packet loss | originals with no delivered copy / generated originals × 100, per run | % |
| Extra copies | additional protective transmissions / generated originals × 100, per run | % of originals (packets, not bytes) |
| Switches | number of switch events (planned and emergency) | per run |
| Ping-pong | a switch back to the previous path within 10 s | per run |

Reported values are means over the 20 seeds and sample standard deviations (n − 1). Loss and extra copies are means of the per-run percentages. For each variant, `ablate.js` prints totals over the six original scenarios of the per-scenario means (for example "lost packets per six-scenario set") and four single-scenario means: sudden-failure problem time, brief-dip switches, coverage-edge ping-pongs and building-exit lost packets.

Notes on interpretation:

- Quality-problem time is quantised to the 200 ms sample grid. A switch gap marks the sample at which it starts: CoReS's 50 ms planned gap counts as one sample (0.2 s), a 300 ms reference gap as two samples (0.4 s). The same rule applies to every method.
- Quality-problem time ignores packets rescued by copies; it is a path-state measure, not a measured video freeze.
- Packet loss includes the benefit of copies; extra copies report their cost.

## 8. Fairness and the differences that remain

Made equal: the trace, the packet luck, the scoring function (B, C, D, E), the measurement of every metric, the seeds, and (in the main comparison) the check interval.

Still different by design: CoReS's 50 ms planned gap and old-path overlap against the references' 300 ms break-before-make switch; CoReS's warm standby and protective copies (extra traffic, reported); its extra safeguards (dwell, return dwell, commit hold, recovery check, emergency and degraded mode) that the references do not have. Therefore neither the equal-200 ms nor the equal-2 s comparison isolates prediction alone, as the proposal also states.

## 9. Feature-removal experiments

| Experiment | Configuration | What changes | What it can show |
|---|---|---|---|
| Control C | MADM SAW rule every 200 ms | check rate only (vs default B) | the effect of checking faster with the same rule; at equal 200 ms, C = B exactly |
| Control D (proposal Table 7) | every 200 ms | relative to B: adjusted score U_eff, no absolute 0.45 trigger, trend and floor conditions, 5 s dwell, emergency (3 checks), degraded mode | the combined effect of the trend warning **and** the switch rules; it does not isolate prediction |
| D → E | every 200 ms | warm standby, preparation and verification, commit hold, recovery check, return dwell, 2-check emergency with 50 ms ready gap, 50 ms planned gap with overlap, protective copies | the combined effect of these mechanisms |
| `ablate.js` variants | CoReS every 200 ms, default parameters, one feature switched off at a time | `warmStandby`, `commitHoldMs`, `recoverSlope`, `returnDwell`, `emergencyNE`, `redundancy`; plus all six off together | the effect of removing one feature with all others on; effects are not additive |
| Feature removal at 2 s | all on plus five single removals (commit hold, recovery check, return dwell, fast emergency, copies) via `rebase-2s.js`; warm standby and all-off are not run | as above, CoReS every 2 s | how these features behave at slow monitoring |

`ablate.js` prints one decimal place. For checking rounded proposal figures, the packaging verification re-ran the same variants with the same aggregation and four decimals (`04_Experimental_Results/Feature_Removal/ablate_precise_packaging_check.txt`).

## 10. Reproduction commands

Run from `01_Source_Code/CoReS_Code`. Tested runtimes are given in the Verification Report.

| Purpose | Command | Output |
|---|---|---|
| Tests | `node "test-handover 2.js"` and `node test-demo-sync.js` | 23 passed, 0 failed; PASS |
| Equal 200 ms | `node reproduce-report.js all --slow-poll-ms 200` | `report-results/all_seeds1-20_slowPoll200.json` and `_per_seed.csv` |
| Equal 2 s | `node rebase-2s.js . report-results/v2_all-2s --verify` | `report-results/v2_all-2s/rebase-2s-results.json`, `all2s_per_seed.csv` |
| Default configuration | `node reproduce-report.js all` | `report-results/all_seeds1-20_slowPoll2000.json` and `_per_seed.csv` |
| Feature removal | `node ablate.js 20` | console table |
| Seed-1 timings (page 7) | `node seed1-events.js . --slow-poll-ms 200` | console |
| Single-seed exports | `node run-sim.js wall 1 udp report-settings.json` | `out/wall_seed1_*.csv` |
| Demo copy for Figure 6 | `node make-demo-copy.js . demo-200 --slow-poll-ms 200` | `demo-200/CoReS_Handover_Lab.html` (one line differs from the approved demo, apart from line endings: the helper writes LF) |

The scripts write into the current folder (`report-results/`, `out/`, `demo-200/`). Each full run takes a few seconds on the test machine.
