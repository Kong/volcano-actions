'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { issueBody, issueTitle, keyOf, markedKey, markerOf } = require('./advisory.cjs');
const { sync } = require('./dependency-advisories.cjs');

const label = 'volcano-dependency-advisory';
const context = { repo: { owner: 'Kong', repo: 'volcano-sdk-js' } };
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
const withSeverity = (number, severity) => alert(number, { security_advisory: { severity } });
const spawnKey = 'GHSA-ghv9-86vm-4v8m in npm/cross-spawn';
const issue = (number, key, extra = {}) => ({
  number,
  state: 'open',
  labels: [{ name: label }],
  body: key === undefined ? 'Opened by hand.' : `Text.\n\n${markerOf(key)}`,
  ...extra,
});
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

const httpError = (status, message) => Object.assign(new Error(message), { status });

// Records every write the sync makes, given the open alerts and labelled issues.
const fakeGithub = ({ alerts = [], issues = [], labelExists = true, alertsError, dropLabel = false } = {}) => {
  const calls = [];
  let next = 100;
  const listForRepo = () => assert.fail('list issues through paginate');
  const write = (name) => (params) => {
    calls.push([name, params]);
    next += 1;
    const labels = dropLabel ? [] : (params.labels ?? []).map((applied) => ({ name: applied }));
    return Promise.resolve({ data: { number: next, labels } });
  };
  return {
    calls,
    paginate: (route, params) => {
      if (route === listForRepo) {
        assert.equal(params.labels, label);
        assert.equal(params.state, 'all');
        return Promise.resolve(issues);
      }
      assert.equal(route, 'GET /repos/{owner}/{repo}/dependabot/alerts');
      assert.equal(params.state, 'open');
      return alertsError ? Promise.reject(alertsError) : Promise.resolve(alerts);
    },
    rest: {
      issues: {
        listForRepo,
        getLabel: () => (labelExists ? Promise.resolve({ data: {} }) : Promise.reject(httpError(404, 'Not Found'))),
        createLabel: write('createLabel'),
        create: write('create'),
        createComment: write('comment'),
        update: write('update'),
        removeLabel: write('removeLabel'),
      },
    },
  };
};

const fakeCore = () => {
  const outputs = {};
  return { outputs, info: () => {}, setOutput: (name, value) => (outputs[name] = value) };
};

const setInputs = (t, minimum = 'high') => {
  process.env.LABEL = label;
  process.env.MIN_SEVERITY = minimum;
  t.after(() => {
    delete process.env.LABEL;
    delete process.env.MIN_SEVERITY;
  });
};

const run = async (t, options, minimum) => {
  setInputs(t, minimum);
  const github = fakeGithub(options);
  const core = fakeCore();
  await sync({ github, context, core });
  return { calls: github.calls, outputs: core.outputs };
};

const steps = (calls) => calls.map(([name, params]) => [name, params.issue_number ?? null]);

test('opens one labelled issue per advisory at or above the minimum severity', async (t) => {
  const { calls, outputs } = await run(t, { alerts: [alert(3)] });
  assert.equal(calls.length, 1);
  const [name, params] = calls[0];
  assert.equal(name, 'create');
  assert.equal(params.title, 'High: GHSA-ghv9-86vm-4v8m in cross-spawn (npm)');
  assert.deepEqual(params.labels, [label]);
  assert.equal(markedKey(params.body), spawnKey);
  assert.equal(outputs.opened, '101');
  assert.equal(outputs.closed, '');
});

test('opens no issue below the minimum severity or without a severity', async (t) => {
  const unrated = alert(4, {
    dependency: { package: { ecosystem: 'npm', name: 'left-pad' } },
    security_advisory: { severity: '' },
  });
  assert.deepEqual((await run(t, { alerts: [withSeverity(3, 'medium'), unrated] })).calls, []);
  assert.deepEqual((await run(t, { alerts: [alert(3)] }, 'critical')).calls, []);
  assert.deepEqual(steps((await run(t, { alerts: [withSeverity(3, 'low')] }, 'low')).calls), [['create', null]]);
});

test('an advisory qualifies by its most severe open alert', async (t) => {
  const other = alert(9, {
    dependency: { manifest_path: 'examples/app/package-lock.json' },
    security_advisory: { severity: 'critical' },
  });
  const { calls } = await run(t, { alerts: [withSeverity(3, 'low'), other] });
  assert.deepEqual(steps(calls), [['create', null]]);
  assert.match(calls[0][1].title, /^Critical: /u);
  assert.ok(calls[0][1].body.indexOf('Alert 3') < calls[0][1].body.indexOf('Alert 9'));
});

test('a min-severity outside the known levels fails before any issue changes', async (t) => {
  setInputs(t, 'urgent');
  const github = fakeGithub({ issues: [issue(5, spawnKey)] });
  await assert.rejects(sync({ github, context, core: fakeCore() }), /min-severity input must be one of/u);
  assert.deepEqual(github.calls, []);
});

test('creates the label before the first issue when it is missing', async (t) => {
  const { calls } = await run(t, { alerts: [alert(3)], labelExists: false });
  assert.deepEqual(
    calls.map(([name]) => name),
    ['createLabel', 'create'],
  );
  assert.equal(calls[0][1].name, label);
  assert.match(calls[0][1].description, /high severity or above/u);
});

test('fails when GitHub opens the issue without the label', async (t) => {
  await assert.rejects(
    run(t, { alerts: [alert(3)], dropLabel: true }),
    /without the volcano-dependency-advisory label/u,
  );
});

test('keeps advisories apart by package and ecosystem', async (t) => {
  const pypi = alert(4, { dependency: { package: { ecosystem: 'pip', name: 'cross-spawn' } } });
  const { calls } = await run(t, { alerts: [alert(3), pypi] });
  assert.deepEqual(
    calls.map(([, params]) => markedKey(params.body)),
    [spawnKey, 'GHSA-ghv9-86vm-4v8m in pip/cross-spawn'],
  );
});

test('leaves a current issue alone and refreshes a stale title or body', async (t) => {
  const current = { title: issueTitle(spawnFound), body: issueBody(spawnFound) };
  assert.deepEqual((await run(t, { alerts: [alert(3)], issues: [issue(5, spawnKey, current)] })).calls, []);
  const stale = await run(t, { alerts: [alert(3)], issues: [issue(5, spawnKey, { title: current.title })] });
  assert.deepEqual(steps(stale.calls), [['update', 5]]);
  assert.equal(stale.calls[0][1].body, current.body);
  assert.equal(stale.calls[0][1].state, undefined);
  const critical = await run(t, { alerts: [withSeverity(3, 'critical')], issues: [issue(5, spawnKey, current)] });
  assert.equal(critical.calls[0][1].title, 'Critical: GHSA-ghv9-86vm-4v8m in cross-spawn (npm)');
});

test('closes, then unlabels, every issue of an advisory with no open alert', async (t) => {
  const { calls, outputs } = await run(t, { issues: [issue(5, spawnKey), issue(6, spawnKey)] });
  assert.deepEqual(steps(calls), [
    ['comment', 5],
    ['update', 5],
    ['removeLabel', 5],
    ['comment', 6],
    ['update', 6],
    ['removeLabel', 6],
  ]);
  assert.match(calls[0][1].body, /fixed or dismissed\. Closing\.$/u);
  assert.equal(calls[1][1].state, 'closed');
  assert.equal(calls[1][1].state_reason, 'completed');
  assert.equal(calls[2][1].name, label);
  assert.equal(outputs.closed, '5 6');
});

test('closes the issue of an advisory whose open alerts fell below the minimum', async (t) => {
  const { calls } = await run(t, { alerts: [withSeverity(3, 'medium')], issues: [issue(5, spawnKey)] });
  assert.deepEqual(steps(calls), [
    ['comment', 5],
    ['update', 5],
    ['removeLabel', 5],
  ]);
  assert.match(calls[0][1].body, /now below high severity/u);
});

test('a hand-closed issue holds off a new one while its advisory qualifies', async (t) => {
  const closed = issue(5, spawnKey, { state: 'closed' });
  assert.deepEqual((await run(t, { alerts: [alert(3)], issues: [closed] })).calls, []);
});

test('a hand-closed issue loses its label once its advisory stops qualifying', async (t) => {
  const closed = issue(5, spawnKey, { state: 'closed' });
  assert.deepEqual(steps((await run(t, { issues: [closed] })).calls), [['removeLabel', 5]]);
  const downgraded = await run(t, { alerts: [withSeverity(3, 'low')], issues: [closed] });
  assert.deepEqual(steps(downgraded.calls), [['removeLabel', 5]]);
});

test('a label someone already removed does not fail the cleanup', async (t) => {
  setInputs(t);
  const github = fakeGithub({ issues: [issue(5, spawnKey)] });
  github.rest.issues.removeLabel = () => Promise.reject(httpError(404, 'Label does not exist'));
  await sync({ github, context, core: fakeCore() });
  assert.deepEqual(steps(github.calls), [
    ['comment', 5],
    ['update', 5],
  ]);
});

test('writes that create something are never retried', async (t) => {
  const { calls } = await run(t, {
    alerts: [alert(3)],
    issues: [issue(5, 'GHSA-gone in npm/left-pad')],
    labelExists: false,
  });
  const creates = calls.filter(([name]) => ['createLabel', 'create', 'comment'].includes(name));
  assert.equal(creates.length, 3);
  for (const [, params] of creates) {
    assert.deepEqual(params.request, { retries: 0 });
  }
});

test('never touches labelled issues or pull requests without a marker', async (t) => {
  const { calls } = await run(t, { issues: [issue(5), issue(6, spawnKey, { pull_request: {} })] });
  assert.deepEqual(calls, []);
});

test('changes no issue when Dependabot alerts cannot be listed', async (t) => {
  setInputs(t);
  const github = fakeGithub({
    alertsError: httpError(403, 'Dependabot alerts are disabled for this repository.'),
    issues: [issue(5, spawnKey)],
  });
  await assert.rejects(sync({ github, context, core: fakeCore() }), /HTTP 403.*vulnerability-alerts: read/u);
  assert.deepEqual(github.calls, []);
});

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
  assert.match(body, /Command injection \\\| in spawn/u);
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
