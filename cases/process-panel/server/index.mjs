import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { normalizeLaunches, toPublicLaunch } from './launches.mjs';

export const HOST = '127.0.0.1';
export const PORT = 4317;
export const ADDRESS = `http://${HOST}:${PORT}`;

const run = promisify(execFile);
const script = fileURLToPath(new URL('./windows-processes.ps1', import.meta.url));
const stopScript = fileURLToPath(new URL('./windows-stop.ps1', import.meta.url));
const staticRoot = fileURLToPath(new URL('../dist/', import.meta.url));
const launchIdPattern = /^\d+-\d+$/;
const environmentKeyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateStartSettings(value) {
  if (!isPlainObject(value)
    || typeof value.cwd !== 'string'
    || value.cwd.trim().length === 0
    || !Array.isArray(value.args)
    || value.args.some((arg) => typeof arg !== 'string')
    || !isPlainObject(value.env)) {
    return false;
  }
  return Object.entries(value.env).every(([key, item]) => (
    environmentKeyPattern.test(key) && typeof item === 'string' && !item.includes('\u0000')
  ));
}

export function resolveNpmCliPath() {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(Boolean).map((candidate) => resolve(candidate));
  return candidates.find((candidate) => isAbsolute(candidate) && existsSync(candidate)) ?? null;
}

export function startWindowsLaunch({ cwd, args, env }) {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Запуск проектов Windows доступен только в Windows.'));
  }
  const npmCliPath = resolveNpmCliPath();
  if (!npmCliPath) return Promise.reject(new Error('Не удалось найти npm-cli.js.'));

  return new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, [npmCliPath, 'run', 'dev', '--', ...args], {
      cwd,
      env: { ...process.env, ...env },
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.once('error', rejectStart);
    child.once('spawn', () => {
      child.unref();
      let projectName;
      try {
        const packageJson = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
        if (typeof packageJson.name === 'string' && packageJson.name.trim()) projectName = packageJson.name.trim();
      } catch {
        // The process can still start when package metadata is unavailable.
      }
      resolveStart({ status: 'started', pid: child.pid, projectName });
    });
  });
}

export function createApp({
  inspect = discoverWindowsLaunches,
  stop = stopWindowsLaunch,
  start = startWindowsLaunch,
} = {}) {
  const app = Fastify({ logger: false });
  let discoveryInFlight;
  const confirmedStopped = new Set();
  app.register(fastifyStatic, { root: staticRoot, prefix: '/' });
  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/api/') && request.headers.host !== `${HOST}:${PORT}`) {
      return reply.code(403).send({ message: 'Доступ разрешён только через локальный адрес панели.' });
    }
  });
  app.get('/api/launches', async (_request, reply) => {
    try {
      if (!discoveryInFlight) {
        discoveryInFlight = Promise.resolve().then(inspect).finally(() => {
          discoveryInFlight = undefined;
        });
      }
      const launches = await discoveryInFlight;
      return normalizeLaunches(launches).map(toPublicLaunch);
    } catch (error) {
      app.log.error(error);
      return reply.code(500).send({ message: 'Не удалось проверить запуски Windows.' });
    }
  });
  app.post('/api/launches/:id/stop', async (request, reply) => {
    if (request.headers.origin !== ADDRESS) {
      return reply.code(403).send({ message: 'Остановка разрешена только со страницы панели.' });
    }
    if (!String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
      return reply.code(415).send({ message: 'Остановка требует JSON-запрос.' });
    }
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const keys = Object.keys(body);
    const mode = body.mode;
    const validKeys = mode === 'force' ? ['mode', 'confirm'] : ['mode'];
    if (!launchIdPattern.test(request.params.id)
      || (mode !== 'graceful' && mode !== 'force')
      || keys.some((key) => !validKeys.includes(key))
      || (mode === 'force' && body.confirm !== true)) {
      return reply.code(400).send({ message: 'Некорректные параметры остановки.' });
    }
    try {
      const result = await stop(request.params.id, { mode });
      if (result?.status === 'force_required') {
        return reply.code(409).send({
          status: 'force_required',
          message: result.message ?? 'Мягкая остановка недоступна. Подтвердите принудительную остановку.',
        });
      }
      if (result?.status !== 'stopped') throw new Error('Остановка не подтверждена.');
      confirmedStopped.add(request.params.id);
      return { status: 'stopped' };
    } catch (error) {
      app.log.error(error);
      return reply.code(500).send({ message: 'Не удалось остановить запуск.' });
    }
  });
  app.post('/api/launches/:id/start', async (request, reply) => {
    if (request.headers.origin !== ADDRESS) {
      return reply.code(403).send({ message: 'Запуск разрешён только со страницы панели.' });
    }
    if (!String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
      return reply.code(415).send({ message: 'Запуск требует JSON-запрос.' });
    }
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const keys = Object.keys(body);
    if (!launchIdPattern.test(request.params.id)
      || keys.some((key) => !['cwd', 'args', 'env'].includes(key))
      || !validateStartSettings(body)
      || !confirmedStopped.has(request.params.id)) {
      return reply.code(400).send({ message: 'Запуск требует подтверждённую остановленную строку и корректные настройки.' });
    }
    try {
      const result = await start({ cwd: body.cwd.trim(), args: body.args, env: body.env });
      if (!result || result.status !== 'started' || !Number.isInteger(result.pid)) {
        throw new Error('Запуск не подтверждён.');
      }
      confirmedStopped.delete(request.params.id);
      return {
        status: 'started',
        pid: result.pid,
        ...(typeof result.projectName === 'string' && result.projectName.trim()
          ? { projectName: result.projectName.trim() } : {}),
      };
    } catch (error) {
      app.log.error(error);
      return reply.code(500).send({ message: 'Не удалось запустить проект.' });
    }
  });
  app.setNotFoundHandler((_request, reply) => reply.sendFile('index.html'));
  return app;
}

export async function stopWindowsLaunch(id, { mode }) {
  if (process.platform !== 'win32') {
    throw new Error('Остановка запусков Windows доступна только в Windows.');
  }
  const { stdout } = await run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', stopScript,
    '-LaunchId', id, '-Mode', mode,
  ], { windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024 });
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error('PowerShell вернул некорректный результат остановки.');
  }
  if (result.status === 'force_required') return result;
  if (result.status !== 'stopped') {
    throw new Error('PowerShell не подтвердил остановку запуска.');
  }
  return result;
}

export async function discoverWindowsLaunches() {
  if (process.platform !== 'win32') return [];
  const { stdout } = await run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
  ], { windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
  try {
    return normalizeLaunches(JSON.parse(stdout));
  } catch {
    throw new Error('PowerShell вернул некорректный список запусков.');
  }
}

export function occupiedAddressError(error) {
  return error?.code === 'EADDRINUSE'
    ? `Не удалось запустить Панель: адрес ${ADDRESS} уже занят.`
    : error;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = createApp();
  try {
    await app.listen({ host: HOST, port: PORT });
    console.log(`Панель процессов: ${ADDRESS}/`);
  } catch (error) {
    console.error(occupiedAddressError(error));
    process.exitCode = 1;
  }
}
