'use strict';

// Everything the action does, with no dependencies: read inputs, build the report URL and send it.
// The Heartbeat URL is a secret. Nothing here prints it, a part of it, or a response body.

const USER_AGENT = 'cronlark-heartbeat-action/1 (+https://cronlark.com/docs/github-actions/)';
const RETRY_STATUSES = new Set([500, 502, 503, 504]);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class InputError extends Error {}

/** Same lookup the official toolkit uses: `fail-on-error` arrives as `INPUT_FAIL-ON-ERROR`. */
function getInput(name, env = process.env) {
  return (env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] ?? '').trim();
}

function getBoolean(name, fallback, env = process.env) {
  const value = getInput(name, env).toLowerCase();
  if (value === '') return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new InputError(`Input "${name}" must be true or false.`);
}

/**
 * What to send. `success`, `start` and `fail` are Cronlark's reports; `failure` and `cancelled`
 * are accepted so `${{ job.status }}` can be passed straight in; 0 to 255 is an exit status.
 */
function parseReport(value) {
  const report = String(value ?? '').trim().toLowerCase();
  if (report === 'success') return { name: 'success', suffix: '' };
  if (report === 'start') return { name: 'start', suffix: '/start' };
  if (report === 'fail' || report === 'failure' || report === 'cancelled') return { name: 'fail', suffix: '/fail' };
  if (/^\d{1,3}$/.test(report) && Number(report) <= 255) {
    const code = Number(report);
    return { name: code === 0 ? 'success' : 'fail', suffix: `/${code}` };
  }
  throw new InputError('Input "report" must be auto, success, start, fail, a job status (success, failure, cancelled) or an exit code from 0 to 255.');
}

/** Returns the URL without a trailing slash, or throws a message that never contains the value. */
function parseHeartbeatUrl(value) {
  const raw = String(value ?? '').trim();
  if (raw === '') throw new InputError('Input "url" is empty. Store the monitor\'s Heartbeat URL as a secret and pass it as `url`. Secrets are not available to workflows started from forks.');
  let url;
  try { url = new URL(raw); } catch { throw new InputError('Input "url" is not a valid URL. Pass the monitor\'s full Heartbeat URL.'); }
  const local = LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new InputError('Input "url" must start with https://.');
  if (url.username !== '' || url.password !== '') throw new InputError('Input "url" must not contain a user name or password.');
  if (url.search !== '' || url.hash !== '') throw new InputError('Input "url" must not contain a query or fragment. Pass the Heartbeat URL as it is shown for the monitor.');
  const path = url.pathname.replace(/\/+$/, '');
  // /v1/heartbeat/<monitor>/<secret> has four segments; a fifth is a report somebody pasted along.
  if (/^\/v1\/heartbeat\/[^/]+\/[^/]+\/.+$/.test(path))
    throw new InputError('Input "url" must be the Heartbeat URL without /start, /fail or an exit code. Choose the report with the `report` input.');
  return `${url.origin}${path}`;
}

function parseRunId(value) {
  const rid = String(value ?? '').trim();
  if (rid === '') return undefined;
  if (!RUN_ID.test(rid)) throw new InputError('Input "run-id" must be a UUID, such as 0b9f1c1e-6f0a-4c3e-9d54-2f1a7c8e5b10.');
  return rid.toLowerCase();
}

const escapeData = value => String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** Workflow commands that hide the URL and its secret part from every later log line. */
function maskCommands(value) {
  const raw = String(value ?? '').trim();
  if (raw === '') return [];
  const commands = raw.split(/\r?\n/).filter(line => line.trim() !== '').map(line => `::add-mask::${escapeData(line.trim())}`);
  const secret = raw.replace(/[/?#]+$/, '').split('/').pop();
  if (secret && secret !== raw && secret.length >= 8 && !/\s/.test(secret)) commands.push(`::add-mask::${escapeData(secret)}`);
  return commands;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Sends one report and returns what happened. Retries only when the report cannot have been
 * refused: a network error, a timeout or a temporary server error. Redirects are not followed,
 * so the secret path is never sent to another address.
 */
async function sendReport(baseUrl, report, options = {}) {
  const { rid, attempts = 3, timeoutMs = 10_000, backoffMs = [1_000, 3_000], fetchImpl = fetch, sleep = delay } = options;
  const target = `${baseUrl}${report.suffix}${rid ? `?rid=${rid}` : ''}`;
  let last = { ok: false, attempts: 0, reason: 'network' };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await sleep(backoffMs[Math.min(attempt - 2, backoffMs.length - 1)]);
    try {
      const response = await fetchImpl(target, {
        method: 'GET', redirect: 'manual', cache: 'no-store',
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status >= 200 && response.status < 300) {
        let body = {};
        try { body = await response.json(); } catch { /* An acknowledgement without JSON is still an acknowledgement. */ }
        const text = value => typeof value === 'string' && /^[\w.:+-]{1,64}$/.test(value) ? value : '';
        return { ok: true, attempts: attempt, status: response.status, eventId: text(body?.event_id), acceptedAt: text(body?.accepted_at) };
      }
      try { await response.body?.cancel(); } catch { /* Nothing to release. */ }
      last = { ok: false, attempts: attempt, status: response.status, reason: 'status', quota: response.headers.get('Heartbeat-Rejection') === 'monthly-quota' };
      if (!RETRY_STATUSES.has(response.status)) return last;
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const code = typeof error?.cause?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.cause.code) ? error.cause.code : '';
      last = { ok: false, attempts: attempt, reason: timedOut ? 'timeout' : 'network', code };
    }
  }
  return last;
}

/** One sentence a person can act on. Built from the status only, never from the URL or the response body. */
function describeFailure(result) {
  const tries = result.attempts === 1 ? '1 attempt' : `${result.attempts} attempts`;
  if (result.reason === 'timeout') return `Cronlark did not answer within the time limit (${tries}).`;
  if (result.reason === 'network') return `Could not reach Cronlark${result.code ? ` (${result.code})` : ''} after ${tries}.`;
  const status = result.status;
  if (status >= 300 && status < 400) return `The Heartbeat URL answered with a redirect (${status}), which is not followed. Check that the secret holds the monitor's Heartbeat URL exactly as shown.`;
  if (status === 404) return 'Cronlark returned 404: the Heartbeat URL is unknown or no longer valid. Check that the secret holds the monitor\'s full, current Heartbeat URL. A rotated URL stops working.';
  if (status === 400) return 'Cronlark rejected the report as invalid (400). Check the `report` and `run-id` inputs.';
  if (status === 429 && result.quota) return 'Cronlark rejected the report (429): the monthly heartbeat allowance is used up.';
  if (status === 429) return 'Cronlark rejected the report (429): too many requests for this monitor. Report less often.';
  if (status >= 500) return `Cronlark was temporarily unavailable (${status}) after ${tries}.`;
  return `Cronlark rejected the report (${status}).`;
}

module.exports = { InputError, getInput, getBoolean, parseReport, parseHeartbeatUrl, parseRunId, maskCommands, escapeData, sendReport, describeFailure, USER_AGENT };
