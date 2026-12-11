import { parseArguments, parseEnvironment } from '../server/start-settings.mjs';

export type LaunchSettings = { cwd: string; args: string; env: string };
export type StartedProject = { pid: number; attemptId?: string; projectName?: string };

export async function requestStart(settings: LaunchSettings, restartId?: string): Promise<StartedProject> {
  if (!settings.cwd.trim()) throw new Error('Укажите рабочую папку проекта.');
  const path = restartId ? `/api/launches/${encodeURIComponent(restartId)}/start` : '/api/launches';
  const response = await fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cwd: settings.cwd.trim(), args: parseArguments(settings.args), env: parseEnvironment(settings.env) }),
  });
  const result = await response.json().catch(() => ({})) as Partial<StartedProject> & { status?: string; message?: string };
  if (!response.ok || result.status !== 'started' || typeof result.pid !== 'number' || !Number.isInteger(result.pid)) {
    throw new Error(result.message ?? 'Не удалось запустить проект.');
  }
  return { pid: result.pid, attemptId: result.attemptId, projectName: result.projectName };
}
