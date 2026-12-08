import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { normalizeLaunches, toPublicLaunch } from '../server/launches.mjs';
import { createApp, mergeEnvironment, observeLaunchStartup, validateStartSettings } from '../server/index.mjs';
import { parseArguments, parseEnvironment } from '../server/start-settings.mjs';

test('normalizes one PowerShell object to a list', () => {
  assert.deepEqual(normalizeLaunches({ id: '42-1000' }), [{ id: '42-1000' }]);
  assert.deepEqual(normalizeLaunches(null), []);
});

test('returns a public running row and keeps process evidence private', () => {
  assert.deepEqual(toPublicLaunch({
    id: '1234-1700000000000', npmPid: 1234, processIds: [1234, 1250], ports: [5173, 5173],
  }), {
    id: '1234-1700000000000', name: 'npm run dev · PID 1234', status: 'running', ports: [5173],
  });
});

test('uses a discovered project name when available', () => {
  assert.equal(toPublicLaunch({ id: '4-9', npmPid: 4, projectName: 'shop', ports: [] }).name, 'shop');
});

test('rejects API requests with an unexpected host', async () => {
  const app = createApp({ inspect: async () => [] });
  const response = await app.inject({ method: 'GET', url: '/api/launches', headers: { host: 'evil.example:4317' } });
  assert.equal(response.statusCode, 403);
  await app.close();
});

test('stops a selected launch through a local JSON mutation', async () => {
  const calls = [];
  const app = createApp({
    inspect: async () => [{ id: '1234-1700000000000', npmPid: 1234, ports: [] }],
    stop: async (...args) => { calls.push(args); return { status: 'stopped' }; },
  });
  const response = await app.inject({
    method: 'POST', url: '/api/launches/1234-1700000000000/stop',
    headers: { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317', 'content-type': 'application/json' },
    payload: { mode: 'graceful' },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { status: 'stopped' });
  assert.deepEqual(calls, [['1234-1700000000000', { mode: 'graceful' }]]);
  await app.close();
});

test('requires explicit confirmation before force stop', async () => {
  let called = false;
  const app = createApp({ stop: async () => { called = true; } });
  const response = await app.inject({
    method: 'POST', url: '/api/launches/1234-1700000000000/stop',
    headers: { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317', 'content-type': 'application/json' },
    payload: { mode: 'force' },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(called, false);
  await app.close();
});

test('does not accept a caller supplied pid or command', async () => {
  let called = false;
  const app = createApp({ stop: async () => { called = true; } });
  const response = await app.inject({
    method: 'POST', url: '/api/launches/9999-1700000000000/stop',
    headers: { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317', 'content-type': 'application/json' },
    payload: { mode: 'force', confirm: true, pid: 1234, command: 'taskkill /T' },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(called, false);
  await app.close();
});

test('keeps force-stop failures as an active launch error', async () => {
  const app = createApp({ stop: async () => { throw new Error('partial stop'); } });
  const response = await app.inject({
    method: 'POST', url: '/api/launches/1234-1700000000000/stop',
    headers: { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317', 'content-type': 'application/json' },
    payload: { mode: 'force', confirm: true },
  });
  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.json(), { message: 'Не удалось остановить запуск.' });
  await app.close();
});

test('shares one discovery while concurrent list requests are in flight', async () => {
  let inspections = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const app = createApp({ inspect: async () => { inspections += 1; await pending; return []; } });
  const first = app.inject({ method: 'GET', url: '/api/launches', headers: { host: '127.0.0.1:4317' } });
  const second = app.inject({ method: 'GET', url: '/api/launches', headers: { host: '127.0.0.1:4317' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inspections, 1);
  release();
  assert.equal((await first).statusCode, 200);
  assert.equal((await second).statusCode, 200);
  await app.close();
});

test('validates launch settings without accepting shell-shaped values', () => {
  assert.equal(validateStartSettings({ cwd: 'C:\\work', args: ['--host', '127.0.0.1'], env: { PANEL_QA_MODE: 'ok' } }), true);
  assert.equal(validateStartSettings({ cwd: 'C:\\work', args: 'npm --host', env: {} }), false);
  assert.equal(validateStartSettings({ cwd: 'C:\\work', args: [], env: { 'BAD=KEY': 'value' } }), false);
});

test('preserves argument and environment value whitespace while skipping blank lines', () => {
  assert.deepEqual(parseArguments('  argument with spaces  \n\nnext'), ['  argument with spaces  ', 'next']);
  assert.deepEqual(parseEnvironment('Panel_Qa_Setting=  panel value with spaces  \n\n'), {
    Panel_Qa_Setting: '  panel value with spaces  ',
  });
});

test('lets supplied environment values replace inherited names case-insensitively', () => {
  assert.deepEqual(mergeEnvironment({ PANEL_QA_CASE: 'inherited', KEEP: 'yes' }, { Panel_Qa_Case: 'supplied' }), {
    Panel_Qa_Case: 'supplied', KEEP: 'yes',
  });
});

test('starts a confirmed stopped row with explicit settings', async () => {
  const calls = [];
  const app = createApp({
    stop: async () => ({ status: 'stopped' }),
    start: async (settings) => { calls.push(settings); return { status: 'started', pid: 4321 }; },
  });
  const headers = { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317', 'content-type': 'application/json' };
  const stop = await app.inject({
    method: 'POST', url: '/api/launches/1234-1700000000000/stop', headers, payload: { mode: 'graceful' },
  });
  assert.equal(stop.statusCode, 200);
  const start = await app.inject({
    method: 'POST', url: '/api/launches/1234-1700000000000/start', headers,
    payload: { cwd: 'C:\\work', args: ['--host', '127.0.0.1'], env: { PANEL_QA_MODE: 'ok' } },
  });
  assert.equal(start.statusCode, 200);
  assert.deepEqual(start.json(), { status: 'started', pid: 4321 });
  assert.deepEqual(calls, [{ cwd: 'C:\\work', args: ['--host', '127.0.0.1'], env: { PANEL_QA_MODE: 'ok' } }]);
  await app.close();
});

test('returns the bounded early-exit diagnostics and allows retrying the same row', async () => {
  let attempts = 0;
  const app = createApp({
    stop: async () => ({ status: 'stopped' }),
    start: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('npm run dev завершился сразу (код 7).\\nstderr:\\nProcess Panel QA fixture refused to start');
      return { status: 'started', pid: 4321 };
    },
  });
  const headers = { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317', 'content-type': 'application/json' };
  const settings = { cwd: 'C:\\work', args: [], env: {} };
  await app.inject({ method: 'POST', url: '/api/launches/1234-1700000000000/stop', headers, payload: { mode: 'graceful' } });

  const failed = await app.inject({
    method: 'POST', url: '/api/launches/1234-1700000000000/start', headers, payload: settings,
  });
  assert.equal(failed.statusCode, 500);
  assert.match(failed.json().message, /Process Panel QA fixture refused to start/);

  const retried = await app.inject({
    method: 'POST', url: '/api/launches/1234-1700000000000/start', headers, payload: settings,
  });
  assert.equal(retried.statusCode, 200);
  assert.deepEqual(retried.json(), { status: 'started', pid: 4321 });
  await app.close();
});

test('reports a real child that exits during startup with bounded output', async () => {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('ready\\n'); process.stderr.write('fixture failed\\n'); process.exit(7)"], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await assert.rejects(
    observeLaunchStartup(child, { observationMs: 1_000 }),
    (error) => {
      assert.match(error.message, /завершился сразу.*код 7/);
      assert.match(error.message, /ready/);
      assert.match(error.message, /fixture failed/);
      return true;
    },
  );
});

test('bounds captured startup output', async () => {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('x'.repeat(10000)); process.stderr.write('y'.repeat(10000)); process.exit(7)"], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await assert.rejects(
    observeLaunchStartup(child, { observationMs: 1_000 }),
    (error) => {
      assert.ok(Buffer.byteLength(error.message, 'utf8') < 9_000);
      return true;
    },
  );
});

test('keeps watching a child after the startup grace period', async () => {
  let lateExit;
  const child = spawn(process.execPath, ['-e', "setTimeout(() => { process.stderr.write('late fixture failure\\n'); process.exit(7) }, 40)"], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise((resolve) => { lateExit = resolve; });
  const started = await observeLaunchStartup(child, {
    observationMs: 5,
    onLateExit: lateExit,
  });
  assert.deepEqual(started, { stdout: '', stderr: '' });
  const result = await exited;
  assert.equal(result.code, 7);
  assert.match(result.stderr, /late fixture failure/);
});

test('exposes a delayed startup failure through its attempt status', async () => {
  let onExit;
  const app = createApp({
    stop: async () => ({ status: 'stopped' }),
    start: async (_settings, options) => {
      onExit = options.onExit;
      return { status: 'started', pid: 4321, attemptId: options.attemptId };
    },
  });
  const headers = { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317', 'content-type': 'application/json' };
  await app.inject({ method: 'POST', url: '/api/launches/1234-1700000000000/stop', headers, payload: { mode: 'graceful' } });
  const started = await app.inject({
    method: 'POST', url: '/api/launches/1234-1700000000000/start', headers,
    payload: { cwd: 'C:\\work', args: [], env: {} },
  });
  const attemptId = started.json().attemptId;
  onExit({ message: 'npm run dev завершился сразу (код 7).\\nstderr:\\nlate fixture failure' });
  const status = await app.inject({
    method: 'GET', url: `/api/launches/1234-1700000000000/start-status/${attemptId}`,
    headers: { host: '127.0.0.1:4317' },
  });
  assert.equal(status.statusCode, 200);
  assert.deepEqual(status.json(), { status: 'failed', message: 'npm run dev завершился сразу (код 7).\\nstderr:\\nlate fixture failure' });
  const repeatedStatus = await app.inject({
    method: 'GET', url: `/api/launches/1234-1700000000000/start-status/${attemptId}`,
    headers: { host: '127.0.0.1:4317' },
  });
  assert.deepEqual(repeatedStatus.json(), { status: 'failed', message: 'npm run dev завершился сразу (код 7).\\nstderr:\\nlate fixture failure' });
  const retry = await app.inject({
    method: 'POST', url: '/api/launches/1234-1700000000000/start', headers,
    payload: { cwd: 'C:\\work', args: [], env: {} },
  });
  assert.equal(retry.statusCode, 200);
  await app.close();
});

test('does not report a user-stopped startup as a failure', async () => {
  let onExit;
  const app = createApp({
    stop: async () => ({ status: 'stopped' }),
    start: async (_settings, options) => {
      onExit = options.onExit;
      return { status: 'started', pid: 4321, attemptId: options.attemptId };
    },
  });
  const headers = { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317', 'content-type': 'application/json' };
  await app.inject({ method: 'POST', url: '/api/launches/1234-1700000000000/stop', headers, payload: { mode: 'graceful' } });
  const started = await app.inject({
    method: 'POST', url: '/api/launches/1234-1700000000000/start', headers,
    payload: { cwd: 'C:\\work', args: [], env: {} },
  });
  const attemptId = started.json().attemptId;
  const stopped = await app.inject({
    method: 'POST', url: '/api/launches/4321-1800000000000/stop', headers, payload: { mode: 'graceful' },
  });
  assert.equal(stopped.statusCode, 200);
  onExit({ message: 'npm run dev завершился сразу (код 7).' });
  const status = await app.inject({
    method: 'GET', url: `/api/launches/1234-1700000000000/start-status/${attemptId}`,
    headers: { host: '127.0.0.1:4317' },
  });
  assert.deepEqual(status.json(), { status: 'stopped' });
  await app.close();
});

test('reports a real spawn rejection', async () => {
  const child = spawn('__process_panel_command_that_does_not_exist__', [], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await assert.rejects(observeLaunchStartup(child, { observationMs: 1_000 }), /не удалось создать процесс/i);
});

test('does not start a row that was not confirmed stopped', async () => {
  let called = false;
  const app = createApp({ start: async () => { called = true; return { status: 'started', pid: 4321 }; } });
  const response = await app.inject({
    method: 'POST', url: '/api/launches/1234-1700000000000/start',
    headers: { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317', 'content-type': 'application/json' },
    payload: { cwd: 'C:\\work', args: [], env: {} },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(called, false);
  await app.close();
});

test('keeps the Windows stop helper JSON-safe and identity-strict', async () => {
  const scriptBytes = await readFile(new URL('../server/windows-stop.ps1', import.meta.url));
  const script = scriptBytes.toString('utf8');
  assert.deepEqual([...scriptBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.match(script, /\[Console\]::OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\)/);
  assert.match(script, /\[void\]\$processToWait\.WaitForExit\(\$remaining\)/);
  assert.doesNotMatch(script, /\$pinned\.WaitForExit\(5000\)/);
  assert.match(script, /if \(\$actualStart -ne \$snapshotStart\)/);
  assert.doesNotMatch(script, /Abs\(\$actualStart - \$snapshotStart\).*1000/);
});
