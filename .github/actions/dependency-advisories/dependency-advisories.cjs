'use strict';

// Keeps one open issue per advisory whose open Dependabot alerts reach the
// minimum severity, and closes each issue once its advisory no longer does.

const {
  describe,
  groupAlerts,
  issueBody,
  issueTitle,
  markedKey,
  meetsMinimum,
  severities,
  text,
} = require('./advisory.cjs');

const alertsRoute = 'GET /repos/{owner}/{repo}/dependabot/alerts';
const labelColor = 'b60205';

// Writes that create something run once: a retry after a lost response would
// create it twice. The next scheduled run makes up for a failed one.
const once = { request: { retries: 0 } };

const readConfig = () => {
  const label = text(process.env.LABEL);
  const minimum = text(process.env.MIN_SEVERITY).toLowerCase();
  if (!label) {
    throw new Error('The label input is empty.');
  }
  if (!severities.includes(minimum)) {
    throw new Error(`The min-severity input must be one of ${severities.join(', ')}.`);
  }
  return { label, minimum };
};

// Listing alerts fails before any issue changes, so a token or settings
// problem never closes issues.
const openAlerts = async (github, context) => {
  try {
    return await github.paginate(alertsRoute, { ...context.repo, state: 'open', per_page: 100 });
  } catch (error) {
    throw new Error(
      `Cannot list Dependabot alerts (HTTP ${error.status ?? 'error'}): ${error.message}. ` +
        'Enable Dependabot alerts on the repository and give the job `vulnerability-alerts: read`, ' +
        'or pass a token that can read Dependabot alerts through the `token` input.',
      { cause: error },
    );
  }
};

// Every labelled issue, open or closed, by key. Pull requests come back from
// the issues API too; only issues carry a marker. A closed issue keeps the
// label only when a person closed it, since the sync removes the label from
// the issues it closes.
const labelledIssues = async (github, context, label) => {
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    ...context.repo,
    state: 'all',
    labels: label,
    per_page: 100,
  });
  const byKey = new Map();
  for (const issue of issues) {
    const key = issue.pull_request ? null : markedKey(issue.body);
    if (key !== null) {
      byKey.set(key, [...(byKey.get(key) ?? []), issue]);
    }
  }
  return byKey;
};

// GitHub rejects label descriptions over 100 characters.
const labelDescription = (minimum) =>
  `A Dependabot advisory at ${minimum} severity or above; closes when fixed, dismissed, or downgraded`;

// The label must exist before an issue carries it: GitHub drops labels it
// cannot apply, and Slack filters on it.
const ensureLabel = async (github, context, { label, minimum }) => {
  try {
    await github.rest.issues.getLabel({ ...context.repo, name: label });
  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
    await github.rest.issues.createLabel({
      ...context.repo,
      name: label,
      color: labelColor,
      description: labelDescription(minimum),
      ...once,
    });
  }
};

const labelNames = (issue) =>
  (issue.labels ?? []).map((applied) => (typeof applied === 'string' ? applied : applied.name));

const openIssue = async (github, context, { found, label }) => {
  const { data } = await github.rest.issues.create({
    ...context.repo,
    title: issueTitle(found),
    body: issueBody(found),
    labels: [label],
    ...once,
  });
  if (!labelNames(data).includes(label)) {
    throw new Error(`Issue #${data.number} was opened without the ${label} label.`);
  }
  return data;
};

// Keeps the title and body current as the severity changes or alerts in other
// manifests open or close. GitHub sends no Slack message for an edit.
const refreshIssue = async (github, context, { found, issue }) => {
  const title = issueTitle(found);
  const body = issueBody(found);
  if (issue.title !== title || issue.body !== body) {
    await github.rest.issues.update({ ...context.repo, issue_number: issue.number, title, body });
  }
};

const removeLabel = async (github, context, { issue, label }) => {
  try {
    await github.rest.issues.removeLabel({ ...context.repo, issue_number: issue.number, name: label });
  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
  }
};

const closingReason = (alerts, minimum) =>
  alerts
    ? `Its open Dependabot alerts are now below ${minimum} severity.`
    : 'Dependabot has no open alert for this advisory any more: each one was fixed or dismissed.';

// Closes with the label still on, so Slack posts the close, then removes it,
// so the next run tells this close apart from one a person made.
const closeIssue = async (github, context, { issue, reason, label }) => {
  await github.rest.issues.createComment({
    ...context.repo,
    issue_number: issue.number,
    body: `${reason} Closing.`,
    ...once,
  });
  await github.rest.issues.update({
    ...context.repo,
    issue_number: issue.number,
    state: 'closed',
    state_reason: 'completed',
  });
  await removeLabel(github, context, { issue, label });
};

const syncAdvisory = async (github, context, { key, alerts, issues, config, outcome }) => {
  const found = alerts ? describe(key, alerts) : null;
  const qualifies = found !== null && meetsMinimum(found, config.minimum);
  const open = issues.filter((issue) => issue.state === 'open');
  const closedByHand = issues.filter((issue) => issue.state !== 'open');
  if (qualifies) {
    for (const issue of open) {
      await refreshIssue(github, context, { found, issue });
    }
    if (open.length === 0 && closedByHand.length === 0) {
      outcome.opened.push(await openIssue(github, context, { found, label: config.label }));
    }
    return;
  }
  for (const issue of open) {
    await closeIssue(github, context, { issue, reason: closingReason(alerts, config.minimum), label: config.label });
    outcome.closed.push(issue);
  }
  for (const issue of closedByHand) {
    await removeLabel(github, context, { issue, label: config.label });
  }
};

const sync = async ({ github, context, core }) => {
  const config = readConfig();
  const advisories = groupAlerts(await openAlerts(github, context));
  const existing = await labelledIssues(github, context, config.label);
  const qualifying = [...advisories].filter(([key, alerts]) => meetsMinimum(describe(key, alerts), config.minimum));
  if (qualifying.some(([key]) => !existing.has(key))) {
    await ensureLabel(github, context, config);
  }
  const outcome = { opened: [], closed: [] };
  for (const key of new Set([...advisories.keys(), ...existing.keys()])) {
    await syncAdvisory(github, context, {
      key,
      alerts: advisories.get(key),
      issues: existing.get(key) ?? [],
      config,
      outcome,
    });
  }
  core.info(
    `${qualifying.length} of ${advisories.size} advisories with open alerts are at ${config.minimum} severity or above; ` +
      `opened ${outcome.opened.length} issues and closed ${outcome.closed.length}.`,
  );
  core.setOutput('opened', outcome.opened.map((issue) => issue.number).join(' '));
  core.setOutput('closed', outcome.closed.map((issue) => issue.number).join(' '));
};

module.exports = { labelDescription, sync };
