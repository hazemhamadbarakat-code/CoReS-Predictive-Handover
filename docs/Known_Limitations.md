# Known limitations

CoReS is, at this stage, an executable **simulation** with an interactive browser demo. This page lists what that does and does not establish, in the proposal's terms. The proposal itself states most of these limits (pages 2, 3, 6 and 9); they are collected here in one place.

## 1. What is implemented and what is only proposed

| Implemented (in this package) | Proposed, not built |
|---|---|
| Synthetic, seeded network conditions for logical Wi-Fi and mobile paths | Physical network-interface management on a device |
| Simulated measurements (signal, bandwidth, delay, loss, jitter) every 200 ms | Real access-point association, authentication or IP re-binding |
| Quality score, trend warning, switching rules, safeguards | A session-preserving relay or multipath transport |
| Simulated preparation of an alternative path, overlap and drain | WebRTC or meeting-client integration |
| Simulated packet delivery with protective copies | Measured video freezes, device energy or mobile-data use |
| Metrics, repeatable experiments, interactive visualisation | The laptop prototype and the campus pilot (proposal page 9, steps 1–5) |

## 2. Simulation limits

- **Synthetic traces.** All network conditions come from mathematical stress models with seeded noise (`Experimental_Methodology.md` §3–4). No measured trace from a real campus, device or operator was used. The scenario shapes were designed by the team; seeds 1–20 vary noise, not the scenario shape.
- **No physical mobility model.** Movement appears only as how quickly path conditions change. There is no geography, walking speed, direction, antenna or radio scheduling. The campus figure in the proposal is illustrative.
- **No real network association.** "Preparing" a path is a timer (400 ms, or 0 ms for a warm standby). Real scanning, association, authentication, DHCP and transport re-binding are not modelled, and the timings are initial assumptions, not device measurements.
- **Perfect, immediate measurements.** The controller sees each sample at the instant it is generated, without probe delay, probe loss or measurement cost. A real device would have to measure the candidate path, which costs time, energy and traffic.
- **One application profile.** Every run uses one real-time stream: 50 packets/s, UDP-like, no retransmission. Other applications, bit-rate adaptation and TCP-like traffic are not part of the reported results (a TCP-like mode exists in the code but is not reported).
- **Quality-problem time is not freeze time.** It counts 200 ms samples where the active path is down, switching or over the video-call limits; it ignores packets rescued by copies and is quantised to the 200 ms grid.
- **Two technologies.** Only Wi-Fi and mobile (5G) paths are modelled. Satellite and wired links are out of scope (proposal page 2).

## 3. Method limits

- **Prediction is not isolated.** Even with equal checks, CoReS differs from the references in its 50 ms planned gap, overlap, warm standby, copies and safeguards. The internal controls separate groups of features, not single features (see `Experimental_Methodology.md` §9).
- **Monitoring rate matters a great deal.** With every method checking every 2 s, CoReS's building-exit problem time is 3.66 s instead of 0.58 s, and RSSI has less problem time in three of six scenarios. At a 2 s rate the trend window holds only 3 checks (4 s), and the whole control loop acts only at its checks.
- **Not universally better.** At equal 200 ms checks CoReS has the lowest packet loss in all six original scenarios, but not the lowest quality-problem time in sudden failure, brief dips and the coverage edge. In repeated outages both references have less problem time.
- **Parameters are not optimised.** Weights, limits, margins and timings are team judgments or initial assumptions (`Algorithm_Explanation.md` §11). Planned parameter sweeps are not recorded. All values were set on the same synthetic scenarios they are evaluated on; there are no held-out scenarios.
- **Statistics.** Twenty paired seeds per scenario; means and sample standard deviations are reported, no confidence intervals or significance tests.

## 4. Costs

- **Extra traffic.** Protective copies add 1.1–5.2 % extra transmissions in five of the six original scenarios and 42.15 % at the coverage edge (equal 200 ms). In a real deployment this would be mobile data and energy, which have not been measured.
- **Two paths at once.** CoReS keeps one alternative path ready. On a device this means a second radio or interface kept active, with energy and data costs that are not modelled.
- **Processing.** Processing grows with the number of candidates; the demo is not a capacity benchmark.

## 5. Package-specific notes

- The approved browser demo shows the **default configuration** (references every 2 s, CoReS every 200 ms). Its default results table therefore differs from the proposal's equal-200 ms Table 6. The proposal's Figure 6 was captured from a demo copy with references at 200 ms, made with `make-demo-copy.js` (see `02_Interactive_Simulation/Simulation_Instructions.md`).
- The demo video also uses the default configuration for its results panel (see the Verification Report, consistency audit).
- The demo loads two Google web fonts when online. Offline it falls back to system fonts; nothing else needs the network.
