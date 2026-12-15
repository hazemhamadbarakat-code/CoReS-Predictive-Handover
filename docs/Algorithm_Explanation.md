# CoReS algorithm explanation

This document explains what the CoReS controller in `01_Source_Code/CoReS_Code/handover-core 2.js` actually does. Every formula, threshold and timing below was read from that file (line numbers refer to it). Nothing here changes or tunes the algorithm. Where the proposal summarises a rule more briefly than the code implements it, the difference is pointed out.

CoReS is a **simulated** controller. It decides which of several logical network paths should carry a real-time stream, using synthetic measurements. It does not control real network interfaces, associate with access points, or carry a real call (see `Known_Limitations.md`).

## 1. Where things are in the code

| Element | Location in `handover-core 2.js` |
|---|---|
| All parameters and their defaults | `DEFAULTS`, lines 8–60 |
| Metric weights | `WEIGHTS`, line 65 |
| 0–1 normalisation | `normalise()`, lines 69–77 |
| Quality (utility) score | `utility()`, lines 79–82 |
| Least-squares slope | `lsSlope()`, lines 85–94 |
| Failure limits | `THETA`, lines 97–102 |
| Time to failure | `timeToFail()`, lines 107–123 |
| Scenario definitions (six original) | `SCENARIOS`, lines 136–185 |
| Path technologies (Wi-Fi 6, 5G Sub-6) | `TECH`, lines 187–190 |
| Seeded trace generator | `mulberry32()`, `gauss()`, `generateTrace()`, lines 192–244 |
| "Impaired" definition | `isImpaired()`, line 297 |
| Decision loop for all methods | `simulate()`, lines 299–662 |
| RSSI threshold (arm A) | lines 370–376 |
| MADM SAW (arms B and C) | lines 377–384 |
| CoReS (arm E) | lines 385–591 |
| Internal control D | lines 592–646 |
| Metrics (quality-problem time, switches, ping-pong) | `computeStats()`, lines 664–704 |
| Packet simulator | `pktRand()`, `simulatePackets()`, lines 712–808 |
| Running one trace through all five arms | `runTrace()`, `runScenario()`, `aggregate()`, lines 860–899 |

The two campus extensions (repeated outages, multiple Wi-Fi) are defined in `demo-scenarios.js`. The browser demo embeds a byte-identical copy of `handover-core 2.js` (checked by `test-demo-sync.js`).

## 2. The five arms

The simulator runs five decision methods ("arms") on the same trace with the same packet luck.

| Arm | Name used in the proposal | Checks (default) | Decision rule | Move |
|---|---|---|---|---|
| A | RSSI threshold | every `slowPollMs` = 2,000 ms | Active signal below −75 dBm and the strongest other path is stronger: switch to it at once | 300 ms gap; old path closed at once |
| B | MADM SAW | every `slowPollMs` = 2,000 ms | Active score U below 0.45 and the best other path's U more than 0.10 higher, for 3 consecutive checks | 300 ms gap; old path closed at once |
| C | (internal control) | every 200 ms | Same rule as B | as B |
| D | "+ trend warning and switch rules" | every 200 ms | CoReS's adjusted score and switch rules (margin, 3 checks, floor, trend, 5 s dwell), emergency after 3 total-loss checks, degraded mode | 300 ms gap; old path closed at once |
| E | CoReS | every 200 ms | Everything below | 50 ms planned gap with overlap; 50 or 300 ms in an emergency |

The reference methods' 2,000 ms interval is a **configuration default** (`slowPollMs`), chosen in the team's Task 1 notes to represent a reactive baseline. It is not a property of MADM SAW or RSSI-threshold switching. The proposal's main comparison sets `slowPollMs = 200`, so A and B then check every 200 ms like C, D and E (and B then behaves exactly like C; this was verified per seed).

## 3. Quality score

Each path's measurement at a check is scaled to 0–1 and clipped (`normalise()`):

| Input | Formula | 0 at | 1 at |
|---|---|---|---|
| R, signal (RSSI) | (rssi + 85) / 40 | −85 dBm | −45 dBm |
| B, bandwidth | bw / 25 | 0 Mbps | 25 Mbps |
| L, delay (RTT) | rtt / 200 | 0 ms | 200 ms |
| P, packet loss | loss / 5 | 0 % | 5 % |
| J, jitter | jit / 50 | 0 ms | 50 ms |

The quality score (`utility()`) is a simple additive weighting (SAW) in which the three cost metrics are turned into "goodness" first:

```
U = 0.15·R + 0.20·B + 0.30·(1 − L) + 0.25·(1 − P) + 0.10·(1 − J)        0 ≤ U ≤ 1
```

The same `U` is used by arms B, C, D and E. (Task 2 §2.1 corrected the Task 1 form, which subtracted the cost terms and ranged from −0.65 to +0.35; the weights were kept.)

## 4. Trend warning (prediction)

Arms D and E keep, per path, a rolling buffer of the last `Wn` checks (`simulate()`, line 317):

```
Wn = max(3, round(W · 1000 / dt)) = max(3, round(2.0 · 1000 / 200)) = 10 checks
```

Ten checks at 200 ms cover 2 s of check intervals, or 1.8 s from the first to the last sample (the proposal says "the last 2 s (10 samples)").

1. **Slopes.** `lsSlope()` fits an ordinary least-squares line (value against time in seconds) to RSSI, RTT, loss and jitter, and to U. With fewer than three samples the slope is 0 (cold start).
2. **Time to failure.** `timeToFail()` uses the limits in `THETA`: RSSI −80 dBm (failing when falling), RTT 150 ms, jitter 30 ms and loss 2 % (failing when rising). For each metric, if it is still inside its limit and moving towards it, the time to the limit is distance / speed. A metric already past its limit counts as failing now (time 0), **unless** it is moving back and would be inside the limit again within the horizon τ = 3 s ("recovering"), in which case it gives no warning. T is the minimum over the four metrics.
3. **Warning and adjusted score.**

```
warning (p_fail) = clamp(1 − T / τ, 0, 1)        τ = 3.0 s
U_eff            = U · (1 − warning)
```

The warning is a rule-based score, not a calibrated probability and not a trained model (the code calls it `p_fail`). A second, short slope of U over the last 4 checks (0.6 s from the first to the last sample, `slopeShort`) is used only by CoReS's recovery check.

## 5. CoReS (arm E): order of operations at every 200 ms check

At each check CoReS first updates U, the slopes, the warning and U_eff for every path. It then runs, in this order (lines 385–591):

1. **Standby bookkeeping.** A non-active path that is up, has loss below 95 % and U ≥ 0.35 becomes a *warm standby* 400 ms (`prepareMs`) after it first qualifies. With more than two paths, only one standby is allowed (the best qualifying path, or the path already being prepared or drained). Standby needs `maxConcurrentPaths ≥ 2`.
2. **Emergency failover** (valid in every state). If the active path shows loss ≥ 95 % (a down link reports 100 %) at `emergencyNE` = 2 consecutive checks, CoReS moves at once to the other path with the highest U_eff (+0.05 if warm), ignoring margin, dwell and degraded mode. Paths that themselves show ≥ 95 % loss are not eligible; if no path is eligible, the counter is reset. The gap is 50 ms if the target is warm, already prepared or the still-open old path; otherwise 300 ms. Any preparation or drain in progress is ended.
3. **Degraded mode.** If every path has U < 0.35 for 3 consecutive checks, CoReS enters degraded mode and cancels a normal preparation. On entry it may prepare one move to the best path if that path leads by at least 0.10. While degraded, normal candidate selection is blocked (logged as `BLOCKED_ALL_BAD`). It leaves degraded mode when some path has U ≥ 0.40 for 3 consecutive checks (the proposal says "until one reaches 0.40" and omits the 3 checks).
4. **Old-path drain.** After a planned move the old path stays open for `drainMs` = 600 ms after the 50 ms gap, and closes at the first check after that (so at a 200 ms check rate it is released 800 ms after the move, i.e. 750 ms after the gap ends; the proposal's "750 ms in our example"). It closes at once if the old path reaches ≥ 95 % loss.
5. **Preparation in progress** (see §6).
6. **Candidate selection**, only when no move is in progress (states STABLE or EVALUATING). The best other path by U_eff is a candidate when **all** of these hold:

| Condition | Rule | Default |
|---|---|---|
| Margin | U_eff(candidate) ≥ U_eff(active) + δ | δ = 0.10 |
| Persistence | the margin held for K consecutive checks, for the same candidate | K = 3 (3 × 200 ms) |
| Candidate trend | slope of the candidate's U over the window ≥ `slopeMin` | −0.02 per s |
| Usefulness floor | candidate U ≥ U_min | 0.35 |
| Dwell | time since the last switch ≥ 5 s, or ≥ 10 s if the candidate is the path just left (`returnDwell`) | 5 s / 10 s |
| Back-off | time since a failed preparation ≥ 2 s | 2 s |

When they hold, CoReS **starts a preparation** and immediately runs the preparation step (§6) in the same check. If the target is a warm standby (0 ms preparation) and no commit hold applies (or the active path is already impaired), verification and the move happen in that same check: in building exit, seed 1, the preparation and the move are both at 14.8 s. The move is labelled `PREDICTED_FAIL` if the active path's warning is ≥ 0.25, otherwise `BETTER_CANDIDATE`. When the active path is stressed (U_eff < 0.45 or warning ≥ 0.25) but a condition fails, the blocking reason is logged (`BLOCKED_NO_IMPROVEMENT`, `BLOCKED_DWELL`).

7. **Protective copies** (see §8).

## 6. Preparation, verification, hold and recovery

`startPrep()` and `progressPrep()` (lines 403–495):

| Step | Rule |
|---|---|
| Preparation time | 0 ms if the target is a warm standby; otherwise `prepareMs` = 400 ms (`prepareMsByPath` can override per path). |
| Preparation failure | optional, seeded (`prepareFailProb`, 0 in all reported runs). A warm standby cannot fail. On failure: `PREPARE_FAILED`, 2 s back-off; the old path keeps carrying traffic. |
| Commit hold | a move labelled `PREDICTED_FAIL` while the active path is **not yet impaired** waits up to `commitHoldMs` = 600 ms before moving. A path that is already breaching a limit is left without waiting. |
| Recovery check | during preparation, if the active path is not impaired and its short U slope (last 4 checks) is ≥ 0.15 per s, the preparation is cancelled (`CANCEL_RECOVERING`). Not applied to a move started on entering degraded mode. |
| Candidate re-check | cancelled if the candidate goes down or reaches ≥ 95 % loss, or (outside degraded mode) its U drops below 0.35 or its warning reaches 0.5 (`CANCEL_CANDIDATE_BAD`). |
| Verification | when ready and the hold is over (or the active path is impaired), the candidate must still lead: U_eff(candidate) ≥ U_eff(active) + 0.05 (δ × `verifyMarginFrac` = 0.10 × 0.5); for a move started on entering degraded mode, U is compared instead of U_eff. Otherwise `CANCEL_NO_LONGER_BETTER`. |

## 7. Moving traffic (make-before-break)

`migrate()` (lines 427–439): new traffic moves to the new path after a `migrationMs` = 50 ms data-plane gap. During that gap, packets keep using the still-open old path (`gapViaOld`). The old path then drains for 600 ms as described in §5. With `maxConcurrentPaths` = 1 there is no second path: the old path is released at once and the move costs the full 300 ms gap (tested by `test-handover 2.js`, "maxConcurrentPaths=1 fallback").

The handover state machine recorded for every check is `STABLE → EVALUATING → PREPARING → MIGRATING → DRAINING → COMPLETED → STABLE`, with `EMERGENCY` as the exception path (`HSTATES`, line 63).

## 8. Protective copies

Lines 574–591. A second copy of each packet is sent on another open path when copies are enabled (`redundancy`), at least two paths are allowed, and one of these holds:

1. an old path is draining (copies go to the old path);
2. a preparation is ready (copies go to the candidate);
3. the active path's warning is ≥ 0.25 (`dupPfail`) or it is impaired (copies go to the best **warm** standby).

The copy path must be up and below 95 % loss. A packet counts as delivered if any copy arrives. Extra copies are reported as a percentage of generated original packets.

## 9. Resource limit

At most two paths are in use at once: the active path and one alternative (standby, candidate being prepared, or old path draining). This limit is enforced by the standby and preparation logic (one `standbyChoice` when there are more than two paths; other standbys are reset when a preparation starts). The parameter `maxConcurrentPaths` acts only as a switch: below 2 it turns make-before-break, standby and copies off; values above 2 do not allow more paths. Other measured networks are candidates only; they are never assumed to be connected.

## 10. Behaviour of the reference methods and controls in detail

- **RSSI threshold (A)** has no confirmation count, no dwell and no prediction. It acts only at its checks.
- **MADM SAW (B, C)** has no dwell (`baseDwell` = 0), no emergency rule and no degraded mode. Its trigger needs both an absolute condition (U_active < 0.45) and a relative one (lead > 0.10).
- **Control D** has no absolute trigger: it switches on the relative U_eff lead alone, with CoReS's trend, floor, persistence and 5 s dwell, plus emergency after **3** total-loss checks and degraded mode. It has no warm standby, preparation, verification, commit hold, recovery check, return dwell, overlap or copies, and every move costs 300 ms.
- **CoReS (E)** differs from D in: warm standby and preparation, verification, commit hold, recovery check, return dwell, failed-preparation back-off, emergency after **2** checks with a 50 ms gap to a ready target, 50 ms planned gap with old-path overlap and drain, and protective copies.

These differences matter when reading the feature-removal evidence (`Experimental_Methodology.md` §7): B → D changes several rules at once, and D → E adds several mechanisms at once.

## 11. Parameters and their basis

The proposal's Table 3 states the basis of each design decision. The table below extends that classification (it adds rows for the score method, normalisation, the resource limit and the two reference methods' thresholds) and checks it against the team's own notes (Task 1 and Task 2, included unmodified in `05_Original_Project_Snapshot/Edge AI Sources/`) and the code comments. No external justification is added for values that were chosen by judgment.

| Decision | Value | Basis category | Evidence |
|---|---|---|---|
| Score method | simple additive weighting | Research-supported method | Proposal reference [1] compares SAW and other MADM methods; it supports the method, not the weights. |
| Weights | 0.15 / 0.20 / 0.30 / 0.25 / 0.10 | Team judgment | Task 1 §3.2 (video-call priority on delay and loss); not tuned. |
| Normalisation ranges | −85…−45 dBm, 0…25 Mbps, 0…200 ms, 0…5 %, 0…50 ms | Team judgment | Task 2 §2.2 ("first estimate … parameters, not constants"). |
| Impairment limits | 150 ms, 30 ms, 2 % | Team judgment | Task 1 §4.3 video-call profile (no external source cited in the team notes). |
| Signal limit, horizon | −80 dBm, 3 s | Initial assumption | Task 2 §4.2 (−80 dBm) and §4.3 / §7 (τ = 3 s) starting values. |
| Check interval and window | 200 ms, 10 checks | Team reasoning + simulation-supported | Task 2 §3 (a trend needs several samples within a 2–3 s collapse). Tested: every method at 2 s raises CoReS's building-exit problem time from 0.58 s to 3.66 s. |
| Margin, persistence, floor, trend | 0.10, 3, 0.35, −0.02/s | Initial assumption | Task 2 §5.1 and §7 starting values; the sweeps planned in §7 are not recorded. |
| Dwell | 5 s | Initial assumption | Task 2 §5.1. Proposal Table 3 lists it together with the return dwell under "Tested", but only the return dwell was removed in the tests. |
| Return dwell | 10 s | Simulation-supported | Without it, coverage-edge ping-pongs rise from 0.0 to 7.1 per run (`ablate.js`). |
| Commit hold, recovery slope | 600 ms, 0.15/s | Simulation-supported | Removing either raises brief-dip switches from 0.3 to 1.9 (hold) or 1.6 (recovery) per run. An earlier team experiment (`comparison/FOLLOWUP.md`) tried 0.08/s and longer holds and kept these values. |
| Emergency confirmation | 2 total-loss checks (D: 3) | Simulation-supported | With 3 checks, CoReS's sudden-failure problem time rises from 1.05 s to 1.24 s (+0.19 s). The proposal's "about 0.1 s" is the difference of `ablate.js`'s one-decimal output (1.1 → 1.2 s) and understates the effect (finding F1). |
| Protective copies | at warning ≥ 0.25 | Simulation-supported | Without copies, lost packets per six-scenario set rise from 189.9 to 233.2; the cost is 1,609.6 extra copies per set. |
| Timings | prepare 400 ms, gap 50 ms, drain 600 ms, reference gap 300 ms, back-off 2 s | Initial assumption | Ranges noted in code comments (100–1,000 ms, 0–100 ms, 300–1,000 ms); not measured on devices. |
| Resource limit | 2 concurrent paths | Design constraint | Proposal Table 1: preparing every candidate needs extra radios (reference [2]). Not compared against a "prepare all" variant. |
| RSSI comparator threshold | −75 dBm | Team judgment | Task 1 §2.3 example cut-off; reference [4] documents signal-based selection, not this value. |
| MADM SAW trigger | U < 0.45 | Initial assumption | Task 1 §3.3 and Task 2 §7 (`U_crit`). |
