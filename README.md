<div align="center">

# CoReS: Predictive Network Handover

**Keeps a video call alive while a laptop moves between Wi-Fi and mobile data, by switching *before* the connection breaks.**

![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=black)
![Node.js](https://img.shields.io/badge/Node.js-339933?logo=nodedotjs&logoColor=white)
![WireGuard](https://img.shields.io/badge/WireGuard-88171A?logo=wireguard&logoColor=white)
![Tests](https://img.shields.io/badge/tests-23%20passing-brightgreen)
![ATP 2026](https://img.shields.io/badge/ATP%202026-Top%2020%20finalist-blue)

*Team Wasl · Advanced Technology Pioneers (ATP) 2026 · EDGE Group "Seamless Connectivity" challenge*

[![CoReS demo video](assets/demo-preview.png)](https://github.com/hazemhamadbarakat-code/CoReS-Predictive-Handover/releases/download/v1.0/CoReS_Demo.mp4)

▶ **[Watch the 2-minute demo](https://github.com/hazemhamadbarakat-code/CoReS-Predictive-Handover/releases/download/v1.0/CoReS_Demo.mp4)**

</div>

---

## The problem

Today's devices switch networks *after* the connection has already failed. Walk out of a building on a video call and the Wi-Fi fades, the call freezes, and only then does the laptop move to mobile data.

## The idea: make-before-break

CoReS scores every available connection five times a second, watches short-term trends to **predict** that the current one is about to fail, prepares and checks a backup path, and moves the call **before** the old path dies. While a move is risky, it sends a few protective duplicate packets on both paths.

```mermaid
flowchart LR
    A[Measure every path<br/>signal · bandwidth · delay · loss · jitter] --> B[Score + trend<br/>predict time-to-fail]
    B --> C{Better or<br/>failing?}
    C -- no --> A
    C -- yes --> D[Prepare & verify<br/>backup path]
    D --> E[Move the call<br/>short overlap]
    E --> F[Drain old path<br/>protective copies off]
    F --> A
```

## Results

### Real network test (laptop prototype, Nov 2026)

A person walked away with the Wi-Fi hotspot while the laptop stayed on a video-call-like stream (50 packets/s through a WireGuard tunnel).

| Who decides the switch | Longest call outage | Packets lost |
|---|---|---|
| Windows + WireGuard (default behaviour) | **29.6 s** | 1,697 of 9,209 |
| **CoReS** | **0 ms** | **0 of 9,206** |

On a *sudden* Wi-Fi cut (adapter switched off), CoReS recovered in **40 ms vs 60 ms** for Windows, with half the packet loss, in 4 of 4 paired runs. Planned switches lost **0 packets**.

### Simulation (20 seeded runs per scenario, building-exit scenario)

| Method | Quality-problem time | Packet loss |
|---|---|---|
| MADM SAW (reference) | 1.34 s | 1.32 % |
| RSSI threshold (reference) | 0.99 s | 1.20 % |
| **CoReS** | **0.58 s** | **0.33 %** |

CoReS had the lowest packet loss in all six simulated scenarios.

<p align="center"><img src="assets/snapshot_wall_seed1_timeline.png" width="850" alt="Simulation timeline: CoReS switches to 5G before the Wi-Fi fails"></p>

> **Honest limits.** The real-network results are a small number of runs (1 to 4 per scenario), and the simulation numbers are synthetic. CoReS is not better on every metric everywhere: the protective copies cost extra traffic at the edge of coverage. See [`docs/Known_Limitations.md`](docs/Known_Limitations.md).

## How it was built

| Phase | What | Where |
|---|---|---|
| 1. Simulation | Seeded JavaScript simulator, CoReS vs two reference methods, interactive browser lab, 23 automated tests | [`simulation/`](simulation/) |
| 2. Real prototype | Windows laptop with Wi-Fi + Android USB tethering, WireGuard tunnel to a cloud server, a relay that moves the tunnel between adapters, and the unchanged CoReS algorithm deciding | [`prototype/`](prototype/) |

**Stack:** JavaScript (Node.js, built-in modules only), WireGuard, ADB for phone signal, HTML/Canvas for the interactive viewers.

## Try it

Requires Node.js. No `npm install` needed.

```bash
# Run the tests (expect "23 passed, 0 failed")
cd simulation
node "test-handover 2.js"
node test-demo-sync.js

# Reproduce the main comparison
node reproduce-report.js all --slow-poll-ms 200
```

- **Interactive simulator:** open [`simulation/CoReS_Handover_Lab.html`](simulation/CoReS_Handover_Lab.html) in a browser (works offline).
- **Real test results viewer:** open [`prototype/CoReS_Handover_Lab_REAL_DATA.html`](prototype/CoReS_Handover_Lab_REAL_DATA.html).
- **Live switching:** needs your own cloud server and WireGuard setup. See [`prototype/SWITCHING.md`](prototype/SWITCHING.md).

## Repository layout

```
simulation/   CoReS algorithm (handover-core 2.js), tests, experiment scripts, browser lab
prototype/    Real-network switcher, relay, recorder, recordings and RESULTS.md
docs/         Proposal (PDF), algorithm explanation, methodology, known limitations
assets/       Figures used in this README
```

## Team Wasl

- **Hazem Hamad**: core handover algorithm and the fast-failover fix
- Rashed Al Falasi
- Maryam Al Mteiri
- Tahnoon Al Salhi

Selected as one of the **final 20 teams** from universities and schools across the UAE and presented a live prototype at the ATP 2026 Demo Days.

---

© 2026 Team Wasl. All rights reserved. Shared for portfolio and educational viewing.
