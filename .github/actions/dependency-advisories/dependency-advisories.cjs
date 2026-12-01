'use strict';

// Keeps one open issue per advisory that the repository's open Dependabot
// alerts report, and closes the issues of advisories with no open alert left.

const alertsRoute = 'GET /repos/{owner}/{repo}/dependabot/alerts';
const markerPrefix = '<!-- dependency-advisory: ';
const markerSuffix = ' -->';
const labelColor = 'b60205';
const labelDescription = 'An open Dependabot alert; closes when every alert for it is fixed or dismissed';

// Writes that create something run once: a retry after a lost response would
// create it twice. The next scheduled run makes up for a failed one.
const once = { request: { retries: 0 } };

const text = (value) => (typeof value === 'string' ? value.trim() : '');

// One advisory in one package. Alerts for the same advisory in several
// manifests share it, and so share one issue.
const keyOf = (alert) => {
  const advisory = alert.security_advisory ?? {};
  const pkg = alert.dependency?.package ?? {};
  const id = text(advisory.ghsa_id);
  const name = text(pkg.name);
  if (!id || !name) {
    throw new Error(`Dependabot alert ${alert.number} has no advisory ID or package name.`);
  }
  return `${id} in ${text(pkg.ecosystem) || 'unknown'}/${name}`;
};

// The key sits inside an HTML comment, so it is percent-encoded and never
// holds "--" or ">", which would end the comment early.
const encodeKey = (key) => encodeURIComponent(key).replaceAll('--', '-%2D');

const markerOf = (key) => `${markerPrefix}${encodeKey(key)}${markerSuffix}`;

const markedKey = (body) => {
  const value = body ?? '';
  const start = value.lastIndexOf(markerPrefix);
  if (start === -1) {
    return null;
  }
  const end = value.indexOf(markerSuffix, start + markerPrefix.length);
  if (end === -1) {
    return null;
  }
  try {
    return decodeURIComponent(value.slice(start + markerPrefix.length, end));
  } catch {
    return null;
  }
};

const groupAlerts = (alerts) => {
  const groups = new Map();
  for (const alert of alerts) {
    const key = keyOf(alert);
    groups.set(key, [...(groups.get(key) ?? []), alert]);
  }
  for (const group of groups.values()) {
    group.sort((left, right) => left.number - right.number);
  }
  return groups;
};

const cell = (value) =>
  text(value)
    .replaceAll('|', String.raw`\|`)
    .replaceAll(/\s+/gu, ' ');
const code = (value) => `\`${text(value).replaceAll('`', "'")}\``;
const safeUrl = (url) => (/^https:\/\/\S+$/u.test(text(url)) ? text(url) : '');
const link = (label, url) => (safeUrl(url) ? `[${label}](${safeUrl(url)})` : label);
const distinct = (values) => [...new Set(values.map((value) => text(value)).filter(Boolean))];

const severities = ['low', 'medium', 'high', 'critical'];
const highest = (alerts) =>
  alerts
    .map((alert) => text(alert.security_advisory?.severity).toLowerCase())
    .toSorted((left, right) => severities.indexOf(right) - severities.indexOf(left))[0] ?? '';

const alertLine = (alert) => {
  const dependency = alert.dependency ?? {};
  const vulnerability = alert.security_vulnerability ?? {};
  const fixed = text(vulnerability.first_patched_version?.identifier);
  const parts = [
    link(`Alert ${alert.number}`, alert.html_url),
    code(dependency.manifest_path || 'unknown manifest'),
    text(dependency.scope),
    vulnerability.vulnerable_version_range ? `affected ${code(vulnerability.vulnerable_version_range)}` : '',
    fixed ? `fixed in ${code(fixed)}` : 'no fixed version yet',
  ].filter(Boolean);
  return `- ${parts.join(', ')}`;
};

const describe = (key, alerts) => {
  const [first] = alerts;
  const advisory = first.security_advisory ?? {};
  const pkg = first.dependency?.package ?? {};
  const aliases = distinct((advisory.identifiers ?? []).map((identifier) => identifier.value)).filter(
    (alias) => alias !== advisory.ghsa_id,
  );
  return {
    key,
    id: text(advisory.ghsa_id),
    summary: text(advisory.summary),
    severity: highest(alerts),
    ecosystem: text(pkg.ecosystem),
    name: text(pkg.name),
    aliases,
    alerts,
  };
};

const capitalized = (value) => (value ? `${value[0].toUpperCase()}${value.slice(1)}` : '');

const issueTitle = (found) =>
  `${found.severity ? `${capitalized(found.severity)}: ` : ''}${found.id} in ${found.name} (${found.ecosystem})`;

const issueBody = (found) =>
  [
    `Dependabot reports ${link(found.id, `https://github.com/advisories/${found.id}`)} in ${code(found.name)} (${cell(found.ecosystem)}).`,
    '',
    ...(found.summary ? [`> ${cell(found.summary)}`, ''] : []),
    '| | |',
    '| --- | --- |',
    `| Severity | ${cell(found.severity) || 'unknown'} |`,
    ...(found.aliases.length > 0
      ? [`| Also known as | ${found.aliases.map((alias) => cell(alias)).join(', ')} |`]
      : []),
    '',
    'Open alerts:',
    '',
    ...found.alerts.map((alert) => alertLine(alert)),
    '',
    'Merge the Dependabot fix PR if one opens, update the dependency yourself, or dismiss the alert with a reason. ' +
      'This issue closes on its own once no alert for this advisory is open.',
    '',
    markerOf(found.key),
  ].join('\n');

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

// Pull requests come back from the issues API too; only issues carry a marker.
const openIssues = async (github, context, label) => {
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    ...context.repo,
    state: 'open',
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

// The label must exist before an issue carries it: GitHub drops labels it
// cannot apply, and Slack filters on the label.
const ensureLabel = async (github, context, label) => {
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
      description: labelDescription,
      ...once,
    });
  }
};

const openIssue = async (github, context, { found, label }) => {
  const { data } = await github.rest.issues.create({
    ...context.repo,
    title: issueTitle(found),
    body: issueBody(found),
    labels: [label],
    ...once,
  });
  if (!(data.labels ?? []).some((applied) => (typeof applied === 'string' ? applied : applied.name) === label)) {
    throw new Error(`Issue #${data.number} was opened without the ${label} label.`);
  }
  return data;
};

// Keeps the title and body current as the severity changes or alerts in other
// manifests open or close.
const refreshIssues = async (github, context, { found, issues }) => {
  const title = issueTitle(found);
  const body = issueBody(found);
  for (const issue of issues.filter((open) => open.title !== title || open.body !== body)) {
    await github.rest.issues.update({ ...context.repo, issue_number: issue.number, title, body });
  }
};

const closeIssue = async (github, context, issue) => {
  await github.rest.issues.createComment({
    ...context.repo,
    issue_number: issue.number,
    body: 'Dependabot has no open alert for this advisory any more: each one was fixed or dismissed. Closing.',
    ...once,
  });
  await github.rest.issues.update({
    ...context.repo,
    issue_number: issue.number,
    state: 'closed',
    state_reason: 'completed',
  });
};

const sync = async ({ github, context, core }) => {
  const label = text(process.env.LABEL);
  if (!label) {
    throw new Error('The label input is empty.');
  }
  const advisories = groupAlerts(await openAlerts(github, context));
  const existing = await openIssues(github, context, label);
  if (advisories.size > 0) {
    await ensureLabel(github, context, label);
  }
  const opened = [];
  const closed = [];
  for (const [key, alerts] of advisories) {
    const found = describe(key, alerts);
    const issues = existing.get(key);
    if (issues) {
      await refreshIssues(github, context, { found, issues });
    } else {
      opened.push(await openIssue(github, context, { found, label }));
    }
  }
  for (const [key, issues] of existing) {
    if (!advisories.has(key)) {
      for (const issue of issues) {
        await closeIssue(github, context, issue);
        closed.push(issue);
      }
    }
  }
  core.info(
    `${advisories.size} advisories have open alerts; opened ${opened.length} issues and closed ${closed.length}.`,
  );
  core.setOutput('opened', opened.map((issue) => issue.number).join(' '));
  core.setOutput('closed', closed.map((issue) => issue.number).join(' '));
};

module.exports = { issueBody, issueTitle, keyOf, markedKey, markerOf, sync };
