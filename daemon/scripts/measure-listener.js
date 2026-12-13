#!/usr/bin/env node
'use strict';
// A TCP listener that stands in for a host we want to see a program TRY to reach (used by measure-install.sh, with the real
// name pointed at it via `docker run --add-host`). Every connection is logged as one line to the file named by argv[2], then
// closed without a byte: a client that insists on that host sees the connection drop, which is what "unreachable" looks like
// to an install script, and the log says it was attempted. Ports 443 and 80.
//
//   node scripts/measure-listener.js <logfile> <bind-address>
const fs = require('node:fs');
const net = require('node:net');

const [log, bind] = process.argv.slice(2);
if (!log || !bind) { console.error('usage: measure-listener.js <logfile> <bind-address>'); process.exit(2); }

for (const port of [443, 80]) {
  net.createServer((s) => {
    fs.appendFileSync(log, `${new Date().toISOString()} connection to :${port} from ${s.remoteAddress}\n`);
    s.destroy();
  }).on('error', (e) => { console.error(`listen :${port}: ${e.message}`); process.exit(1); }).listen(port, bind, () => console.log(`listening on ${bind}:${port}`));
}
