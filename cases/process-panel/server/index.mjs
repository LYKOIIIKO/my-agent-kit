import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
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
const staticRoot = fileURLToPath(new URL('../dist/', import.meta.url));

export function createApp({ inspect = discoverWindowsLaunches } = {}) {
  const app = Fastify({ logger: false });
  app.register(fastifyStatic, { root: staticRoot, prefix: '/' });
  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/api/') && request.headers.host !== `${HOST}:${PORT}`) {
      return reply.code(403).send({ message: 'Доступ разрешён только через локальный адрес панели.' });
    }
  });
  app.get('/api/launches', async (_request, reply) => {
    try {
      const launches = await inspect();
      return normalizeLaunches(launches).map(toPublicLaunch);
    } catch (error) {
      app.log.error(error);
      return reply.code(500).send({ message: 'Не удалось проверить запуски Windows.' });
    }
  });
  app.setNotFoundHandler((_request, reply) => reply.sendFile('index.html'));
  return app;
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
