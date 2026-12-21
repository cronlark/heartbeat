# Cronlark Heartbeat

Report a GitHub Actions job to a [Cronlark](https://cronlark.com/) monitor, so you get an alert when a scheduled workflow fails, hangs or doesn't run at all.

A failed workflow sends a notification, but one that never runs sends nothing. GitHub can delay scheduled runs, and in public repositories it disables scheduled workflows after 60 days without repository activity. A heartbeat catches both: Cronlark expects a report on your schedule and alerts you when it is late.

## Quick start

```yaml
name: Nightly backup
on:
  schedule:
    - cron: '17 2 * * *'
jobs:
  backup:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - name: Report to Cronlark
        uses: cronlark/heartbeat@v1
        with:
          url: ${{ secrets.CRONLARK_HEARTBEAT_URL }}
      - uses: actions/checkout@v5
      - run: ./backup.sh
```

That one step does two things:

1. It reports **start** when it runs.
2. When the job ends, it reports **success** if the job succeeded, or **fail** if it failed, was cancelled or ran past `timeout-minutes`.

Put it first in the job. If an earlier step fails, this one never runs and nothing is reported; Cronlark then alerts when the heartbeat is overdue.

## Before you use it

1. Create a monitor in [Cronlark](https://cronlark.com/). The Free plan needs no card.
2. Give the monitor the workflow's cron expression in UTC, and a grace period that covers queue delays, such as 30 minutes. The [cron expression checker](https://cronlark.com/cron-expression/) shows the next run times.
3. In the repository, open **Settings**, then **Secrets and variables**, then **Actions**, and add a secret named `CRONLARK_HEARTBEAT_URL` with the monitor's full Heartbeat URL.

The [GitHub Actions guide](https://cronlark.com/docs/github-actions/) explains the schedule and timeout settings in more detail.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `url` | required | The monitor's Heartbeat URL. Pass it from a secret. It is never printed. |
| `report` | `auto` | `auto` reports start now and the job's result when the job ends. `success`, `start`, `fail` or an exit code from `0` to `255` sends that one report now. A job status (`success`, `failure`, `cancelled`) is accepted too. |
| `start` | `true` | In `auto` mode, whether to report start. See [Long jobs](#long-jobs). |
| `run-id` | none | A UUID that ties a start report to its finish. `auto` mode creates one for the job. Set it only when you send the reports in separate steps and runs can overlap. |
| `fail-on-error` | `true` | Whether the step fails when a result cannot be delivered. A start report that cannot be delivered only warns. |

Leave the `job-status` input unset. It is how the end-of-job step learns the job's result.

## Outputs

| Output | What it holds |
| --- | --- |
| `report` | The report the step sent: `start`, `success` or `fail`. |
| `event-id` | Cronlark's ID for the accepted report, when the step sent a result. |

## Long jobs

A start report starts a timer in Cronlark: if no result arrives before the monitor's grace period ends, Cronlark alerts you that the run hung. So the grace period also limits how long a started run may take.

If the job can run longer than the grace period, either lengthen the grace period or report only the result:

```yaml
      - name: Report to Cronlark
        uses: cronlark/heartbeat@v1
        with:
          url: ${{ secrets.CRONLARK_HEARTBEAT_URL }}
          start: false
```

## Send one report yourself

Set `report` to send a single report where you place the step. This reports the job's result from a step at the end:

```yaml
      - run: ./backup.sh
      - name: Report to Cronlark
        if: always()
        uses: cronlark/heartbeat@v1
        with:
          url: ${{ secrets.CRONLARK_HEARTBEAT_URL }}
          report: ${{ job.status }}
```

`if: always()` matters: without it the step is skipped when the job has failed or was cancelled.

To report a script's exit code, pass it as the report. `0` is success and `1` to `255` are failures:

```yaml
      - id: backup
        run: |
          ./backup.sh && code=0 || code=$?
          echo "code=$code" >> "$GITHUB_OUTPUT"
      - name: Report to Cronlark
        uses: cronlark/heartbeat@v1
        with:
          url: ${{ secrets.CRONLARK_HEARTBEAT_URL }}
          report: ${{ steps.backup.outputs.code }}
```

## What it sends

- One `GET` request per report to the Heartbeat URL: the URL itself for success, `/start`, `/fail` or `/<exit code>`. In `auto` mode both reports carry the same `rid` run ID.
- No request body, and nothing about your repository, workflow or logs. The only header it adds is a `User-Agent` naming this action.
- A request times out after 10 seconds. A network error, a timeout or a temporary server error (500, 502, 503, 504) is tried up to three times. A refusal such as 404 is not retried.
- Redirects are not followed, so the secret part of the URL is never sent to another address.
- The URL must use `https://`. Plain `http://` is accepted only for `localhost`, for testing.

Every accepted report counts toward your plan's monthly heartbeat allowance, including starts. `auto` mode with start sends two reports per run.

## Keeping the URL secret

Anyone with the Heartbeat URL can report for that monitor. The action masks the URL and its secret part in the log before it does anything else, and its messages never include the URL or the response body. Keep the URL in a secret, not in the workflow file.

Workflows started from forks don't receive repository secrets. Run the heartbeat only on the scheduled workflow, or the step fails because `url` is empty.

## When something goes wrong

| Message | What to check |
| --- | --- |
| `Cronlark returned 404` | The secret must hold the monitor's full, current Heartbeat URL. A rotated URL stops working. |
| `Input "url" is empty` | The secret's name, and whether the run came from a fork. |
| `Could not reach Cronlark` or `did not answer` | The runner's network access to `api.cronlark.com`. Self-hosted runners may need an allow rule. |
| `the monthly heartbeat allowance is used up` | The plan's allowance on the [pricing page](https://cronlark.com/pricing/). |

If the runner is lost before the job ends, no result can be sent. With start reported, Cronlark alerts when the grace period ends; without it, when the next heartbeat is overdue.

## Requirements

Runs on GitHub-hosted and self-hosted runners that support `node24` actions. It has no dependencies and no build step: the code in this repository is the code that runs.

## Versions

Use `cronlark/heartbeat@v1` to get fixes within version 1, or pin a full commit SHA if your policy requires it. Changes that would break existing workflows get a new major version.

## License

[MIT](LICENSE)
