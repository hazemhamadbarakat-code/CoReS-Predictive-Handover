# Current demo and simulation files

`CoReS_Handover_Lab.html` is the approved standalone browser demo. It embeds the current `handover-core 2.js`. The two custom scenarios are also available in `demo-scenarios.js`; `test-demo-sync.js` checks that these copies agree.

Run checks:

    node "test-handover 2.js"
    node test-demo-sync.js

Run the three main methods across eight scenarios (20 seeds each):

    node run-sim.js

Export a single scenario's input and CoReS logs:

    node run-sim.js multiwifi 1 udp
    node run-sim.js controlled 1 udp settings.json

Optional settings JSON (Wi-Fi values in dBm; preparation failure is a fraction):

    {"wifiCount":3,"wifiStrengths":[-50,-65,-78],"outages":{"count":3,"duration":3,"target":"wifi"},"parameters":{"prepareFailProb":0,"recoverSlope":0.15,"packetRate":50}}

Custom Wi-Fi and outage settings affect their respective custom scenarios. The original six scenarios retain their existing input models. Exports are written to `out/` under the command's working directory. The browser replay remains a synthetic simulation, not a measured call or a physical radio implementation.

`ablate.js` is an internal feature-removal experiment using the current core. It is not the browser's optional B/C/D/E comparison.

Historical files are retained without changes: `handover-core.js`, `handover-core.orig.js`, `test-handover.js`, and `comparison/`. They are previous experiments or regression fixtures, not the current demo. Old saved comparison results have not been relabelled as current results.

The current core includes corrected interval accounting, single-path resource checks and the multi-network standby restriction from the approved demo. Colours and interface simplification do not change simulation values. One optional v1 compatibility test is skipped because its fixture is absent; the original A–D regression fixture is still checked.
