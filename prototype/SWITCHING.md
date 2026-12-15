# Phase 2: REAL switching — how-to

## The idea
- The "call" travels inside a **WireGuard tunnel** (a private, encrypted pipe) between the laptop (`10.8.0.2`) and the cloud server (`10.8.0.1`).
- `switcher.js` measures Wi-Fi and mobile 5 times a second and asks **CoReS** (the unchanged arm E code in `handover-core.js`) which one to use.
- **The relay:** while it runs, WireGuard sends its encrypted packets to a small relay inside `switcher.js` (`127.0.0.1:51821`) instead of straight to the server. The relay sends them to the server out of the Wi-Fi **or** the phone, whichever CoReS chose. Switching = the relay uses the other adapter. It is instant, and the tunnel address does not change, so the call does not reconnect.
- **Make-before-break:** for 300 ms after a switch, the relay sends every packet on **both** paths. The server's WireGuard drops the second copy and follows the new path.
- It also sends its own **call stream** (50 packets per second) through the tunnel and counts what is lost around each switch. That gives the real **handover gap (ms)** and **packet loss**. The relay counts the bytes it sends on each adapter, so every switch shows **proof** of where the tunnel really went.
- When it stops, the tunnel goes straight to the server again (`<SERVER_IP>:51820`).

Tried first and dropped (2026-11-09): changing Windows adapter/route priorities. WireGuard moved unreliably (sometimes seconds later, sometimes never).

## What's in this folder (new files)
| File | What it is |
|---|---|
| `switcher.js` | The live switcher. Measures, asks CoReS, switches, measures the gap |
| `datapath.js` | Part of the switcher: the relay and the test call, in their own thread so nothing can hold them up. Also moves the tunnel within milliseconds when sending on the active path fails |
| `wireguard\laptop-cores.conf.template` | Tunnel settings for the laptop |
| `wireguard\server-wg0.conf.template` | Tunnel settings for the server (Person 2) |
| `test-runs\` | Self-tests and dry runs go here, never into `competition-recordings\` |

## One-time setup (one person does everything)

### A. Server
1. Follow the steps at the top of `wireguard\server-wg0.conf.template`.
2. In the cloud firewall, allow inbound **UDP 51820** (tunnel) and **UDP 9000** (echo).
3. Keep `node echo-server.js` running. It already answers on both `<SERVER_IP>` and `10.8.0.1`.

### B. Laptop (tunnel `cores-mumbai`, set up on 2026-11-09)
1. The tunnel is a **full tunnel**: all internet traffic goes through the server (check: https://checkip.amazonaws.com shows `<SERVER_IP>`). So a real video call (Meet, Zoom) also runs inside it.
2. **Turn the kill switch off**: WireGuard app > select `cores-mumbai` > **Edit** > untick **Block untunneled traffic (kill-switch)** > **Save**. Without this, Windows blocks the per-adapter test messages and both paths show `DOWN 999 ms 100%`.
3. Check the tunnel works:
   ```
   ping 10.8.0.1
   ```
   Replies = tunnel OK.

## Before every run
1. P30 Pro plugged in, **USB tethering** on, USB debugging allowed.
2. Wi-Fi connected to the iPhone hotspot.
3. WireGuard tunnel `cores` **active**.
4. Open PowerShell **as administrator** (right-click > Run as administrator) and go to this folder:
   ```
   cd "C:\Users\edge\Desktop\phase 2 edge"
   node switcher.js --list
   ```
   Check `<- Wi-Fi path` and `<- Mobile path (phone)`.

## The three runs

**1. Manual test (do this first).** You press the keys, CoReS only watches:
```
node switcher.js --server <SERVER_IP> --tunnel 10.8.0.1 --name S1_manual_run1 --mode manual
```
Press `m` (to mobile), wait 10 s, press `w` (to Wi-Fi). After each switch it prints
`RESULT switch 1: call stream lost X of 150 packets, longest gap Y ms` and
`tunnel traffic now seen on: Mobile ... OK, the tunnel really moved`. If it says `WARNING`, the numbers for that switch are not valid.
Unattended version (presses the keys itself): add `--script "12:m,24:w,36:m,48:w,58:q"`.

First result (2026-11-09, `S1_manual_relay_run2`): 4 switches, all moved, **0 packets lost, 0 ms gap** each (with the 300 ms overlap).

**2. Baseline (no CoReS).** Windows does its own thing:
```
node switcher.js --server <SERVER_IP> --tunnel 10.8.0.1 --name S2_baseline_walk-out_run1 --mode watch
```
Then cause the problem (walk away from the hotspot, or switch the hotspot off).

**3. CoReS.** Same test, CoReS decides:
```
node switcher.js --server <SERVER_IP> --tunnel 10.8.0.1 --name S3_cores_walk-out_run1
```
Keys still work: `w` / `m` to force a path, `a` to give control back to CoReS.

Stop any run with **Ctrl+C** or `q`. The adapter priorities are put back as they were.

## What you get (in `competition-recordings\`)
| File | Contents |
|---|---|
| `<date>_<name>.csv` | Every 200 ms: both paths' measurements, which path the traffic was on, CoReS's choice and state, the call stream delay and loss. Loads in `CoReS_Handover_Lab_REAL_DATA.html` |
| `<date>_<name>.switches.csv` | One row per switch: when, from, to, why, who decided, packets lost, **longest gap in ms** |
| `<date>_<name>.meta.json` | Settings, adjustments, totals (average and worst gap) |

## Testing without the server
```
node echo-server.js
node switcher.js --server 127.0.0.1 --name selftest --mode manual
```
Nothing is switched; this only checks the program runs. Add `--dry-run` to a real command to see the switch commands without running them.

## Honest notes for the presentation
- **Measured:** the gap and packet loss of a real stream through a real tunnel while the real adapter changes.
- **Algorithm:** `handover-core.js` arm E with its default settings, unchanged. Its 400 ms "prepare" step is a waiting time in the algorithm; in real life the other path is already proven working because it is tested 50 times a second.
- **Safety rule added outside the algorithm:** traffic is only moved to a path whose own test messages are coming back.
- **The numbers come from our own call stream** (test traffic). A real video call runs through the same tunnel at the same time and shows it visually.
- **The switch moves all the laptop's internet traffic**, because the tunnel is a full tunnel.
- **The 0 ms gap comes from sending on both paths for 300 ms.** Add `--overlap 0` to measure a plain hard switch for comparison. The cost of the overlap is double data for 0.3 s per switch.
- **Needs administrator** only to point WireGuard at the relay (`wg set`).
- Venue Wi-Fi may block UDP 51820. If so, change the server's `ListenPort` to 443 and the laptop's `Endpoint` to `<SERVER_IP>:443`.

## Undo by hand (only if the program crashed)
If the tunnel stops working after a crash: in the WireGuard app, **Deactivate** then **Activate** `cores-mumbai`. That puts the endpoint back to the server.

Only if you ran the OLD version (before 2026-11-09 evening), also run in an administrator PowerShell:
```
Get-NetIPInterface -AddressFamily IPv4 | Set-NetIPInterface -AutomaticMetric Enabled
```
