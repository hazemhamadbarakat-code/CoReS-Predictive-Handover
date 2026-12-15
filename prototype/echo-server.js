// CoReS echo server: sends every UDP test message straight back to its sender.
// Runs on the cloud server (and on the laptop for a local self-test).
// Usage: node echo-server.js [port]        (default port 9000)
'use strict';
const dgram = require('dgram');

const port = +(process.argv[2] || 9000);
const sock = dgram.createSocket('udp4');
let count = 0;

sock.on('message', (msg, rinfo) => {
  // Only echo our own probes (they start with "CRS1"), so the port can't be used to bounce other traffic.
  if (msg.length < 16 || msg.length > 200 || msg.toString('ascii', 0, 4) !== 'CRS1') return;
  sock.send(msg, rinfo.port, rinfo.address);
  count++;
});
sock.on('error', (e) => { console.error('Echo server error:', e.message); process.exit(1); });
sock.bind(port, () => console.log('Echo server listening on UDP port ' + port + '. Press Ctrl+C to stop.'));
setInterval(() => { if (count) { console.log(new Date().toISOString() + '  echoed ' + count + ' messages in the last 10 s'); count = 0; } }, 10000);
