import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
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
const folderPickerScript = fileURLToPath(new URL('./windows-select-folder.ps1', import.meta.url));
const staticRoot = fileURLToPath(new URL('../dist/', import.meta.url));
const launchIdPattern = /^\d+-\d+$/;
const environmentKeyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const STARTUP_OBSERVATION_MS = 1_000;
export const MAX_STARTUP_OUTPUT_BYTES = 4_096;
export const STARTUP_ATTEMPT_TTL_MS = 5 * 60 * 1_000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function actionErrorMessage(error, fallback) {
  if (!(error instanceof Error) || !error.message) return fallback;
  return error.message.slice(0, MAX_STARTUP_OUTPUT_BYTES * 2 + 128);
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

export function mergeEnvironment(inherited, supplied) {
  const merged = {};
  const keysByName = new Map();
  for (const [key, value] of [...Object.entries(inherited), ...Object.entries(supplied)]) {
    const normalizedKey = key.toLowerCase();
    const previousKey = keysByName.get(normalizedKey);
    if (previousKey) delete merged[previousKey];
    merged[key] = value;
    keysByName.set(normalizedKey, key);
  }
  return merged;
}

function unrefStream(stream) {
  stream?.unref?.();
}

function appendOutput(current, chunk, maxBytes) {
  const usedBytes = Buffer.byteLength(current, 'utf8');
  if (usedBytes >= maxBytes) return current;
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
  const availableBytes = maxBytes - usedBytes;
  if (Buffer.byteLength(text, 'utf8') <= availableBytes) return current + text;
  return current + Buffer.from(text, 'utf8').subarray(0, availableBytes).toString('utf8');
}

function startupFailure({ code, signal, stdout, stderr }) {
  const reason = signal ? `сигнал ${signal}` : `код ${code ?? 'неизвестен'}`;
  const details = [
    stdout.trim() ? `\nstdout:\n${stdout.trim()}` : '',
    stderr.trim() ? `\nstderr:\n${stderr.trim()}` : '',
  ].join('');
  return new Error(`npm run dev завершился сразу (${reason}).${details}`);
}

export function observeLaunchStartup(child, {
  observationMs = STARTUP_OBSERVATION_MS,
  maxOutputBytes = MAX_STARTUP_OUTPUT_BYTES,
  onLateExit,
} = {}) {
  let stdout = '';
  let stderr = '';
  const capture = (stream, setter) => {
    if (!stream) return;
    stream.setEncoding?.('utf8');
    stream.on('data', (chunk) => {
      setter(chunk);
    });
    stream.resume?.();
    unrefStream(stream);
  };
  capture(child.stdout, (chunk) => { stdout = appendOutput(stdout, chunk, maxOutputBytes); });
  capture(child.stderr, (chunk) => { stderr = appendOutput(stderr, chunk, maxOutputBytes); });

  return new Promise((resolveStartup, rejectStartup) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.removeListener('error', onError);
      resolveStartup({ stdout, stderr });
    }, observationMs);
    timer.unref?.();

    function onError(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('close', onClose);
      rejectStartup(new Error(`Не удалось создать процесс npm run dev: ${error.message}`));
    }

    function onClose(code, signal) {
      if (settled) {
        child.removeListener('close', onClose);
        onLateExit?.({ code, signal, stdout, stderr });
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.removeListener('error', onError);
      rejectStartup(startupFailure({ code, signal, stdout, stderr }));
    }

    child.once('error', onError);
    child.once('close', onClose);
  });
}

export function startWindowsLaunch({ cwd, args, env }, { attemptId, onExit } = {}) {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Запуск проектов Windows доступен только в Windows.'));
  }
  const npmCliPath = resolveNpmCliPath();
  if (!npmCliPath) return Promise.reject(new Error('Не удалось найти npm-cli.js.'));

  return new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, [npmCliPath, 'run', 'dev', '--', ...args], {
      cwd,
      env: mergeEnvironment(process.env, env),
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    observeLaunchStartup(child, {
      onLateExit: ({ code, signal, stdout, stderr }) => {
        onExit?.({ message: startupFailure({ code, signal, stdout, stderr }).message });
      },
    }).then(() => {
      child.unref();
      let projectName;
      try {
        const packageJson = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
        if (typeof packageJson.name === 'string' && packageJson.name.trim()) projectName = packageJson.name.trim();
      } catch {
        // The process can still start when package metadata is unavailable.
      }
      resolveStart({ status: 'started', pid: child.pid, projectName, ...(attemptId ? { attemptId } : {}) });
    }, rejectStart);
  });
}

export function createApp({
  inspect = discoverWindowsLaunches,
  stop = stopWindowsLaunch,
  start = startWindowsLaunch,
  selectFolder = selectWindowsFolder,
} = {}) {
  const app = Fastify({ logger: false });
  let discoveryInFlight;
  const confirmedStopped = new Set();
  const startingRows = new Set();
  const startupAttempts = new Map();
  let folderPickerOpen = false;
  function retainAttemptForRetry(attemptId, attempt) {
    attempt.finishedAt = Date.now();
    const expiry = setTimeout(() => {
      if (startupAttempts.get(attemptId) === attempt) startupAttempts.delete(attemptId);
    }, STARTUP_ATTEMPT_TTL_MS);
    expiry.unref?.();
  }
  function cleanupStartupAttempts(now = Date.now()) {
    for (const [attemptId, attempt] of startupAttempts) {
      if (attempt.finishedAt && now - attempt.finishedAt >= STARTUP_ATTEMPT_TTL_MS) {
        startupAttempts.delete(attemptId);
      }
    }
  }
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
      const requestPid = Number(String(request.params.id).split('-', 1)[0]);
      for (const [attemptId, attempt] of startupAttempts) {
        if ((attempt.rowId === request.params.id || attempt.pid === requestPid) && attempt.status === 'running') {
          attempt.status = 'stopped';
          retainAttemptForRetry(attemptId, attempt);
        }
      }
      return { status: 'stopped' };
    } catch (error) {
      app.log.error(error);
      return reply.code(500).send({ message: 'Не удалось остановить запуск.' });
    }
  });
  async function startProject(reply, body, rowId = null) {
    if (rowId) startingRows.add(rowId);
    const attemptId = randomUUID();
    const attempt = { rowId, pid: 0, status: 'running', message: '', finishedAt: 0 };
    startupAttempts.set(attemptId, attempt);
    try {
      const result = await start(
        { cwd: body.cwd.trim(), args: body.args, env: body.env },
        {
          attemptId,
          onExit: ({ message }) => {
            if (attempt.status === 'running') {
              attempt.status = 'failed';
              if (rowId) confirmedStopped.add(rowId);
              attempt.message = actionErrorMessage(new Error(message), 'Не удалось запустить проект.');
              retainAttemptForRetry(attemptId, attempt);
            }
          },
        },
      );
      if (!result || result.status !== 'started' || !Number.isInteger(result.pid)) {
        throw new Error('Запуск не подтверждён.');
      }
      if (!result.attemptId) startupAttempts.delete(attemptId);
      if (result.attemptId) attempt.pid = result.pid;
      if (rowId && attempt.status !== 'failed') confirmedStopped.delete(rowId);
      return {
        status: 'started',
        pid: result.pid,
        ...(typeof result.attemptId === 'string' ? { attemptId: result.attemptId } : {}),
        ...(typeof result.projectName === 'string' && result.projectName.trim()
          ? { projectName: result.projectName.trim() } : {}),
      };
    } catch (error) {
      startupAttempts.delete(attemptId);
      if (rowId) confirmedStopped.add(rowId);
      app.log.error(error);
      return reply.code(500).send({ message: actionErrorMessage(error, 'Не удалось запустить проект.') });
    } finally {
      if (rowId) startingRows.delete(rowId);
    }
  }

  async function requireLocalJson(request, reply) {
    if (request.headers.origin !== ADDRESS) {
      return reply.code(403).send({ message: 'Действие разрешено только со страницы панели.' });
    }
    if (String(request.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return reply.code(415).send({ message: 'Действие требует JSON-запрос.' });
    }
  }

  function hasStartSettings(body) {
    return validateStartSettings(body) && Object.keys(body).every((key) => ['cwd', 'args', 'env'].includes(key));
  }

  app.post('/api/project-folder', { onRequest: requireLocalJson }, async (_request, reply) => {
    if (folderPickerOpen) return reply.code(409).send({ message: 'Окно выбора папки уже открыто.' });
    folderPickerOpen = true;
    try {
      return { cwd: await selectFolder() };
    } catch (error) {
      app.log.error(error);
      return reply.code(500).send({ message: 'Не удалось открыть окно выбора папки.' });
    } finally {
      folderPickerOpen = false;
    }
  });
  app.post('/api/launches', { onRequest: requireLocalJson }, async (request, reply) => {
    const body = request.body;
    if (!hasStartSettings(body)) return reply.code(400).send({ message: 'Некорректные настройки запуска.' });
    const cwd = body.cwd.trim();
    if (cwd.includes('\u0000') || !win32.isAbsolute(cwd) || win32.parse(cwd).root.length === 1) {
      return reply.code(400).send({ message: 'Укажите полный путь к рабочей папке проекта.' });
    }
    return startProject(reply, body);
  });
  app.post('/api/launches/:id/start', { onRequest: requireLocalJson }, async (request, reply) => {
    const rowId = request.params.id;
    if (!launchIdPattern.test(rowId)
      || !hasStartSettings(request.body)
      || !confirmedStopped.has(rowId)
      || startingRows.has(rowId)) {
      return reply.code(400).send({ message: 'Запуск требует подтверждённую остановленную строку и корректные настройки.' });
    }
    return startProject(reply, request.body, rowId);
  });

  function startStatus(request, reply) {
    cleanupStartupAttempts();
    const rowId = request.params.id ?? null;
    if (rowId && !launchIdPattern.test(rowId)) {
      return reply.code(400).send({ message: 'Некорректный запуск.' });
    }
    const attempt = startupAttempts.get(request.params.attemptId);
    if (!attempt || attempt.rowId !== rowId) {
      return reply.code(404).send({ message: 'Попытка запуска не найдена.' });
    }
    if (attempt.status === 'failed') {
      return { status: 'failed', message: attempt.message };
    }
    return { status: attempt.status };
  }
  app.get('/api/launches/start-status/:attemptId', startStatus);
  app.get('/api/launches/:id/start-status/:attemptId', startStatus);
  app.setNotFoundHandler((_request, reply) => reply.sendFile('index.html'));
  return app;
}

async function selectWindowsFolder() {
  const { stdout } = await run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', folderPickerScript,
  ], { windowsHide: true });
  return JSON.parse(stdout).cwd;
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
