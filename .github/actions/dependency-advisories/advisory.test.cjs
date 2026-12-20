'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { issueBody, issueTitle, keyOf, markedKey, markerOf } = require('./advisory.cjs');

const alert = (number, overrides = {}) => ({
  number,
  html_url: `https://github.com/Kong/volcano-sdk-js/security/dependabot/${number}`,
  dependency: {
    package: { ecosystem: 'npm', name: 'cross-spawn' },
    manifest_path: 'pnpm-lock.yaml',
    scope: 'development',
    ...overrides.dependency,
  },
  security_advisory: {
    ghsa_id: 'GHSA-ghv9-86vm-4v8m',
    summary: 'Command injection | in spawn',
    severity: 'high',
    identifiers: [
      { type: 'GHSA', value: 'GHSA-ghv9-86vm-4v8m' },
      { type: 'CVE', value: 'CVE-2026-1234' },
    ],
    ...overrides.security_advisory,
  },
  security_vulnerability: {
    vulnerable_version_range: '< 7.0.5',
    first_patched_version: { identifier: '7.0.5' },
    ...overrides.security_vulnerability,
  },
});
const spawnKey = 'GHSA-ghv9-86vm-4v8m in npm/cross-spawn';
const spawnFound = {
  key: spawnKey,
  id: 'GHSA-ghv9-86vm-4v8m',
  summary: 'Command injection | in spawn',
  severity: 'high',
  ecosystem: 'npm',
  name: 'cross-spawn',
  aliases: ['CVE-2026-1234'],
  alerts: [alert(3)],
};

test('an alert without an advisory ID or package fails the run', () => {
  assert.throws(() => keyOf(alert(7, { security_advisory: { ghsa_id: '' } })), /alert 7/u);
});

test('the marker survives keys that would end an HTML comment', () => {
  const key = 'GHSA-xxxx in npm/a--b>c%d';
  const marker = markerOf(key);
  assert.doesNotMatch(marker.slice(4, -3), /--|>/u);
  assert.equal(markedKey(`Body.\n\n${marker}`), key);
  assert.equal(markedKey('Body without a marker.'), null);
});

test('the body escapes table cells, links the alerts, and notes a missing fix', () => {
  const unfixed = alert(8, { security_vulnerability: { first_patched_version: null } });
  const found = { ...spawnFound, severity: 'critical', alerts: [alert(3), unfixed] };
  const body = issueBody(found);
  assert.match(body, /^> `Command injection \| in spawn`$/mu);
  const scoped = issueBody({ ...found, summary: 'Prototype pollution in @scope/pkg' });
  assert.match(scoped, /^> `Prototype pollution in @scope\/pkg`$/mu);
  assert.match(body, /fall below the minimum severity\./u);
  assert.match(body, /\| Also known as \| CVE-2026-1234 \|/u);
  assert.match(body, /\[Alert 3\]\(https:\/\/github\.com\/Kong\/volcano-sdk-js\/security\/dependabot\/3\)/u);
  assert.match(body, /fixed in `7\.0\.5`/u);
  assert.match(body, /Alert 8.*no fixed version yet/u);
  assert.ok(body.endsWith(markerOf(spawnKey)));
  assert.doesNotMatch(
    issueBody({ ...found, alerts: [{ ...alert(3), html_url: 'javascript:alert(1)' }] }),
    /javascript:/u,
  );
  assert.equal(issueTitle({ ...found, severity: '' }), 'GHSA-ghv9-86vm-4v8m in cross-spawn (npm)');
});
