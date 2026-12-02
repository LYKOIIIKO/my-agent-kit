import { execFile } from 'node:child_process';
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

export function createApp({ inspect = discoverWindowsLaunches, stop = stopWindowsLaunch } = {}) {
  const app = Fastify({ logger: false });
  let discoveryInFlight;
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
      return { status: 'stopped' };
    } catch (error) {
      app.log.error(error);
      return reply.code(500).send({ message: 'Не удалось остановить запуск.' });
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
