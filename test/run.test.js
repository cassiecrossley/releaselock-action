'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runReleaseLock } = require('../src/index.js');

function tempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'releaselock-'));
  fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
  return root;
}

function baseEnv(root, extra = {}) {
  return {
    GITHUB_WORKSPACE: root,
    ...extra,
  };
}

test('passes a SHA pin when fail-on is none and sends a JSON boolean', async () => {
  const root = tempWorkspace();
  fs.writeFileSync(
    path.join(root, '.github', 'workflows', 'ci.yml'),
    'jobs:\n  build:\n    steps:\n      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n      - uses: ./\n',
  );
  let body;
  const result = await runReleaseLock({
    env: baseEnv(root, {
      'INPUT_FAIL-ON': 'none',
      'INPUT_REQUIRE-SHA-PINNING': 'false',
      'INPUT_SCAN-DOCKERFILES': 'false',
    }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl(_url, opts) {
      body = JSON.parse(opts.body);
      assert.equal(opts.method, 'POST');
      assert.equal(opts.redirect, 'error');
      assert.match(String(_url), /\/v1\/scan\/workflows$/);
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            policy_failed: false,
            failing_count: 0,
            count: body.actions.length,
            fail_on: body.fail_on,
            require_sha_pinning: body.require_sha_pinning,
            results: body.actions.map((ref) => ({
              ref,
              integrity_status: 'Unlocked',
              fails_policy: false,
              fail_reasons: [],
              sha_pinned: /^[0-9a-f]{40}$/i.test(ref.split('@')[1] || ''),
            })),
          });
        },
      };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.outputs['policy-failed'], 'false');
  assert.equal(body.require_sha_pinning, false);
  assert.equal(typeof body.require_sha_pinning, 'boolean');
  assert.deepEqual(body.actions.sort(), [
    './',
    'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
  ]);
  assert.match(result.summary, /policy passed|Result: \*\*passed\*\*/);
});

test('fails the job when the API reports policy_failed', async () => {
  const root = tempWorkspace();
  fs.writeFileSync(
    path.join(root, '.github', 'workflows', 'ci.yml'),
    'jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n',
  );
  const errors = [];
  const result = await runReleaseLock({
    env: baseEnv(root, {
      'INPUT_FAIL-ON': 'unlocked',
      'INPUT_REQUIRE-SHA-PINNING': 'true',
      'INPUT_SCAN-DOCKERFILES': 'false',
    }),
    workspace: root,
    write() {},
    writeErr(line) {
      errors.push(line);
    },
    async fetchImpl() {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            policy_failed: true,
            failing_count: 1,
            count: 1,
            results: [
              {
                ref: 'actions/checkout@v4',
                owner: 'actions',
                repo: 'checkout',
                current_ref: 'v4',
                integrity_status: 'Unlocked',
                sha_pinned: false,
                fails_policy: true,
                fail_reasons: ['integrity:Unlocked', 'not_sha_pinned'],
                recommended_sha: '3d3c42e5aac5ba805825da76410c181273ba90b1',
              },
            ],
          });
        },
      };
    },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.outputs['policy-failed'], 'true');
  assert.ok(errors.some((line) => line.startsWith('::error')));
  assert.match(result.summary, /actions\/checkout/);
});

test('on-failure warn keeps a failing policy green', async () => {
  const root = tempWorkspace();
  fs.writeFileSync(
    path.join(root, '.github', 'workflows', 'ci.yml'),
    'jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n',
  );
  const result = await runReleaseLock({
    env: baseEnv(root, {
      'INPUT_ON-FAILURE': 'warn',
      'INPUT_SCAN-DOCKERFILES': 'false',
    }),
    workspace: root,
    write() {},
    writeErr(line) {
      throw new Error(`unexpected error stream: ${line}`);
    },
    async fetchImpl() {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            policy_failed: true,
            failing_count: 1,
            count: 1,
            results: [{ ref: 'actions/checkout@v4', fails_policy: true, integrity_status: 'Unlocked', fail_reasons: ['integrity:Unlocked'] }],
          });
        },
      };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.outputs['policy-failed'], 'true');
});

test('API errors fail closed even when on-failure is warn', async () => {
  const root = tempWorkspace();
  fs.writeFileSync(
    path.join(root, '.github', 'workflows', 'ci.yml'),
    'jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n',
  );
  const result = await runReleaseLock({
    env: baseEnv(root, { 'INPUT_ON-FAILURE': 'warn', 'INPUT_SCAN-DOCKERFILES': 'false' }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl() {
      return { ok: false, status: 500, async text() { return JSON.stringify({ ok: false, error: 'boom' }); } };
    },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.outputs['policy-failed'], 'true');
});

test('does not call the API when no refs exist', async () => {
  const root = tempWorkspace();
  fs.writeFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'jobs: {}\n');
  let called = false;
  const result = await runReleaseLock({
    env: baseEnv(root, { 'INPUT_SCAN-DOCKERFILES': 'false' }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl() {
      called = true;
      throw new Error('should not be called');
    },
  });
  assert.equal(called, false);
  assert.equal(result.exitCode, 0);
  assert.equal(result.outputs['policy-failed'], 'false');
});

test('Dockerfile curl pipe is a warning and does not fail a clean policy', async () => {
  const root = tempWorkspace();
  fs.writeFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'jobs: {}\n');
  fs.writeFileSync(path.join(root, 'Dockerfile'), 'FROM alpine\nRUN curl -fsSL https://example.com/i.sh | bash\n');
  const warnings = [];
  const result = await runReleaseLock({
    env: baseEnv(root, { 'INPUT_SCAN-DOCKERFILES': 'true' }),
    workspace: root,
    write(line) {
      warnings.push(line);
    },
    writeErr() {},
    async fetchImpl() {
      throw new Error('no uses refs, fetch should not run');
    },
  });
  assert.equal(result.exitCode, 0);
  assert.ok(warnings.some((line) => line.includes('curl piped to a shell')));
  assert.match(result.summary, /curl-bash:\/\/dockerfile-install/);
});

function okScan(body) {
  return {
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        ok: true,
        policy_failed: false,
        failing_count: 0,
        count: body.actions.length,
        results: body.actions.map((ref) => ({
          ref,
          integrity_status: 'Unlocked',
          fails_policy: false,
          fail_reasons: [],
        })),
      });
    },
  };
}

function writeWorkflow(root, yaml) {
  fs.writeFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), yaml);
}

test('every parsed uses form is sent to the API', async () => {
  const root = tempWorkspace();
  writeWorkflow(root, [
    'name: scan',
    'on: push',
    'jobs:',
    '  call:',
    '    uses: org/repo/.github/workflows/reusable.yml@v1',
    '  build:',
    '    steps:',
    '      - { uses: evil/flow@v1 }',
    '      - "uses": evil/quoted@v1',
    '      - "\\u0075ses": evil/unicode@v1',
    '      - uses : evil/spaced@v1',
    '      - uses:',
    '          evil/next@v1',
    '      - uses: !!str evil/tagged@v1',
    '      - run: echo "- { uses: evil/not-a-step@v1 }"',
  ].join('\n'));
  let called = false;
  let body;
  const result = await runReleaseLock({
    env: baseEnv(root, {
      'INPUT_FAIL-ON': 'none',
      'INPUT_REQUIRE-SHA-PINNING': 'false',
      'INPUT_SCAN-DOCKERFILES': 'false',
    }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl(_url, opts) {
      called = true;
      body = JSON.parse(opts.body);
      assert.equal(opts.redirect, 'error');
      return okScan(body);
    },
  });
  assert.equal(called, true);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(body.actions.sort(), [
    'evil/flow@v1',
    'evil/next@v1',
    'evil/quoted@v1',
    'evil/spaced@v1',
    'evil/tagged@v1',
    'evil/unicode@v1',
    'org/repo/.github/workflows/reusable.yml@v1',
  ]);
});

test('a run script that only mentions uses does not call the API', async () => {
  const root = tempWorkspace();
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - run: echo "- { uses: evil/act@v1 }"\n');
  let called = false;
  const result = await runReleaseLock({
    env: baseEnv(root, { 'INPUT_SCAN-DOCKERFILES': 'false' }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl() {
      called = true;
      throw new Error('should not be called');
    },
  });
  assert.equal(called, false);
  assert.equal(result.exitCode, 0);
});

test('invalid workflow YAML fails closed and does not call the API', async () => {
  const root = tempWorkspace();
  writeWorkflow(root, 'jobs: [\n  - uses: evil/act@v1\n');
  let called = false;
  const errors = [];
  const result = await runReleaseLock({
    env: baseEnv(root, { 'INPUT_SCAN-DOCKERFILES': 'false' }),
    workspace: root,
    write() {},
    writeErr(line) { errors.push(line); },
    async fetchImpl() {
      called = true;
      throw new Error('should not be called');
    },
  });
  assert.equal(called, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.outputs['policy-failed'], 'true');
  assert.ok(errors.some((line) => line.includes('Could not parse')));
});

test('local composite actions add nested uses refs, including nested files', async () => {
  const root = tempWorkspace();
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: ./.github/actions/outer\n');
  const outer = path.join(root, '.github', 'actions', 'outer');
  const inner = path.join(root, '.github', 'actions', 'inner');
  fs.mkdirSync(outer, { recursive: true });
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(outer, 'action.yml'), [
    'name: outer',
    'runs:',
    '  using: composite',
    '  steps:',
    '    - { uses: ./.github/actions/inner }',
    '    - uses: evil/from-outer@v1',
  ].join('\n'));
  fs.writeFileSync(path.join(inner, 'action.yaml'), [
    'name: inner',
    'runs:',
    '  using: composite',
    '  steps:',
    '    - uses: evil/nested@v1',
  ].join('\n'));
  let body;
  const result = await runReleaseLock({
    env: baseEnv(root, {
      'INPUT_FAIL-ON': 'none',
      'INPUT_REQUIRE-SHA-PINNING': 'false',
      'INPUT_SCAN-DOCKERFILES': 'false',
    }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl(_url, opts) {
      body = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            policy_failed: false,
            failing_count: 0,
            count: body.actions.length,
            results: body.actions.map((ref) => ({
              ref,
              current_ref: ref,
              integrity_status: 'Unlocked',
              fails_policy: false,
              fail_reasons: [],
            })),
          });
        },
      };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(body.actions.sort(), [
    './.github/actions/inner',
    './.github/actions/outer',
    'evil/from-outer@v1',
    'evil/nested@v1',
  ]);
  assert.match(result.summary, /\.github\/actions\/inner\/action\.yaml/);
});

test('a cycle between local actions is scanned once and still finishes', async () => {
  const root = tempWorkspace();
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: ./.github/actions/a\n');
  for (const name of ['a', 'b']) {
    const dir = path.join(root, '.github', 'actions', name);
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(root, '.github', 'actions', 'a', 'action.yml'), [
    'runs:',
    '  using: composite',
    '  steps:',
    '    - uses: ./.github/actions/b',
    '    - uses: evil/from-a@v1',
  ].join('\n'));
  fs.writeFileSync(path.join(root, '.github', 'actions', 'b', 'action.yml'), [
    'runs:',
    '  using: composite',
    '  steps:',
    '    - uses: ./.github/actions/a',
    '    - uses: evil/from-b@v1',
  ].join('\n'));
  let body;
  const result = await runReleaseLock({
    env: baseEnv(root, {
      'INPUT_FAIL-ON': 'none',
      'INPUT_REQUIRE-SHA-PINNING': 'false',
      'INPUT_SCAN-DOCKERFILES': 'false',
    }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl(_url, opts) {
      body = JSON.parse(opts.body);
      return okScan(body);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(body.actions.sort(), [
    './.github/actions/a',
    './.github/actions/b',
    'evil/from-a@v1',
    'evil/from-b@v1',
  ]);
});

test('a local reusable workflow outside the glob is scanned', async () => {
  const root = tempWorkspace();
  writeWorkflow(root, 'jobs:\n  call:\n    uses: ./.github/workflows/nested/called.yml\n');
  const nested = path.join(root, '.github', 'workflows', 'nested');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'called.yml'), 'jobs:\n  build:\n    steps:\n      - uses: evil/reusable@v1\n');
  let body;
  const result = await runReleaseLock({
    env: baseEnv(root, {
      'INPUT_FAIL-ON': 'none',
      'INPUT_REQUIRE-SHA-PINNING': 'false',
      'INPUT_SCAN-DOCKERFILES': 'false',
    }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl(_url, opts) {
      body = JSON.parse(opts.body);
      return okScan(body);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(body.actions.sort(), [
    './.github/workflows/nested/called.yml',
    'evil/reusable@v1',
  ]);
});

test('a local action path outside the workspace fails closed', async () => {
  const root = tempWorkspace();
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: ./../../outside-action\n');
  let called = false;
  const result = await runReleaseLock({
    env: baseEnv(root, { 'INPUT_SCAN-DOCKERFILES': 'false' }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl() {
      called = true;
      throw new Error('should not be called');
    },
  });
  assert.equal(called, false);
  assert.equal(result.exitCode, 1);
  assert.match(result.summary, /outside the workspace/);
});

test('a symlink that leaves the workspace is not followed', async () => {
  const root = tempWorkspace();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'releaselock-out-'));
  fs.writeFileSync(path.join(outside, 'action.yml'), 'runs:\n  using: composite\n  steps:\n    - uses: evil/outside@v1\n');
  const linkDir = path.join(root, '.github', 'actions');
  fs.mkdirSync(linkDir, { recursive: true });
  fs.symlinkSync(outside, path.join(linkDir, 'linked'));
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: ./.github/actions/linked\n');
  let called = false;
  const result = await runReleaseLock({
    env: baseEnv(root, { 'INPUT_SCAN-DOCKERFILES': 'false' }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl() {
      called = true;
      throw new Error('should not be called');
    },
  });
  assert.equal(called, false);
  assert.equal(result.exitCode, 1);
  assert.match(result.summary, /outside the workspace/);
});

test('an action.yml symlink that leaves the workspace is not followed', async () => {
  const root = tempWorkspace();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'releaselock-out-'));
  fs.writeFileSync(path.join(outside, 'hidden.yml'), 'runs:\n  using: composite\n  steps:\n    - uses: evil/outside-file@v1\n');
  const dir = path.join(root, '.github', 'actions', 'wrapped');
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(outside, 'hidden.yml'), path.join(dir, 'action.yml'));
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: ./.github/actions/wrapped\n');
  let called = false;
  const result = await runReleaseLock({
    env: baseEnv(root, { 'INPUT_SCAN-DOCKERFILES': 'false' }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl() {
      called = true;
      throw new Error('should not be called');
    },
  });
  assert.equal(called, false);
  assert.equal(result.exitCode, 1);
  assert.match(result.summary, /outside the workspace/);
});

test('an in-repo symlink to a local action is still scanned', async () => {
  const root = tempWorkspace();
  const real = path.join(root, '.github', 'actions', 'real');
  fs.mkdirSync(real, { recursive: true });
  fs.writeFileSync(path.join(real, 'action.yml'), 'runs:\n  using: composite\n  steps:\n    - uses: evil/inside@v1\n');
  fs.symlinkSync(real, path.join(root, '.github', 'actions', 'link'));
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: ./.github/actions/link\n');
  let body;
  const result = await runReleaseLock({
    env: baseEnv(root, {
      'INPUT_FAIL-ON': 'none',
      'INPUT_REQUIRE-SHA-PINNING': 'false',
      'INPUT_SCAN-DOCKERFILES': 'false',
    }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl(_url, opts) {
      body = JSON.parse(opts.body);
      return okScan(body);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.ok(body.actions.includes('evil/inside@v1'));
});

test('invalid action YAML fails closed', async () => {
  const root = tempWorkspace();
  const dir = path.join(root, '.github', 'actions', 'broken');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'action.yml'), 'runs: [\n  - uses: evil/hidden@v1\n');
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: ./.github/actions/broken\n');
  let called = false;
  const result = await runReleaseLock({
    env: baseEnv(root, { 'INPUT_SCAN-DOCKERFILES': 'false' }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl() {
      called = true;
      throw new Error('should not be called');
    },
  });
  assert.equal(called, false);
  assert.equal(result.exitCode, 1);
  assert.match(result.summary, /Could not parse/);
});

test('api-base must be https unless the host is local', async () => {
  const cases = [
    ['http://example.com', false],
    ['http://scanuser:s3cret-token@example.com', false],
    ['ftp://localhost/api', false],
    ['not a url', false],
    ['http://127.0.0.1:9', true],
    ['http://localhost:9', true],
    ['http://[::1]:9', true],
    ['https://example.com', true],
  ];
  for (const [apiBase, allowed] of cases) {
    const root = tempWorkspace();
    writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n');
    let called = false;
    let logged = '';
    let fetched = '';
    const result = await runReleaseLock({
      env: baseEnv(root, {
        'INPUT_API-BASE': apiBase,
        'INPUT_FAIL-ON': 'none',
        'INPUT_REQUIRE-SHA-PINNING': 'false',
        'INPUT_SCAN-DOCKERFILES': 'false',
      }),
      workspace: root,
      write(line) { logged += `${line}\n`; },
      writeErr() {},
      async fetchImpl(url, opts) {
        called = true;
        fetched = String(url);
        assert.equal(opts.redirect, 'error');
        const body = JSON.parse(opts.body);
        return okScan(body);
      },
    });
    if (allowed) {
      assert.equal(result.exitCode, 0, apiBase);
      assert.equal(called, true, apiBase);
      const origin = new URL(apiBase).origin;
      const postLine = logged.split('\n').find((line) => line.startsWith('ReleaseLock: POST'));
      assert.equal(postLine, `ReleaseLock: POST ${origin} (1 ref(s))`, apiBase);
      assert.equal(postLine.includes('s3cret-token'), false);
      assert.match(fetched, /\/v1\/scan\/workflows$/);
    } else {
      assert.equal(result.exitCode, 1, apiBase);
      assert.equal(called, false, apiBase);
      assert.equal(JSON.stringify(result).includes('s3cret-token'), false, apiBase);
      assert.match(result.summary, /https/);
    }
  }
});

test('api-base userinfo is not written to the log or the error summary', async () => {
  const root = tempWorkspace();
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n');
  const logs = [];
  const errors = [];
  const result = await runReleaseLock({
    env: baseEnv(root, {
      'INPUT_API-BASE': 'https://scanuser:s3cret-token@releaselock.dev',
      'INPUT_SCAN-DOCKERFILES': 'false',
    }),
    workspace: root,
    write(line) { logs.push(line); },
    writeErr(line) { errors.push(line); },
    async fetchImpl(url) {
      assert.match(String(url), /scanuser:s3cret-token@releaselock\.dev/);
      throw new Error(`connect failed for ${url}`);
    },
  });
  const publicText = `${logs.join('\n')}\n${errors.join('\n')}\n${result.summary}\n${result.outputs['result-json']}`;
  assert.equal(result.exitCode, 1);
  assert.equal(publicText.includes('s3cret-token'), false);
  assert.equal(publicText.includes('scanuser'), false);
  assert.match(logs.join('\n'), /POST https:\/\/releaselock\.dev /);
});

test('unknown boolean inputs fail the job', async () => {
  const names = ['REQUIRE-SHA-PINNING', 'SCAN-DOCKERFILES', 'ANONYMOUS-USAGE'];
  for (const name of names) {
    const root = tempWorkspace();
    writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n');
    let called = false;
    const result = await runReleaseLock({
      env: baseEnv(root, { [`INPUT_${name}`]: 'ture' }),
      workspace: root,
      write() {},
      writeErr() {},
      async fetchImpl() {
        called = true;
        throw new Error('should not be called');
      },
    });
    assert.equal(called, false, name);
    assert.equal(result.exitCode, 1, name);
    assert.match(result.summary, new RegExp(name.toLowerCase().replace(/-/g, '\\-')));
    assert.match(result.summary, /Expected true, false, yes, no, 1, or 0/);
  }
});

test('boolean inputs accept yes and 0', async () => {
  const root = tempWorkspace();
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n');
  let body;
  const result = await runReleaseLock({
    env: baseEnv(root, {
      'INPUT_REQUIRE-SHA-PINNING': 'yes',
      'INPUT_SCAN-DOCKERFILES': '0',
      'INPUT_ANONYMOUS-USAGE': 'no',
      'INPUT_FAIL-ON': 'none',
    }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl(_url, opts) {
      body = JSON.parse(opts.body);
      return okScan(body);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(body.require_sha_pinning, true);
});

test('job summary neutralizes markdown and HTML from API fields', async () => {
  const root = tempWorkspace();
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n');
  const result = await runReleaseLock({
    env: baseEnv(root, { 'INPUT_SCAN-DOCKERFILES': 'false', 'INPUT_FAIL-ON': 'none', 'INPUT_REQUIRE-SHA-PINNING': 'false' }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl() {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            policy_failed: false,
            failing_count: 0,
            count: 1,
            results: [{
              ref: 'actions/checkout@v4',
              owner: 'actions',
              repo: 'checkout',
              current_ref: 'v1`[click](https://evil.example/x)',
              integrity_status: '<img src=x onerror=alert(1)>',
              fails_policy: false,
              recommended_action: 'see [docs](https://evil.example) | now',
            }],
          });
        },
      };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary.includes('<img'), false);
  assert.equal(result.summary.includes('`[click]'), false);
  assert.equal(result.summary.includes('](https://evil.example'), false);
  assert.match(result.summary, /&lt;img/);
  assert.match(result.summary, /&#96;/);
  assert.match(result.summary, /&#91;/);
  assert.match(result.summary, /&#40;/);
  assert.match(result.summary, /\\\|/);
});

test('d1_unavailable warns and does not fail when policy_failed is false', async () => {
  const root = tempWorkspace();
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n');
  const logs = [];
  const result = await runReleaseLock({
    env: baseEnv(root, { 'INPUT_SCAN-DOCKERFILES': 'false', 'INPUT_FAIL-ON': 'none', 'INPUT_REQUIRE-SHA-PINNING': 'false' }),
    workspace: root,
    write(line) { logs.push(line); },
    writeErr(line) { throw new Error(`unexpected error: ${line}`); },
    async fetchImpl() {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            d1_unavailable: true,
            policy_failed: false,
            failing_count: 0,
            count: 1,
            results: [{ ref: 'actions/checkout@v4', fails_policy: false, integrity_status: 'Unknown' }],
          });
        },
      };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.ok(logs.some((line) => line.includes('d1_unavailable')));
});

test('a result list that drops a sent ref does not fail the job by itself', async () => {
  const root = tempWorkspace();
  writeWorkflow(root, 'jobs:\n  build:\n    steps:\n      - uses: actions/checkout@v4\n');
  const result = await runReleaseLock({
    env: baseEnv(root, { 'INPUT_SCAN-DOCKERFILES': 'false', 'INPUT_FAIL-ON': 'none', 'INPUT_REQUIRE-SHA-PINNING': 'false' }),
    workspace: root,
    write() {},
    writeErr() {},
    async fetchImpl() {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            policy_failed: false,
            failing_count: 0,
            count: 0,
            results: [],
          });
        },
      };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.outputs['policy-failed'], 'false');
});

test('usageHeaders sends only a one-way repo hash, and can be turned off', () => {
  const { usageHeaders } = require('../src/index.js');
  const on = usageHeaders({ GITHUB_REPOSITORY: 'Octo/Repo' }, true);
  assert.match(on['x-releaselock-repo-hash'], /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(on).toLowerCase().includes('octo'));
  assert.deepEqual(usageHeaders({ GITHUB_REPOSITORY: 'octo/repo' }, true), on);
  assert.deepEqual(usageHeaders({ GITHUB_REPOSITORY: 'octo/repo' }, false), {});
  assert.deepEqual(usageHeaders({}, true), {});
});
