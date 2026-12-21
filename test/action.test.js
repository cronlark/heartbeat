'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parseReport, parseHeartbeatUrl, parseRunId, maskCommands, sendReport, describeFailure, InputError } = require('../src/heartbeat');
const { createIo, main, post } = require('../src/run');

const SECRET = 'S3cretPart_abcdefghijklmnop';
const PATH = `/v1/heartbeat/mon_123/${SECRET}`;
const root = resolve(__dirname, '..');

/** A stand-in for the Heartbeat API. `answers` are used in order; the last one repeats. */
async function server(answers = [{ status: 200 }]) {
  const requests = [];
  const instance = http.createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    const answer = answers[Math.min(requests.length - 1, answers.length - 1)];
    if (answer.hang) return;
    response.writeHead(answer.status, { 'Content-Type': 'application/json', ...(answer.headers ?? {}) });
    response.end(answer.body ?? (answer.status === 200 ? JSON.stringify({ ok: true, accepted_at: '2026-12-21T00:00:00.000Z', event_id: '11111111-2222-3333-4444-555555555555' }) : ''));
  });
  await new Promise(done => instance.listen(0, '127.0.0.1', done));
  return {
    requests,
    url: `http://127.0.0.1:${instance.address().port}${PATH}`,
    close: () => new Promise(done => { instance.closeAllConnections(); instance.close(done); }),
  };
}

/** Collects what the action would print and write on a runner. */
function io(inputs, state = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'heartbeat-'));
  const env = { GITHUB_STATE: join(dir, 'state'), GITHUB_OUTPUT: join(dir, 'output') };
  for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
  for (const [name, value] of Object.entries(state)) env[`STATE_${name}`] = value;
  writeFileSync(env.GITHUB_STATE, '');
  writeFileSync(env.GITHUB_OUTPUT, '');
  const lines = [];
  const pairs = file => Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => line.split(/=(.*)/s).slice(0, 2)));
  return { api: createIo(env, line => lines.push(line)), env, lines, state: () => pairs(env.GITHUB_STATE), output: () => pairs(env.GITHUB_OUTPUT) };
}

const fast = { backoffMs: [1, 1], timeoutMs: 2_000 };
const noSecret = (lines, url) => { for (const line of lines.filter(line => !line.startsWith('::add-mask::'))) { assert(!line.includes(SECRET), line); assert(!line.includes(url), line); } };

test('report names map to the documented URL suffixes', () => {
  assert.deepEqual(parseReport('success'), { name: 'success', suffix: '' });
  assert.deepEqual(parseReport(' Start '), { name: 'start', suffix: '/start' });
  for (const value of ['fail', 'failure', 'cancelled', 'FAILURE']) assert.deepEqual(parseReport(value), { name: 'fail', suffix: '/fail' });
  assert.deepEqual(parseReport('0'), { name: 'success', suffix: '/0' });
  assert.deepEqual(parseReport('1'), { name: 'fail', suffix: '/1' });
  assert.deepEqual(parseReport('255'), { name: 'fail', suffix: '/255' });
  for (const value of ['', 'auto', 'skipped', '256', '-1', '1.5', 'ok', '0001']) assert.throws(() => parseReport(value), InputError, value);
});

test('the Heartbeat URL must be a plain HTTPS URL without a report, query or credentials', () => {
  assert.equal(parseHeartbeatUrl(` https://api.cronlark.com${PATH}/ \n`), `https://api.cronlark.com${PATH}`);
  assert.equal(parseHeartbeatUrl(`http://127.0.0.1:8787${PATH}`), `http://127.0.0.1:8787${PATH}`);
  const bad = ['', '   ', 'not a url', `http://api.cronlark.com${PATH}`, `ftp://api.cronlark.com${PATH}`, `https://user:pw@api.cronlark.com${PATH}`,
    `https://api.cronlark.com${PATH}?rid=1`, `https://api.cronlark.com${PATH}#x`, `https://api.cronlark.com${PATH}/fail`, `https://api.cronlark.com${PATH}/start`, `https://api.cronlark.com${PATH}/0`];
  for (const value of bad) {
    assert.throws(() => parseHeartbeatUrl(value), error => error instanceof InputError && !error.message.includes(SECRET) && !error.message.includes('api.cronlark.com'), value);
  }
});

test('run IDs must be UUIDs and are sent in lower case', () => {
  assert.equal(parseRunId(''), undefined);
  assert.equal(parseRunId('0B9F1C1E-6F0A-4C3E-9D54-2F1A7C8E5B10'), '0b9f1c1e-6f0a-4c3e-9d54-2f1a7c8e5b10');
  for (const value of ['123', 'run-1', '0b9f1c1e6f0a4c3e9d542f1a7c8e5b10']) assert.throws(() => parseRunId(value), InputError);
});

test('the URL and its secret part are masked before anything else is printed', () => {
  assert.deepEqual(maskCommands(`https://api.cronlark.com${PATH}`), [`::add-mask::https://api.cronlark.com${PATH}`, `::add-mask::${SECRET}`]);
  assert.deepEqual(maskCommands(''), []);
  assert.deepEqual(maskCommands('50%\nline'), ['::add-mask::50%25', '::add-mask::line']);
});

test('a success report is one GET to the bare URL, with no body, key or redirect following', async () => {
  const api = await server();
  try {
    const result = await sendReport(api.url, parseReport('success'), fast);
    assert.deepEqual(result, { ok: true, attempts: 1, status: 200, eventId: '11111111-2222-3333-4444-555555555555', acceptedAt: '2026-12-21T00:00:00.000Z' });
    assert.equal(api.requests.length, 1);
    assert.equal(api.requests[0].method, 'GET');
    assert.equal(api.requests[0].url, PATH);
    assert.match(api.requests[0].headers['user-agent'], /^cronlark-heartbeat-action\//);
    assert.equal(api.requests[0].headers['idempotency-key'], undefined);
    assert.equal(api.requests[0].headers['content-length'], undefined);
  } finally { await api.close(); }
});

test('start, fail, exit codes and run IDs reach the documented paths', async () => {
  const api = await server();
  try {
    const rid = '0b9f1c1e-6f0a-4c3e-9d54-2f1a7c8e5b10';
    await sendReport(api.url, parseReport('start'), { ...fast, rid });
    await sendReport(api.url, parseReport('cancelled'), fast);
    await sendReport(api.url, parseReport('3'), { ...fast, rid });
    assert.deepEqual(api.requests.map(request => request.url), [`${PATH}/start?rid=${rid}`, `${PATH}/fail`, `${PATH}/3?rid=${rid}`]);
  } finally { await api.close(); }
});

test('temporary server errors are retried, refusals are not', async () => {
  const flaky = await server([{ status: 503 }, { status: 502 }, { status: 200 }]);
  try {
    const sleeps = [];
    const result = await sendReport(flaky.url, parseReport('success'), { ...fast, backoffMs: [5, 7], sleep: async ms => { sleeps.push(ms); } });
    assert.equal(result.ok, true);
    assert.equal(result.attempts, 3);
    assert.deepEqual(sleeps, [5, 7]);
  } finally { await flaky.close(); }
  for (const status of [400, 404, 409, 429]) {
    const refusing = await server([{ status }]);
    try {
      const result = await sendReport(refusing.url, parseReport('success'), fast);
      assert.equal(result.ok, false);
      assert.equal(result.status, status);
      assert.equal(refusing.requests.length, 1, String(status));
    } finally { await refusing.close(); }
  }
  const down = await server([{ status: 503 }]);
  try {
    const result = await sendReport(down.url, parseReport('success'), fast);
    assert.deepEqual([result.ok, result.status, result.attempts, down.requests.length], [false, 503, 3, 3]);
    assert.match(describeFailure(result), /temporarily unavailable \(503\) after 3 attempts/);
  } finally { await down.close(); }
});

test('redirects are reported, never followed', async () => {
  const elsewhere = await server();
  const api = await server([{ status: 302, headers: { Location: elsewhere.url } }]);
  try {
    const result = await sendReport(api.url, parseReport('success'), fast);
    assert.equal(result.ok, false);
    assert.equal(result.status, 302);
    assert.equal(elsewhere.requests.length, 0);
    assert.match(describeFailure(result), /redirect \(302\), which is not followed/);
  } finally { await api.close(); await elsewhere.close(); }
});

test('timeouts and unreachable hosts are retried and described without the URL', async () => {
  const silent = await server([{ hang: true }]);
  try {
    const result = await sendReport(silent.url, parseReport('success'), { ...fast, timeoutMs: 80, attempts: 2 });
    assert.deepEqual([result.ok, result.reason, result.attempts, silent.requests.length], [false, 'timeout', 2, 2]);
    assert.equal(describeFailure(result), 'Cronlark did not answer within the time limit (2 attempts).');
  } finally { await silent.close(); }
  const closed = await server();
  const url = closed.url;
  await closed.close();
  const result = await sendReport(url, parseReport('success'), { ...fast, attempts: 2 });
  assert.deepEqual([result.ok, result.reason, result.attempts], [false, 'network', 2]);
  const message = describeFailure(result);
  assert.match(message, /^Could not reach Cronlark(?: \([A-Z0-9_]+\))? after 2 attempts\.$/);
  assert(!message.includes(SECRET) && !message.includes('127.0.0.1'));
});

test('failure messages name the cause a person can fix', () => {
  assert.match(describeFailure({ status: 404, reason: 'status', attempts: 1 }), /404: the Heartbeat URL is unknown or no longer valid/);
  assert.match(describeFailure({ status: 429, reason: 'status', attempts: 1, quota: true }), /monthly heartbeat allowance is used up/);
  assert.match(describeFailure({ status: 429, reason: 'status', attempts: 1, quota: false }), /too many requests for this monitor/);
  assert.match(describeFailure({ status: 400, reason: 'status', attempts: 1 }), /invalid \(400\)/);
});

test('auto mode reports start with a fresh run ID and saves it for the end of the job', async () => {
  const api = await server();
  try {
    const run = io({ url: api.url });
    assert.equal(await main(run.api, fast), 0);
    const state = run.state();
    assert.equal(state.finish, 'true');
    assert.match(state.rid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(api.requests.map(request => request.url), [`${PATH}/start?rid=${state.rid}`]);
    assert.deepEqual(run.lines.slice(0, 2), [`::add-mask::${api.url}`, `::add-mask::${SECRET}`]);
    assert.deepEqual(run.lines.slice(2), ['Reported start to Cronlark.', 'The result will be reported to Cronlark when the job ends.']);
    assert.equal(run.output().report, 'start');
    noSecret(run.lines, api.url);
  } finally { await api.close(); }
});

test('the end of the job reports success, failure or cancellation with the same run ID', async () => {
  const rid = '0b9f1c1e-6f0a-4c3e-9d54-2f1a7c8e5b10';
  for (const [status, path, name] of [['success', '', 'success'], ['failure', '/fail', 'fail'], ['cancelled', '/fail', 'fail']]) {
    const api = await server();
    try {
      const run = io({ url: api.url, 'job-status': status }, { finish: 'true', rid });
      assert.equal(await post(run.api, fast), 0, status);
      assert.deepEqual(api.requests.map(request => request.url), [`${PATH}${path}?rid=${rid}`], status);
      assert(run.lines.includes(`Reported ${name} to Cronlark.`), status);
      assert.equal(run.lines.includes('The job was cancelled, which is reported as a failure.'), status === 'cancelled');
      noSecret(run.lines, api.url);
    } finally { await api.close(); }
  }
});

test('the end of the job never reports success when the job status is unknown', async () => {
  const api = await server();
  try {
    for (const status of ['', 'skipped', '${{ job.status }}']) {
      const run = io({ url: api.url, 'job-status': status }, { finish: 'true' });
      assert.equal(await post(run.api, fast), 1, status);
      assert(run.lines.some(line => line.startsWith('::error title=Cronlark heartbeat::The job status could not be read')), status);
    }
    assert.equal(api.requests.length, 0);
  } finally { await api.close(); }
});

test('the end of the job does nothing for a step that sent one explicit report', async () => {
  const api = await server();
  try {
    const run = io({ url: api.url, report: 'success' });
    assert.equal(await main(run.api, fast), 0);
    assert.deepEqual(run.state(), {});
    assert.deepEqual(run.output(), { report: 'success', 'event-id': '11111111-2222-3333-4444-555555555555' });
    const later = io({ url: api.url, 'job-status': 'failure' });
    assert.equal(await post(later.api, fast), 0);
    assert.deepEqual(later.lines, []);
    assert.deepEqual(api.requests.map(request => request.url), [PATH]);
  } finally { await api.close(); }
});

test('auto mode without start sends nothing until the job ends, and then no run ID', async () => {
  const api = await server();
  try {
    const run = io({ url: api.url, start: 'false' });
    assert.equal(await main(run.api, fast), 0);
    assert.deepEqual(run.state(), { finish: 'true' });
    assert.equal(api.requests.length, 0);
    const end = io({ url: api.url, 'job-status': 'success' }, run.state());
    assert.equal(await post(end.api, fast), 0);
    assert.deepEqual(api.requests.map(request => request.url), [PATH]);
  } finally { await api.close(); }
});

test('a start that cannot be delivered warns and lets the job continue', async () => {
  const api = await server([{ status: 404 }]);
  try {
    const run = io({ url: api.url });
    assert.equal(await main(run.api, fast), 0);
    assert.equal(run.state().finish, 'true');
    assert(run.lines.some(line => line.startsWith('::warning title=Cronlark heartbeat::The start report did not reach Cronlark. Cronlark returned 404')));
    noSecret(run.lines, api.url);
  } finally { await api.close(); }
});

test('a result that cannot be delivered fails the step unless fail-on-error is false', async () => {
  const api = await server([{ status: 404 }]);
  try {
    const strict = io({ url: api.url, report: 'success' });
    assert.equal(await main(strict.api, fast), 1);
    assert(strict.lines.some(line => line.startsWith('::error title=Cronlark heartbeat::The success report did not reach Cronlark.')));
    const lenient = io({ url: api.url, report: 'success', 'fail-on-error': 'false' });
    assert.equal(await main(lenient.api, fast), 0);
    assert(lenient.lines.some(line => line.startsWith('::warning title=Cronlark heartbeat::The success report did not reach Cronlark.')));
    noSecret([...strict.lines, ...lenient.lines], api.url);
  } finally { await api.close(); }
});

test('bad inputs stop the step with a message that never shows the URL', async () => {
  for (const inputs of [{ url: '' }, { url: `https://api.cronlark.com${PATH}/fail` }, { url: `https://api.cronlark.com${PATH}`, report: 'maybe' },
    { url: `https://api.cronlark.com${PATH}`, 'run-id': 'abc' }, { url: `https://api.cronlark.com${PATH}`, 'fail-on-error': 'yes' }, { url: `https://api.cronlark.com${PATH}`, start: 'no' }]) {
    const run = io(inputs);
    assert.equal(await main(run.api, { ...fast, fetchImpl: () => { throw new Error('must not send'); } }), 1, JSON.stringify(Object.keys(inputs)));
    assert.equal(run.lines.filter(line => line.startsWith('::error title=Cronlark heartbeat::')).length, 1);
    assert.deepEqual(run.state(), {});
    noSecret(run.lines, `https://api.cronlark.com${PATH}`);
  }
});

test('an unexpected error is reported by name only', async () => {
  const run = io({ url: `https://api.cronlark.com${PATH}`, report: 'success' });
  const leaky = () => { throw new TypeError(`cannot parse https://api.cronlark.com${PATH}`); };
  assert.equal(await main(run.api, { ...fast, attempts: 1, fetchImpl: leaky }), 1);
  noSecret(run.lines, `https://api.cronlark.com${PATH}`);
});

test('action.yml wires the entry files, runs the end step always and declares every input the code reads', () => {
  const yml = readFileSync(join(root, 'action.yml'), 'utf8');
  assert.match(yml, /\n {2}main: main\.js\n/);
  assert.match(yml, /\n {2}post: post\.js\n/);
  assert.match(yml, /\n {2}post-if: always\(\)\n/);
  const declared = [...yml.slice(yml.indexOf('\ninputs:'), yml.indexOf('\noutputs:')).matchAll(/\n {2}([a-z-]+):\n/g)].map(match => match[1]).sort();
  const source = readFileSync(join(root, 'src/run.js'), 'utf8');
  const read = [...new Set([...source.matchAll(/get(?:Input|Boolean)\('([a-z-]+)'/g)].map(match => match[1]))].sort();
  assert.deepEqual(declared, read);
  assert.match(yml, /\n {2}job-status:\n(?: {4}.*\n)*? {4}default: \$\{\{ job\.status \}\}\n/);
  const outputs = [...yml.slice(yml.indexOf('\noutputs:'), yml.indexOf('\nruns:')).matchAll(/\n {2}([a-z-]+):\n/g)].map(match => match[1]).sort();
  assert.deepEqual(outputs, ['event-id', 'report']);
});

test('the entry files run as a runner would start them and exit promptly', async () => {
  const api = await server([{ status: 200 }, { status: 404 }]);
  try {
    const run = io({ url: api.url });
    const exec = (file, extra) => new Promise(done => {
      const started = Date.now();
      execFile(process.execPath, [join(root, file)], { env: { ...process.env, ...run.env, ...extra } }, (error, stdout) => done({ code: error?.code ?? 0, stdout, ms: Date.now() - started }));
    });
    const first = await exec('main.js', {});
    assert.equal(first.code, 0);
    assert.match(first.stdout, /Reported start to Cronlark\./);
    const state = run.state();
    const second = await exec('post.js', { 'INPUT_JOB-STATUS': 'success', STATE_finish: state.finish, STATE_rid: state.rid });
    assert.equal(second.code, 1);
    assert.match(second.stdout, /::error title=Cronlark heartbeat::The success report did not reach Cronlark\. Cronlark returned 404/);
    assert.deepEqual(api.requests.map(request => request.url), [`${PATH}/start?rid=${state.rid}`, `${PATH}?rid=${state.rid}`]);
    assert(first.ms < 3_000 && second.ms < 3_000, `${first.ms} ms, ${second.ms} ms`);
    noSecret([...first.stdout.split('\n'), ...second.stdout.split('\n')], api.url);
  } finally { await api.close(); }
});
