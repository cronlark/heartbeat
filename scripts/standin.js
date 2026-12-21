'use strict';

// A stand-in for the Heartbeat API, used by the workflow test on a real runner.
// It accepts a start report, then accepts the result only if it is the expected one and carries
// the start's run ID. So the action's own end-of-job step succeeds exactly when it sent the right thing.
//
//   node scripts/standin.js <port> <success|fail>

const http = require('node:http');

const [port, expected] = [Number(process.argv[2]), process.argv[3]];
if (!Number.isInteger(port) || !['success', 'fail'].includes(expected)) {
  console.error('usage: node scripts/standin.js <port> <success|fail>');
  process.exit(2);
}
const base = '/v1/heartbeat/standin/standin-secret-0123456789';
let startRid;

http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const rid = url.searchParams.get('rid');
  let status = 404;
  if (request.method === 'GET' && url.pathname === `${base}/start` && rid) { startRid = rid; status = 200; }
  else if (request.method === 'GET' && url.pathname === (expected === 'success' ? base : `${base}/fail`)) status = rid && rid === startRid ? 200 : 409;
  console.log(`${request.method} ${url.pathname.slice(base.length) || '/'} rid=${rid ? 'yes' : 'no'} -> ${status}`);
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(status === 200 ? JSON.stringify({ ok: true, accepted_at: new Date().toISOString(), event_id: '00000000-0000-4000-8000-000000000000' }) : '');
}).listen(port, '127.0.0.1', () => console.log(`stand-in listening on ${port}, expecting ${expected}`));
