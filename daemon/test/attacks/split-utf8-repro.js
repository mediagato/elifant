// Does the daemon's JSON body reader (buf += chunk) corrupt a multi-byte character split across two TCP chunks?
// Uses the same reading pattern as daemon/src/http/gates.js readJsonBody, and the corrected pattern as the control.
const http = require('node:http');
const net = require('node:net');

function readBad(req) {
  return new Promise((resolve) => { let buf = ''; req.on('data', (c) => { buf += c; }); req.on('end', () => resolve(buf)); });
}
function readGood(req) {
  return new Promise((resolve) => { const parts = []; req.on('data', (c) => parts.push(c)); req.on('end', () => resolve(Buffer.concat(parts).toString('utf8'))); });
}

async function once(reader) {
  const server = http.createServer(async (req, res) => { const got = await reader(req); res.end(JSON.stringify({ got })); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const body = Buffer.from(JSON.stringify({ content: 'café' }), 'utf8');   // the e-acute is two bytes: 0xC3 0xA9
  const cut = body.indexOf(0xC3) + 1;                                            // split between the two bytes
  const reply = await new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let out = '';
    s.on('data', (d) => { out += d; });
    s.on('close', () => resolve(out));
    s.write(`POST / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n`);
    s.write(body.subarray(0, cut));
    setTimeout(() => s.end(body.subarray(cut)), 150);
  });
  server.close();
  const json = reply.slice(reply.indexOf('{'));
  return JSON.parse(json).got;
}

(async () => {
  const bad = await once(readBad);
  const good = await once(readGood);
  console.log('node', process.version);
  console.log('current reader   :', JSON.stringify(bad), bad.includes('�') ? '-> CORRUPTED (U+FFFD present)' : '-> intact');
  console.log('corrected reader :', JSON.stringify(good), good.includes('�') ? '-> CORRUPTED' : '-> intact');
})();
