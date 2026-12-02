'use strict';

// Groups Dependabot alerts into advisories and writes the issue each one
// gets: its key, marker, title and body.

const markerPrefix = '<!-- dependency-advisory: ';
const markerSuffix = ' -->';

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

// An advisory with no severity never meets a minimum.
const meetsMinimum = (found, minimum) =>
  severities.includes(found.severity) && severities.indexOf(found.severity) >= severities.indexOf(minimum);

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
    // A code span keeps names such as @scope/pkg from rendering as mentions.
    ...(found.summary ? [`> ${code(found.summary.replaceAll(/\s+/gu, ' '))}`, ''] : []),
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
      'This issue closes on its own once every alert for this advisory is fixed or dismissed, ' +
      'or its open alerts fall below the minimum severity.',
    '',
    markerOf(found.key),
  ].join('\n');

module.exports = {
  describe,
  groupAlerts,
  meetsMinimum,
  issueBody,
  issueTitle,
  keyOf,
  markedKey,
  markerOf,
  severities,
  text,
};
