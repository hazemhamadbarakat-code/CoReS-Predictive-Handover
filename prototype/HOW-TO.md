# Phase 2: recording real networks — how-to

## What's in this folder

| File | What it is | Where it runs |
|---|---|---|
| `recorder.js` | The **measuring program**. Measures Wi-Fi and mobile at the same time and saves a recording (CSV file) | Test laptop |
| `echo-server.js` | The **echo friend**. Sends every test message straight back | Cloud server (Person 2). Can also run on the laptop for a self-test |
| `adb-signal.js` | Part of the recorder. Reads the P30 Pro's mobile signal strength over the USB cable using ADB | Test laptop |
| `CoReS_Handover_Lab_REAL_DATA.html` | Copy of the simulator with a **Load recording** button. The original in `edge pc2` is unchanged | Any laptop, in a browser |
| `handover-core.js` | Copy of the algorithm code, unchanged | — |
| `competition-recordings\` | Every recording goes here: a `.csv` (the data) and a `.meta.json` (notes on how it was made) | — |

## The setup

- **Wi-Fi path:** the laptop's Wi-Fi, connected to the **iPhone's hotspot** (or the venue's Wi-Fi).
- **Mobile path:** the **Huawei P30 Pro**, plugged in with a USB cable, with **USB tethering** on.
- Both paths send test messages to the **same cloud server**, so the comparison is fair.

## One-time setup

### A. On the laptop
1. Turn on Location (Windows only gives the Wi-Fi signal with it on):
   **Settings → Privacy & security → Location →** turn on **Location services** and **Let desktop apps access your location**.
2. Check Node.js is installed: open PowerShell and type `node --version`. This laptop already has v24.
3. If Windows Firewall asks about "Node.js" the first time you record, click **Allow**.

### B. On the P30 Pro
1. Turn on **USB debugging** in **Settings → System & updates → Developer options**. Nothing else needs installing on the phone.
2. On the laptop, ADB must be available. This laptop has it in `D:\androidDeveloper\termux.apk`; on another laptop, copy `adb.exe` and its two `.dll` files into this folder.

## Before every test (2 minutes)
1. Plug in the P30 Pro and allow USB debugging if asked.
2. Turn on **Settings → Mobile network → Tethering & portable hotspot → USB tethering**.
3. Connect the laptop's Wi-Fi to the iPhone hotspot.
4. On the laptop, open PowerShell in this folder and check both paths are found:
   ```n   node recorder.js --list
   ```n   Look for `<- Wi-Fi path` and `<- Mobile path (phone)`.

This phone has two SIMs. The recorder uses the SIM with active data. If it can't tell, it says so: add `--sim 0` (e&) or `--sim 1` (du) to the recording command, matching the SIM set for mobile data.

## Recording a test
1. Start recording, using the server IP from Person 2 and the agreed name (`T<number>_<scenario>_run<number>`):
   ```
   node recorder.js --server <SERVER IP> --name T1_walk-out_run1
   ```
   The date is added to the name automatically.
2. Every second you'll see a line like
   `12.0 s | Wi-Fi UP sig -58 dBm delay 24 ms loss 0% ... | Mobile UP sig -62 dBm ...`
3. Do the test (walk away, turn the hotspot off, and so on).
4. Press **Ctrl+C** to stop. The file is saved in `competition-recordings\`.
   Add `--duration 60` to stop automatically after 60 seconds.

## Looking at a recording
1. Double-click `CoReS_Handover_Lab_REAL_DATA.html`.
2. Press **Load recording** and choose the `.csv` file.
3. All three methods run on the real recording. The grey note under the buttons says exactly what was measured and what was adjusted.

## Testing without the cloud server (self-test)
This only checks that the program works. The numbers are not a real network test.
1. In one PowerShell window: `node echo-server.js`
2. In a second window: `node recorder.js --server 127.0.0.1 --name selftest --duration 10`

## What is measured, and what is adjusted (for honesty in the presentation)

| Value | Where it comes from | Adjusted? |
|---|---|---|
| Delay, packet loss, jitter | 50 test messages per second per path, bounced back by the server. Worked out over the last 1 second. A reply later than 0.5 s counts as lost | **No**, measured |
| Up / down | Down when the adapter is gone, or no reply came back in the last second | **No** |
| Wi-Fi signal | Windows `netsh`. Uses true dBm when Windows reports it, otherwise dBm ≈ % ÷ 2 − 100 | Only that conversion (column `rssi_source` says which) |
| Mobile signal | The P30 Pro's RSRP | **+30 dB**, so the mobile range fits the algorithm's Wi-Fi scale. The raw value is kept in `rssi_raw_dbm`. Competition quick fix; future versions give each technology its own scale |
| Wi-Fi bandwidth | The link rate Windows reports | An estimate, not a speed test |
| Mobile bandwidth | Fixed at 25 Mbps | An estimate (bandwidth is 20% of the score) |
| Missing signal reading | — | Neutral −65 dBm, flagged as `unavailable` in that row |

**Not measured yet:** the switching itself. In the HTML, switching is still simulated on top of the real recording. Real switching (moving the WireGuard tunnel) is the next step.

## If something goes wrong

| Message | Fix |
|---|---|
| `STOPPED: Windows will not give the Wi-Fi signal until Location is on` | Do step A1 |
| `no phone (USB tethering) adapter found` | Turn USB tethering on again; try another cable. Run `--list` and pass `--cell "<adapter name>"` |
| Mobile signal always `unavailable` | Is USB debugging on and allowed? Read the `NOTE` the recorder prints; it may need `--sim 0` or `--sim 1`. |
| Both paths `DOWN` with 100% loss | Wrong server IP, the echo server isn't running, or UDP port 9000 is closed on the server (Person 2) |
