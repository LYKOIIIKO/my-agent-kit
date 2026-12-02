import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLaunches, toPublicLaunch } from '../server/launches.mjs';
import { createApp } from '../server/index.mjs';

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
