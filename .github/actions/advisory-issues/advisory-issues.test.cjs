'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { issueBody, keyOf, markerOf, readReport, sync } = require('./advisory-issues.cjs');

const runUrl = 'https://github.com/Kong/volcano-sdk-js/actions/runs/7';
const context = {
  serverUrl: 'https://github.com',
  repo: { owner: 'Kong', repo: 'volcano-sdk-js' },
  runId: 7,
};
const spawn = {
  key: 'GHSA-ghv9-86vm-4v8m in cross-spawn',
  id: 'GHSA-ghv9-86vm-4v8m',
  aliases: ['CVE-2026-1234'],
  package: 'cross-spawn',
  versions: ['7.0.3'],
  severity: 'high',
  title: 'Command injection | in spawn',
  url: 'https://github.com/advisories/GHSA-ghv9-86vm-4v8m',
};

const writeReport = (t, value) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'advisory-issues-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'report.json');
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
};

const issue = (number, key, extra = {}) => ({
  number,
  body: key === undefined ? 'Manual.' : `Text.\n\n${markerOf(key)}`,
  ...extra,
});

// Records every write the sync makes against a fixed list of open issues.
const fakeGithub = (open) => {
  const calls = [];
  let next = 100;
  const record = (name) => (params) => {
    calls.push([name, params]);
    next += 1;
    return Promise.resolve({ data: { number: next } });
  };
  return {
    calls,
    paginate: (method, params) => {
      calls.push(['list', params]);
      return Promise.resolve(open);
    },
    rest: {
      issues: {
        listForRepo: () => assert.fail('list through paginate'),
        create: record('create'),
        createComment: record('comment'),
        update: record('update'),
      },
    },
  };
};

const fakeCore = () => {
  const outputs = {};
  return { outputs, info: () => {}, setOutput: (name, value) => (outputs[name] = value) };
};

const run = async (t, report, open) => {
  process.env.REPORT = writeReport(t, report);
  process.env.LABEL = 'dependency-advisory';
  t.after(() => {
    delete process.env.REPORT;
    delete process.env.LABEL;
  });
  const github = fakeGithub(open);
  const core = fakeCore();
  await sync({ github, context, core });
  return { calls: github.calls.filter(([name]) => name !== 'list'), outputs: core.outputs };
};

test('opens one labelled issue per new advisory', async (t) => {
  const { calls, outputs } = await run(t, [spawn], []);
  assert.equal(calls.length, 1);
  const [name, params] = calls[0];
  assert.equal(name, 'create');
  assert.equal(params.title, 'Dependency advisory GHSA-ghv9-86vm-4v8m in cross-spawn');
  assert.deepEqual(params.labels, ['dependency-advisory']);
  assert.equal(keyOf(params.body), spawn.key);
  assert.equal(outputs.opened, '101');
  assert.equal(outputs.closed, '');
});

test('leaves an advisory that already has an open issue alone', async (t) => {
  const { calls } = await run(t, [spawn], [issue(5, spawn.key)]);
  assert.deepEqual(calls, []);
});

test('comments on and closes the issue of an advisory no longer reported', async (t) => {
  const { calls, outputs } = await run(t, [], [issue(5, spawn.key)]);
  assert.deepEqual(
    calls.map(([name, params]) => [name, params.issue_number]),
    [
      ['comment', 5],
      ['update', 5],
    ],
  );
  assert.match(calls[0][1].body, /no longer reports/u);
  assert.equal(calls[1][1].state, 'closed');
  assert.equal(calls[1][1].state_reason, 'completed');
  assert.equal(outputs.closed, '5');
});

test('never closes labelled issues or pull requests without a marker', async (t) => {
  const { calls } = await run(t, [], [issue(5), issue(6, spawn.key, { pull_request: {} })]);
  assert.deepEqual(calls, []);
});

test('merges entries that share a key into one issue', async (t) => {
  const other = { ...spawn, versions: ['6.0.5'], aliases: [], title: '', url: '' };
  const { calls } = await run(t, [spawn, other], []);
  assert.equal(calls.length, 1);
  assert.match(calls[0][1].body, /`7\.0\.3`, `6\.0\.5`/u);
});

test('changes no issue when the report is missing or malformed', async (t) => {
  const cases = ['', '{}', '[{"key":"a","id":"b"}]', '[{"key":"a -- b","id":"b","package":"c"}]', 'not json'];
  for (const report of cases) {
    const github = fakeGithub([issue(5, spawn.key)]);
    process.env.REPORT = writeReport(t, report);
    process.env.LABEL = 'dependency-advisory';
    await assert.rejects(sync({ github, context, core: fakeCore() }), /Advisory report/u);
    assert.deepEqual(github.calls, []);
  }
  process.env.REPORT = path.join(os.tmpdir(), 'advisory-issues-missing.json');
  await assert.rejects(sync({ github: fakeGithub([]), context, core: fakeCore() }), /cannot read/u);
  delete process.env.REPORT;
  delete process.env.LABEL;
});

test('the body escapes table cells and drops links that are not https', (t) => {
  const body = issueBody(readReport(writeReport(t, [spawn])).get(spawn.key), runUrl);
  assert.match(body, /Command injection \\\| in spawn/u);
  assert.match(body, /\| Also known as \| CVE-2026-1234 \|/u);
  const unsafe = issueBody({ ...spawn, url: 'javascript:alert(1)' }, runUrl);
  assert.doesNotMatch(unsafe, /javascript:/u);
  assert.match(body, new RegExp(`${markerOf(spawn.key)}$`, 'u'));
});
