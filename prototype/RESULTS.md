# Real switching results (2026-11-09)

Setup: laptop Wi-Fi (hotel network, ~32 ms to the server) + Huawei P30 Pro USB tethering (e& LTE, ~57 ms). WireGuard full tunnel to the Mumbai server `<SERVER_IP>`. Test traffic: a 50-packet-per-second "call stream" inside the tunnel, echoed by the server. A packet with no reply within 500 ms counts as lost; 1 lost packet = 20 ms of gap.

All files are in `competition-recordings\`. Runs that turned out to be wrong are in `competition-recordings\invalid\` (see the end).

## 1. Planned switches (both paths working)

| Run | What | Switches | Packets lost per switch | Longest gap |
|---|---|---|---|---|
| `S1_manual_relay_run2` | Manual switches, 300 ms on both paths | 4 (all confirmed moved) | 0, 0, 0, 0 | 0 ms |
| `S2_hardswitch_overlap0_run1` | Manual switches, no overlap | 4 (all confirmed moved) | 0, 0, 0, 0 | 0 ms |

"Confirmed moved" = the relay counted every tunnel byte on the new adapter, and the call delay changed to that path's delay (32 ms on Wi-Fi, 57 ms on mobile).

**Meaning:** when CoReS moves the call *before* the old path breaks, nothing is lost and the call keeps its address (no reconnect). The overlap is not what prevents loss: keeping the old path open to receive the last replies is enough.

## 2. Sudden total Wi-Fi loss (Wi-Fi adapter switched off)

| Run | Who decides | Longest call outage | Call packets lost |
|---|---|---|---|
| `S3_baseline_wifi-cut_run2` | Windows + WireGuard alone (baseline) | **60 ms** | 3 |
| `S4_cores_wifi-cut_run4` | CoReS + link-down safety check | **360 ms** | 18 |

In the CoReS run, the switch back to Wi-Fi when it returned lost 0 packets.

**Meaning (2026-11-09 version of the switcher):** when an adapter disappears completely, Windows knows at once and WireGuard reacts very fast. That version of CoReS was 300 ms slower.

### 2b. After the fixes (2026-11-10): faster than Windows

A per-packet trace (`test-runs\2026-11-10_T1_*`) showed where the 360 ms went. The relay's sends on the dead Wi-Fi fail with an error about **20 ms** after the drop, but Windows removes the Wi-Fi address only about **330 ms** later, and the switcher was waiting for that. Fixes (all outside the CoReS algorithm; `--mode watch` is unchanged):
1. **Send-error failover:** a send error on the active path moves the tunnel at once (if the other path is answering). Same for **200 ms of silence** (covers drops Windows never notices). A failed path is not used again for 3 s.
2. **Separate data-path thread** (`datapath.js`): the relay and the test call no longer share a thread with `netsh`/`adb` starts, the algorithm and printing. The main thread was measured pausing 40–600 ms, and in CoReS mode each pause was a real hiccup for the call.
3. A path that comes back is tested at once, not at the next 1 s refresh.

Sudden Wi-Fi cut, 4 alternating pairs, same day, same network (`S7_*`):

| Pair | Baseline (Windows + WireGuard): gap at the cut | CoReS: gap at the cut |
|---|---|---|
| 1 | 60 ms (4 packets lost) | 40 ms (2 lost) |
| 2 | 60 ms (3) | 40 ms (2) |
| 3 | 60 ms (3) | 40 ms (2) |
| 4 | 60 ms (3) | 40 ms (2) |

**Meaning:** at the cut, CoReS now beats Windows every time: 40 ms vs 60 ms, half the lost packets. The absolute difference is small (1–2 packets). About 1 round trip of loss is the floor for any client-only fix: the replies already on their way down the dead Wi-Fi are lost. Going below that needs the server to send its replies on both paths for a moment (not done).

Other events in these runs (not the cut itself):
- Pair 1, CoReS: when the Wi-Fi came back, the **mobile** path clogged for ~1.2 s (direct test messages on mobile failed too, then delay up to 351 ms). That is a burst of traffic when Wi-Fi reconnects, not the switcher. The call then moved to the returning Wi-Fi 330 ms later than necessary (fix 3 above, added after this run). Longest outage in that run: 1.48 s.
- Pair 3, CoReS: a 60 ms mobile blip 6 s after the cut.

Planned switches re-checked with the new version (`S8_manual_datapath_run1`): 4 switches, all moved, **0 packets lost**. The walk-out decision logic is unchanged; the new safety checks can only make a move happen earlier.

## 3. Walk-out: Wi-Fi fades but stays "connected" (2026-11-10) — the case CoReS is built for

Wi-Fi = iPhone hotspot; the person walked away with the iPhone (another floor / outside) while the laptop stayed in place. Mobile = P30 Pro USB tethering, which stayed with the laptop. 180 s per run; GO signal at about 10 s.

| Run | Who decides | Longest call outage | Call packets lost |
|---|---|---|---|
| `S5_baseline_walk-out_run2` | Windows + WireGuard alone (baseline) | **29.6 s** | 1,697 of 9,209 (18.4 %) |
| `S6_cores_walk-out_run1` | CoReS | **0 ms** | **0 of 9,206** |

What happened:
- **Baseline:** the Wi-Fi started failing at ~31 s, and the call was completely dead from ~41 s. Windows only declared the Wi-Fi lost at 61 s; WireGuard moved to mobile at ~70 s.
- **CoReS:** at 18 s the Wi-Fi delay rose to ~123 ms with no loss yet. CoReS predicted the failure (`PREDICTED_FAIL`) and moved the call to mobile with 0 packets lost. The Wi-Fi died ~16 s later (34 s), and Windows only noticed at 45 s. The call never noticed.

Honest limits: one run each. Two walks are never identical: in the CoReS run the fade started earlier. The hotspot showed a different name in run 2 ("Potats"); the user confirmed it was the same iPhone. Windows' Wi-Fi signal value stayed stuck at about -38 dBm until the link dropped, so CoReS decided on delay and loss, not signal. Repeat 2–3 pairs for stronger evidence.

`S5_baseline_walk-out_run1` (also kept): the person did not go far enough; the Wi-Fi never got worse (0 loss). It is not a comparison run.

## Invalid runs (kept in `invalid\`, do not use)

| Run | Why |
|---|---|
| `S1_manual_run1`, `S1_manual_run2`, `S1_manual_run3` | Changing Windows adapter priority did not really move the tunnel; their "0 ms" is fake |
| `S1_manual_relay_run1` | The relay got no traffic (WireGuard roamed back to the server directly) |
| `S3_baseline_wifi-cut_run1`, `S4_cores_wifi-cut_run2`, `S4_cores_wifi-cut_run3` | The program froze for seconds while the adapter switched off/on; fixed afterwards |
| `S4_cores_wifi-cut_run1` | Wi-Fi had not reconnected, so the test started without Wi-Fi |
