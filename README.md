# volcano-actions

Shared GitHub Actions and reusable workflows for Volcano repositories. The
`guided-review` and `pr-review` skills that the AI review mentions live in
[`Kong/volcano-conventions`](https://github.com/Kong/volcano-conventions).

## AI review

`.github/workflows/ai-review.yml` reviews each push to a same-repository pull
request and reports one `ai-review/verdict` commit status on the reviewed
head. P0-P2 findings fail it, except a P2 the author deferred, which goes to
a person. A human collaborator with write or admin
access, including the PR author, can accept one head with the
`ai-review-override` label. This includes fork PRs, which the AI review does
not run on. The label is removed after processing. Each new commit needs its
own override. Volcano repositories call it instead of keeping their own copy,
so a fix lands once. When a push replaces the head under review, the run
reviewing the new head cancels the older head's review, whose verdict nobody
would read.

The review does not run on draft PRs, so push work in progress to a draft.
Since a PR was last marked ready for review, reopened, or opened, the review
counts its failing rounds in a row: a completed review of a new head that finds
P0-P2 problems adds one, and a passing review resets the count, since the
review converged. A re-run of the same head or a review that did not complete
adds none. When three rounds in a row fail, the review is not converging: it
moves the PR back to draft and comments asking the author, by name unless a bot
opened the PR, to re-assess the approach: split the PR, simplify the design,
rethink the approach, or push back on findings they think are wrong. The
comment tells a coding agent working on the PR to stop fixing, summarize the
findings for the author, and wait for their decision. Marking the PR ready for
review starts a new set. Moving the PR to draft takes the optional `hand-off`
job in the caller stub below. If the PR cannot be moved to draft, the comment
says the review goes on and asks the author to convert it, once per set; a
later round that does move it says so. The
summary comment says which failing round each review is, and its marker
records the count.

### Reviewers

In `ai-review.yml`, the `claude` and `opus` jobs run Claude Sonnet 5.5 and
Claude Opus 5.5. The review policy and output schema ship with the action as
`.github/actions/ai-review/policy.md` and `schema.json`.

- The action's `prepare` step builds the inputs in a checkout of the base
  branch: the diff, commit messages, and description; the comments the
  author and the repository's collaborators left on the PR and on its lines,
  with the review's own inline findings; the previous verdict; a checkout of the head without its `AGENTS.md`, `CLAUDE.md`, `.claude/`, and
  `.mcp.json` files; the base's instruction files that govern the changed
  paths; and the reviewer candidates. Its outputs give the reviewer the policy,
  with the caller's `focus` applied, and the schema, along with a copy without
  `maxLength` for providers whose structured outputs reject it.
- Each job adds only what its provider needs: how it reads files and returns
  its verdict, and its own hardening. Claude reads the checkouts with no shell.
  No reviewer job holds a write token. The verdict job posts the comments.

The verdict and its summary combine the reviews that completed. Either
reviewer can ask for human review. The summary comment names no model.

- A P0-P2 finding fails the verdict, unless it is a P2 the author deferred
  (see below).
- The comment groups findings with similar titles or nearby lines in the
  same file into one problem at the highest severity reported. Each finding
  on a line, except a deferred P2, gets an inline comment naming its model.
- Each round sees how people answered the last one. A P2 finding the PR
  author defers to named follow-up work, or declines with a concrete reason,
  in the description or a comment, is listed for a person to decide instead
  of failing the verdict again, unless the code has since made it worse. P0
  and P1 findings still fail. Such a verdict passes only once the summary
  comment records the deferral, which the human review reads back.
- When one review fails or its output is unreadable, the verdict uses the
  completed review and reports the missing coverage. When neither completes,
  the verdict is an error and the head waits for a person.

To add a reviewer whose findings should affect the verdict, change the
workflow and the cost tables:

1. Add a job to `ai-review.yml` like `claude`. It requires its credential,
   refuses bots outside `allowed_bots` (start leaves bots to the reviewers),
   checks out the base, runs the action with `step: prepare`, and then runs
   the provider with prepare's `policy` and `schema` (or
   `schema-without-max-length`) and its own prompt lines. Its outputs are
   `reviewer`, the name the run log uses; `model`, the model its inline
   comments name; and `candidates`, from prepare. It writes its structured
   output to `ai-review-<job ID>.json` in an artifact named
   `ai-review-<job ID>`. Download each required review's artifact into the
   verdict job's output directory.
   A job output would reach publish through an environment variable, which holds at
   most 128 KiB. It ends, like them, with the action's `step: usage` and the
   upload of `ai-review-usage-<job ID>`, which the cost job downloads.
2. List the job in the `needs` of the `verdict` and `cost` jobs; the cost job
   prices only the reviewers it needs.
3. Add its credential to the workflow's secrets, with `required: false`, and
   to the caller stubs below.
4. Extend `.github/actions/ai-review/reviewer-jobs.test.cjs` to cover the
   new job's credential check, permissions, bot allowlist, and unique artifacts.
5. Add its `model` to `.github/actions/ai-review/prices.cjs`; a test fails
   while any reviewer's model has no price. If its CLI writes a session log
   unlike Claude Code's, add a reader for it to `usage.cjs`.

### Compare Sonnet and Opus

Claude Opus 5.5 runs beside Claude Sonnet 5.5 on every eligible head.
Callers using `@main` receive the comparison when this workflow lands on
`main`. Callers using a workflow commit pick it up when they update their pin.

Both jobs use the same policy, schema, and reasoning effort. Both feed the
verdict and human review status. The caller's automatic move-to-draft step
waits for the whole workflow.

Open **Run log** from the PR's review summary and look for **Opus-only
findings** on the workflow run summary. It flags problems the grouping rules
associate only with Opus, shows which block the verdict, and shows whether
Sonnet alone would have passed the findings gate. The comparison needs both
completed reviews and matching input digests, since intervening edits or
comments can change what each model sees.

After at least a week, use the latest matched run for each PR and check the
flagged findings against its diff. Download the full reviews for a comparison
of rationale, severity, and human review requests with
`gh run download RUN_ID --name ai-review-claude --name ai-review-opus`.
Compare the model costs separately when recorded.

### Human review

It also reports `ai-review/human`, which says whether the head still needs a
person's review. It waits for one when:

- A reviewer judges the change risky: one that cannot be undone, moves a trust
  boundary (including a new third-party dependency, or CI or review
  configuration that gains access or weakens a check), breaks a contract
  others rely on, changes billing or pricing, does something its description
  does not explain, or could not be reviewed closely. No kind of file needs a
  person by itself; simple, low-risk changes pass whatever they touch.
- The author deferred a P2 finding.
- The change touches a path the repository lists in `human_review_paths`.
- Someone adds the `needs-human-review` label.
- The verdict was overridden, or the PR comes from a fork.

It passes when none applies, or once a collaborator with write access other
than the author approves. Like the repositories' required approvals today, an
approval carries across later pushes, except past a P2 the author deferred:
then only an approval of that commit given after GitHub recorded the summary
that reported the deferral counts. A re-run of the commit keeps that time
unless it defers a problem the last review did not, naming each finding in it
by title and line. Changes requested by a collaborator with write access hold
it until they approve or their review is dismissed.
The summary comment lists each reason as a question for the person to decide,
and what the reviews could not check, such as behavior only running the code
shows. When the reviews found nothing blocking, each read the whole change
closely, and each that asked for a person gave its own reasons, the comment
says the code needs no second review for bugs, and the marker that ends it
records `cleared`. It never says so for a deferred finding, a path in
`human_review_paths`, or a PR labeled `needs-human-review` when the review
publishes. The
`guided-review` skill reads the marker, the labels, and `ai-review/human`, so a
label added later still counts. It walks the reviewer through those decisions,
runs `pr-review` only when the code is not cleared, and posts their answers,
once they confirm, as their review of that commit.
Requiring this status instead of an approval lets a PR merge on the AI review
alone when nothing needs a person.

If no review completes, for example during an outage of every provider, the
verdict is an error and the head needs a human review. An approval of that
exact commit by a collaborator with write access other than the author stands
in for the review and passes both statuses; an approval of an earlier commit
does not, since nobody read the new one. A verdict with findings still takes a
fix or the override label. A run whose `start` job fails reviews nothing and
publishes no verdict, so the head waits for a re-run.

When it waits, the review requests one collaborator by name: the first
reviewer's pick among the people with write access and recent commits to the
changed files, falling back to whoever has the most, unless someone was
already requested by name or has reviewed. When an approval no longer counts
because of a deferral, it asks that approver again instead. A team request, such as from
CODEOWNERS, does not count, so a repository that opts in can drop a catch-all
CODEOWNERS line.

### Setup

To add it to a repository:

1. Make the `ANTHROPIC_CI_API_KEY` secret available to the repository's Actions
   as an organization or repository secret. The stubs below pass it to the
   Claude reviewer.

   Existing caller workflows can still pass the deprecated `codex_access_token`
   field while they migrate to these stubs.

2. Protect `main` and require the `ai-review/verdict` status on it, with
   GitHub Actions as the expected source. Otherwise anyone with write access
   can satisfy it by posting a status with their own token.
3. Create the `ai-review-override` label with the description:
   "Accept this head's AI review (write access, PR author included)".
   Create the `needs-human-review` label with the description:
   "Hold this PR for a human review, whatever the AI review decides".
4. Add `.github/workflows/ai-review.yml`:

   ```yaml
   name: AI Review

   on:
     pull_request_target:
       branches: [main]
       types: [opened, synchronize, reopened, ready_for_review]

   permissions: {}

   jobs:
     ai-review:
       uses: Kong/volcano-actions/.github/workflows/ai-review.yml@main
       with:
         hand_off: true
       permissions:
         actions: write
         contents: read
         pull-requests: write
         statuses: write
       secrets:
         anthropic_api_key: ${{ secrets.ANTHROPIC_CI_API_KEY }}
     hand-off:
       needs: ai-review
       if: ${{ !cancelled() && needs.ai-review.outputs.hand-off == 'true' }}
       uses: Kong/volcano-actions/.github/workflows/ai-review-hand-off.yml@main
       permissions:
         contents: write
         pull-requests: write
         statuses: read
   ```

   The `hand-off` job is optional. It moves a PR whose review has failed three
   rounds in a row back to draft. GitHub converts a PR to draft only for a
   token with `contents: write`, so only this job gets one; it never checks
   out the PR and runs nothing but that step. Without it, and without
   `hand_off: true`, the review still asks the author to re-assess, but it
   cannot move the PR to draft and keeps reviewing each push. The job runs
   even when a reviewer job failed, since the other reviewers' verdict
   stands; only a cancelled run skips it. The retarget stub below does not
   hand off, so a third failing round reached by retargeting the PR only asks
   the author to re-assess.

   And `.github/workflows/ai-review-retarget-override.yml`:

   ```yaml
   name: AI Review (retarget and override)

   on:
     pull_request_target:
       branches: [main]
       types: [edited, labeled]

   permissions: {}

   jobs:
     retarget-or-override:
       if: github.event.changes.base || github.event.label.name == 'ai-review-override'
       uses: Kong/volcano-actions/.github/workflows/ai-review.yml@main
       permissions:
         actions: write
         contents: read
         pull-requests: write
         statuses: write
       secrets:
         anthropic_api_key: ${{ secrets.ANTHROPIC_CI_API_KEY }}
   ```

   Every title, body, or label edit fires `edited` or `labeled`. The PR page
   shows only the newest run of each check, so in the first workflow those
   runs, with every job skipped, would hide the review. Keep the two
   workflows' names and job IDs distinct.

   Grant every permission shown; a called workflow cannot raise them.
   `actions: write` lets the review cancel its runs for heads the PR has
   moved past. Do not add `concurrency`: the called workflow sets its own
   group, and a matching caller group deadlocks it. Both workflows share that
   group, so a retarget still cancels a review of the old base.

   For `ai-review/human` to follow reviews and the `needs-human-review`
   label, add `.github/workflows/ai-review-approvals.yml`:

   ```yaml
   name: AI Review (approvals)

   on:
     pull_request_review:
       types: [submitted, dismissed]

   permissions: {}

   jobs:
     # A review runs the PR's own copy of this workflow, so it only finishes;
     # AI Review (human gate) then runs from the default branch.
     reviewed:
       runs-on: ubuntu-latest
       timeout-minutes: 5
       steps:
         - run: echo "AI Review (human gate) re-sets ai-review/human."
   ```

   And `.github/workflows/ai-review-human.yml`:

   ```yaml
   name: AI Review (human gate)

   on:
     workflow_run:
       workflows: [AI Review (approvals)]
       types: [completed]
     pull_request_target:
       branches: [main]
       types: [labeled, unlabeled]

   permissions: {}

   jobs:
     human-gate:
       if: github.event_name == 'workflow_run' || github.event.label.name == 'needs-human-review'
       uses: Kong/volcano-actions/.github/workflows/ai-review-human.yml@main
       permissions:
         contents: read
         pull-requests: write
         statuses: write
   ```

   A review event runs the PR's own copy of its workflow, so the first does
   nothing; `workflow_run` runs the second from the default branch, where the
   PR cannot change it. Keep the first workflow's name as the second lists it.

5. If the repository uses a merge queue, add
   `.github/workflows/ai-review-merge-queue.yml`, so merge-group commits
   pass the required statuses:

   ```yaml
   name: AI Review (merge queue)

   on:
     merge_group:
       branches: [main]
       types: [checks_requested]

   permissions: {}

   jobs:
     pass:
       uses: Kong/volcano-actions/.github/workflows/ai-review-merge-queue.yml@main
       permissions:
         statuses: write
   ```

6. To merge on the AI review alone when nothing needs a person, first watch
   the summary comments' **Human review** lines for a while with approvals
   still required. Then, in the ruleset for `main`, require the
   `ai-review/human` status with GitHub Actions as the expected source, and
   set required approvals to 0.

The status guards against mistakes, not against collaborators with write
access, who can already post a status through a workflow on their own branch
or edit the summary comment it reads.

The reviewers read the repository's base-branch `AGENTS.md` and `CLAUDE.md`,
so keep repository rules there. MCP servers in the repository's `.mcp.json`
do not run in the review. For review emphasis those files do not cover,
or for other bots, pass inputs. Pass the same ones in both `ai-review.yml`
and `ai-review-retarget-override.yml`, since a retarget reviews the PR again,
except `hand_off`, which only the stub with the `hand-off` job sets:

```yaml
jobs:
  ai-review:
    # uses, permissions, and secrets as above
    with:
      hand_off: true
      focus: |
        - Accessibility regressions in rendered components
      human_review_paths: |
        **/migrations/**
        infra/prod/**
      allowed_bots: dependabot[bot],renovate[bot]
```

`human_review_paths` takes one glob per line, matched against paths from the
repository root: `*` stays within a directory, `**/` spans any number of them,
and lines starting with `#` are comments.

### Cost

Each reviewer job records the tokens its review used, by model, however the
review ended, and a `cost` job prices them once the verdict is out, including
for rounds a newer push cancelled. In a private repository it keeps one PR
comment with the running cost of the PR's AI reviews, finished and cancelled
rounds apart. A reviewer on a plan with no per-token bill is priced at its
tokens' API list price.

To also send each review's tokens and cost to an OpenTelemetry collector,
pass its OTLP/HTTP base URL and, from a secret, its request headers. Pass
them in both `ai-review.yml` and `ai-review-retarget-override.yml`:

```yaml
jobs:
  ai-review:
    # uses and permissions as above
    with:
      otlp_endpoint: https://ingress.example.com
    secrets:
      anthropic_api_key: ${{ secrets.ANTHROPIC_CI_API_KEY }}
      otlp_headers: ${{ secrets.AI_REVIEW_OTLP_HEADERS }}
```

The collector gets metrics under `service.name=gha-ai-review` and one log
record per reviewer that names the PR, the run, and PR metadata.

A public repository's PR comments, run logs, and artifacts are public. There
the review posts no cost comment and logs no dollar figures, and records usage
only when it has a collector to send it to. The usage artifacts hold token
counts, from which the cost can be worked out, so they are kept for one day.

### Changing the review

Callers using `@main` receive workflow changes when they merge here. Callers
pinned to a workflow SHA need a reference update. The workflows pin the
composite action to a full commit SHA, so action changes, including the
policy and schema that ship with it, do not roll out until every reference to
it in `ai-review.yml`, `ai-review-human.yml`, and `ai-review-hand-off.yml` is
updated.

For action changes, merge the implementation first. In a separate PR, update
the workflows' action pins to the resulting commit on `main`, using the squash
commit when applicable. Never pin an unmerged PR commit: CI fetches `main`'s
history to test the pinned action, and checks its severities against its own
schema. Before pushing, run:

```sh
npm test
```

## Dependency advisories

`.github/actions/dependency-advisories` turns a repository's open Dependabot
alerts into GitHub issues that a Slack channel can follow. Dependabot alerts on
every advisory GitHub has reviewed for a dependency in the repository's
dependency graph, in any ecosystem it supports. Its fix pull requests carry the
same labels as routine version updates, and an advisory with no fixed version
gets no pull request at all, so the issues are the signal that something needs
attention.

- Each issue covers one advisory in one package, keyed by its GHSA ID, the
  package's ecosystem, and its name. Alerts for that advisory in several
  manifests share the issue, which lists each one with its affected range and
  fixed version.
- Only urgent advisories get an issue: those whose most severe open alert is
  at `min-severity` or above, `high` by default. An advisory with no severity
  never does. The action opens an issue, labelled `volcano-dependency-advisory`,
  for each such advisory without one, and keeps open issues' titles and bodies
  current as the severity or the alerts change.
- Issues clean themselves up. When an advisory's alerts are all fixed or
  dismissed, or its open alerts fall below `min-severity`, the action comments
  with the reason, closes the issue, and then removes the label. Slack posts the
  close, since the label is still on when it closes.
- A person can close an issue while its advisory is still urgent, for example
  after deciding to wait for a fix; the action opens no new issue for it. Once
  the advisory stops qualifying, the action removes the label from that issue,
  so if it comes back it gets a fresh one. To accept an advisory for good,
  dismiss its Dependabot alerts with a reason instead.
- Issues the action did not open have no key marker, so it leaves them alone.
  It creates the label when missing. If the alerts cannot be listed, such as
  when Dependabot alerts are off or the token lacks access, the step fails
  before any issue changes.

To use it, enable Dependabot alerts on the repository (and, for fix pull
requests, Dependabot security updates):

```sh
gh api -X PUT repos/<owner>/<repo>/vulnerability-alerts
gh api -X PUT repos/<owner>/<repo>/automated-security-fixes
```

Then run the action daily in a job whose `GITHUB_TOKEN` can read the
alerts and write issues. On github.com, the `vulnerability-alerts: read`
permission lets `GITHUB_TOKEN` list Dependabot alerts; elsewhere, pass a GitHub
App or fine-grained token with Dependabot alerts read and issues write through
the `token` input. Each run both opens and cleans up issues, so cleanup
happens on the next run after a fix. Keep one run at a time, so two runs never
open the same issue:

```yaml
name: Dependency advisories

on:
  schedule:
    - cron: '0 13 * * *'
  workflow_dispatch:

permissions: {}

jobs:
  advisories:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    concurrency:
      group: dependency-advisories
      cancel-in-progress: false
    permissions:
      issues: write
      vulnerability-alerts: read
    steps:
      - uses: Kong/volcano-actions/.github/actions/dependency-advisories@<commit on main>
        with:
          min-severity: high # the default; low, medium, high, or critical
```

A channel with the [GitHub app for Slack](https://github.com/integrations/slack)
can follow every repository's issues with one subscription:
`/github subscribe <owner> issues +label:"volcano-dependency-advisory"`. Then
run `/github unsubscribe <owner> pulls commits releases deployments`, since
commits, releases, and deployments ignore the label filter. The channel gets a
message when an issue opens or closes.
