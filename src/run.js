'use strict';

const { randomUUID } = require('node:crypto');
const { appendFileSync } = require('node:fs');
const {
  InputError, getInput, getBoolean, parseReport, parseHeartbeatUrl, parseRunId, maskCommands, escapeData, sendReport, describeFailure,
} = require('./heartbeat');

/** The few runner features the action needs: log lines, annotations, saved state and outputs. */
function createIo(env = process.env, write = line => process.stdout.write(`${line}\n`)) {
  const append = (file, name, value) => { if (file) appendFileSync(file, `${name}=${value}\n`, 'utf8'); };
  return {
    env,
    write,
    info: message => write(message),
    warning: message => write(`::warning title=Cronlark heartbeat::${escapeData(message)}`),
    error: message => write(`::error title=Cronlark heartbeat::${escapeData(message)}`),
    saveState: (name, value) => append(env.GITHUB_STATE, name, value),
    getState: name => (env[`STATE_${name}`] ?? '').trim(),
    setOutput: (name, value) => append(env.GITHUB_OUTPUT, name, value),
  };
}

function conclude(io, report, result, failOnError) {
  if (result.ok) {
    io.info(`Reported ${report.name} to Cronlark.`);
    io.setOutput('report', report.name);
    if (result.eventId) io.setOutput('event-id', result.eventId);
    return 0;
  }
  const message = `The ${report.name} report did not reach Cronlark. ${describeFailure(result)}`;
  // A missing start must never stop the job it announces.
  if (report.name === 'start' || !failOnError) { io.warning(message); return 0; }
  io.error(message);
  return 1;
}

/** Runs `step` with the URL masked first, and turns every problem into one safe log line. */
async function guarded(io, step) {
  const rawUrl = getInput('url', io.env);
  for (const command of maskCommands(rawUrl)) io.write(command);
  let failOnError = true;
  try {
    failOnError = getBoolean('fail-on-error', true, io.env);
    return await step(parseHeartbeatUrl(rawUrl), failOnError);
  } catch (error) {
    // Only our own messages are printed. They never contain the URL.
    const message = error instanceof InputError ? error.message : `Unexpected ${error?.name ?? 'error'} while reporting to Cronlark.`;
    if (failOnError) { io.error(message); return 1; }
    io.warning(message);
    return 0;
  }
}

/** The step itself: send the chosen report, or in auto mode report start and arrange the finish. */
function main(io = createIo(), options = {}) {
  return guarded(io, async (url, failOnError) => {
    const choice = getInput('report', io.env).toLowerCase() || 'auto';
    const givenRunId = parseRunId(getInput('run-id', io.env));
    if (choice !== 'auto') {
      const report = parseReport(choice);
      return conclude(io, report, await sendReport(url, report, { ...options, rid: givenRunId }), failOnError);
    }
    const start = getBoolean('start', true, io.env);
    // One run ID ties this job's start to its finish, so overlapping runs are told apart.
    const rid = givenRunId ?? (start ? randomUUID() : undefined);
    io.saveState('finish', 'true');
    if (rid) io.saveState('rid', rid);
    if (!start) { io.info('The result will be reported to Cronlark when the job ends.'); return 0; }
    const report = parseReport('start');
    const code = conclude(io, report, await sendReport(url, report, { ...options, rid }), failOnError);
    io.info('The result will be reported to Cronlark when the job ends.');
    return code;
  });
}

/** Runs when the job ends, whatever its outcome, and only if the step ran in auto mode. */
function post(io = createIo(), options = {}) {
  if (io.getState('finish') !== 'true') return Promise.resolve(0);
  return guarded(io, async (url, failOnError) => {
    const status = getInput('job-status', io.env).toLowerCase();
    if (!['success', 'failure', 'cancelled'].includes(status)) {
      // Never guess success. With no report, Cronlark alerts once the heartbeat is overdue.
      const message = 'The job status could not be read, so no result was reported to Cronlark.';
      if (failOnError) { io.error(message); return 1; }
      io.warning(message);
      return 0;
    }
    const report = parseReport(status);
    if (status === 'cancelled') io.info('The job was cancelled, which is reported as a failure.');
    return conclude(io, report, await sendReport(url, report, { ...options, rid: parseRunId(io.getState('rid')) }), failOnError);
  });
}

module.exports = { createIo, main, post };
