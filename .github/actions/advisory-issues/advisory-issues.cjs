'use strict';

// Keeps one open issue per dependency advisory a scheduled audit reports, and
// closes the issues of advisories it no longer reports.

const fs = require('node:fs');

const markerPrefix = '<!-- dependency-advisory: ';
const markerSuffix = ' -->';

const fail = (message) => {
  throw new Error(`Advisory report: ${message}`);
};

const requiredText = (entry, field, index) => {
  const value = entry[field];
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`entry ${index} needs a non-empty string ${field}.`);
  }
  return value.trim();
};

const optionalText = (entry, field, index) => {
  const value = entry[field];
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value !== 'string') {
    fail(`entry ${index} has a ${field} that is not a string.`);
  }
  return value.trim();
};

const textList = (entry, field, index) => {
  const value = entry[field] ?? [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    fail(`entry ${index} has a ${field} that is not a list of strings.`);
  }
  return value.map((item) => item.trim()).filter((item) => item !== '');
};

// The key ends up inside an HTML comment, so it must stay on one line and
// cannot close the comment early.
const checkedKey = (entry, index) => {
  const key = requiredText(entry, 'key', index);
  if (/[\r\n]/u.test(key) || key.includes('--')) {
    fail(`entry ${index} has a key with a line break or "--".`);
  }
  return key;
};

const advisory = (value, index) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`entry ${index} is not an object.`);
  }
  return {
    key: checkedKey(value, index),
    id: requiredText(value, 'id', index),
    package: requiredText(value, 'package', index),
    aliases: textList(value, 'aliases', index),
    versions: textList(value, 'versions', index),
    severity: optionalText(value, 'severity', index),
    title: optionalText(value, 'title', index),
    url: optionalText(value, 'url', index),
  };
};

const union = (left, right) => [...new Set([...left, ...right])];

// Entries that share a key describe one advisory, such as one package locked
// at two versions, so they merge into one issue.
const merge = (known, next) => ({
  ...known,
  aliases: union(known.aliases, next.aliases),
  versions: union(known.versions, next.versions),
  severity: known.severity || next.severity,
  title: known.title || next.title,
  url: known.url || next.url,
});

// Reads the report a full audit writes. A missing or malformed report throws
// before any issue changes, so an audit that crashed never closes issues.
const readReport = (file) => {
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    fail(`cannot read ${file}: ${error.message}`);
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail(`${file} is not JSON: ${error.message}`);
  }
  if (!Array.isArray(parsed)) {
    fail(`${file} is not a JSON array.`);
  }
  const advisories = new Map();
  for (const [index, value] of parsed.entries()) {
    const next = advisory(value, index);
    const known = advisories.get(next.key);
    advisories.set(next.key, known ? merge(known, next) : next);
  }
  return advisories;
};

const markerOf = (key) => `${markerPrefix}${key}${markerSuffix}`;

const keyOf = (body) => {
  const text = body ?? '';
  const start = text.lastIndexOf(markerPrefix);
  if (start === -1) {
    return null;
  }
  const end = text.indexOf(markerSuffix, start + markerPrefix.length);
  return end === -1 ? null : text.slice(start + markerPrefix.length, end);
};

const cell = (text) => text.replaceAll('|', String.raw`\|`).replaceAll(/\s+/gu, ' ');
const code = (text) => `\`${text.replaceAll('`', "'")}\``;
const safeUrl = (url) => (/^https:\/\/\S+$/u.test(url) ? url : '');

const advisoryCell = (found) => {
  const url = safeUrl(found.url);
  const title = cell(found.title || found.id);
  return url ? `[${title}](${url})` : title;
};

const detailRows = (found) =>
  [
    ['Package', code(found.package)],
    ['Versions', found.versions.map((version) => code(version)).join(', ')],
    ['Severity', cell(found.severity)],
    ['Advisory', advisoryCell(found)],
    [
      'Also known as',
      found.aliases
        .filter((alias) => alias !== found.id)
        .map((alias) => cell(alias))
        .join(', '),
    ],
  ].filter(([, value]) => value !== '');

const issueTitle = (found) => `Dependency advisory ${found.id} in ${found.package}`;

const issueBody = (found, runUrl) =>
  [
    `The scheduled dependency audit reports ${cell(found.id)} in ${code(found.package)}.`,
    '',
    '| | |',
    '| --- | --- |',
    ...detailRows(found).map(([name, value]) => `| ${name} | ${value} |`),
    '',
    'Upgrade or replace the dependency, or approve the advisory as the quality policy describes. ' +
      'This issue closes on its own once the audit no longer reports the advisory.',
    '',
    `Reported by [this audit run](${runUrl}).`,
    '',
    markerOf(found.key),
  ].join('\n');

const runUrlOf = (context) =>
  `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`;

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
    const key = issue.pull_request ? null : keyOf(issue.body);
    if (key !== null) {
      byKey.set(key, [...(byKey.get(key) ?? []), issue]);
    }
  }
  return byKey;
};

const openIssue = async (github, context, { found, label, runUrl }) => {
  const { data } = await github.rest.issues.create({
    ...context.repo,
    title: issueTitle(found),
    body: issueBody(found, runUrl),
    labels: [label],
  });
  return data;
};

const closeIssue = async (github, context, { issue, runUrl }) => {
  await github.rest.issues.createComment({
    ...context.repo,
    issue_number: issue.number,
    body: `[This audit run](${runUrl}) no longer reports this advisory, so the issue is closed.`,
  });
  await github.rest.issues.update({
    ...context.repo,
    issue_number: issue.number,
    state: 'closed',
    state_reason: 'completed',
  });
};

const sync = async ({ github, context, core }) => {
  const label = (process.env.LABEL ?? '').trim() || fail('the label input is empty.');
  const advisories = readReport(process.env.REPORT ?? '');
  const existing = await openIssues(github, context, label);
  const runUrl = runUrlOf(context);
  const opened = [];
  const closed = [];
  for (const [key, found] of advisories) {
    if (!existing.has(key)) {
      opened.push(await openIssue(github, context, { found, label, runUrl }));
    }
  }
  for (const [key, issues] of existing) {
    if (!advisories.has(key)) {
      for (const issue of issues) {
        await closeIssue(github, context, { issue, runUrl });
        closed.push(issue);
      }
    }
  }
  core.info(`${advisories.size} advisories reported; opened ${opened.length} issues and closed ${closed.length}.`);
  core.setOutput('opened', opened.map((issue) => issue.number).join(' '));
  core.setOutput('closed', closed.map((issue) => issue.number).join(' '));
};

module.exports = { issueBody, issueTitle, keyOf, markerOf, readReport, sync };
