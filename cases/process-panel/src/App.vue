<script setup lang="ts">
import { onMounted, onUnmounted, reactive, ref } from 'vue';

type Launch = {
  id: string;
  rowId: string;
  name: string;
  status: 'running' | 'stopped';
  ports: number[];
};

type LaunchSettings = { cwd: string; args: string; env: string };
type PendingStart = { pid: number; launchId: string; attemptId?: string };
type StartupAttempt = { launchId: string; attemptId: string };

const launches = ref<Launch[]>([]);
const loading = ref(true);
const error = ref('');
const actionErrors = ref<Record<string, string>>({});
const busyId = ref('');
const confirmingId = ref('');
const stoppedRows = new Map<string, Launch>();
const pendingStarts = new Map<string, PendingStart>();
const startupAttemptsByRow = new Map<string, StartupAttempt>();
const rowSnapshots = new Map<string, Launch>();
const restartIdsByRow = new Map<string, string>();
const physicalRowIds = new Map<string, string>();
const projectNamesByRow = new Map<string, string>();
const settingsByRow = reactive<Record<string, LaunchSettings>>({});
let timer: number | undefined;
let changeVersion = 0;
let mounted = false;

function settingsFor(rowId: string) {
  settingsByRow[rowId] ??= { cwd: '', args: '', env: '' };
  return settingsByRow[rowId];
}

function discoveredLaunch(launch: Omit<Launch, 'rowId'>): Launch {
  return { ...launch, rowId: launch.id };
}

function processId(launchId: string) {
  const pid = Number(launchId.split('-', 1)[0]);
  return Number.isInteger(pid) ? pid : 0;
}

async function refresh() {
  const requestVersion = changeVersion;
  try {
    const response = await fetch('/api/launches', { cache: 'no-store' });
    if (!response.ok) throw new Error('Не удалось получить список запусков.');
    const discovered = (await response.json() as Omit<Launch, 'rowId'>[]).map(discoveredLaunch);
    if (requestVersion !== changeVersion) return;
    const matchedRows = new Set<string>();
    const active = discovered.reduce<Launch[]>((rows, launch) => {
      const pending = [...pendingStarts.entries()].find(([rowId, start]) => (
        !matchedRows.has(rowId) && start.pid === processId(launch.id)
      ));
      const rowId = pending?.[0] ?? physicalRowIds.get(launch.id) ?? launch.rowId;
      physicalRowIds.set(launch.id, rowId);
      const knownName = projectNamesByRow.get(rowId);
      const current = { ...launch, ...(knownName ? { name: knownName } : {}), rowId };
      rowSnapshots.set(rowId, current);
      if (pending) {
        matchedRows.add(rowId);
        pendingStarts.delete(rowId);
        stoppedRows.delete(rowId);
      }
      if (!stoppedRows.has(rowId)) rows.push(current);
      return rows;
    }, []);
    const visible = [...active, ...stoppedRows.values()];
    for (const rowId of startupAttemptsByRow.keys()) {
      const snapshot = rowSnapshots.get(rowId);
      if (snapshot && !visible.some((item) => item.rowId === rowId)) visible.push(snapshot);
    }
    launches.value = visible;
    const failedStarts = await Promise.all([...startupAttemptsByRow.entries()].map(async ([rowId, attempt]) => {
      try {
        const response = await fetch(
          `/api/launches/${encodeURIComponent(attempt.launchId)}/start-status/${encodeURIComponent(attempt.attemptId)}`,
          { cache: 'no-store' },
        );
        if (!response.ok) return null;
        const result = await response.json() as { status?: string; message?: string };
        return result.status === 'failed' ? { rowId, message: result.message ?? 'Не удалось запустить проект.' } : null;
      } catch {
        return null;
      }
    }));
    for (const failed of failedStarts) {
      if (!failed) continue;
      startupAttemptsByRow.delete(failed.rowId);
      pendingStarts.delete(failed.rowId);
      const current = stoppedRows.get(failed.rowId)
        ?? launches.value.find((item) => item.rowId === failed.rowId)
        ?? rowSnapshots.get(failed.rowId);
      if (current) {
        const stopped = { ...current, status: 'stopped' as const, ports: [] };
        stoppedRows.set(failed.rowId, stopped);
        launches.value = launches.value.some((item) => item.rowId === failed.rowId)
          ? launches.value.map((item) => item.rowId === failed.rowId ? stopped : item)
          : [...launches.value, stopped];
      }
      actionErrors.value = { ...actionErrors.value, [failed.rowId]: failed.message };
    }
    error.value = '';
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : 'Не удалось получить список запусков.';
  } finally {
    loading.value = false;
  }
}

function parseArguments(value: string) {
  return value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
}

function parseEnvironment(value: string) {
  const env: Record<string, string> = {};
  for (const line of value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)) {
    const separator = line.indexOf('=');
    if (separator <= 0) throw new Error('Переменные окружения укажите в формате KEY=VALUE.');
    const key = line.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Некорректное имя переменной: ${key}`);
    env[key] = line.slice(separator + 1);
  }
  return env;
}

function scheduleRefresh() {
  if (!mounted) return;
  timer = window.setTimeout(async () => {
    await refresh();
    if (mounted) scheduleRefresh();
  }, 2000);
}

async function requestStop(launch: Launch, mode: 'graceful' | 'force') {
  busyId.value = launch.rowId;
  delete actionErrors.value[launch.rowId];
  try {
    const response = await fetch(`/api/launches/${encodeURIComponent(launch.id)}/stop`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(mode === 'force' ? { mode, confirm: true } : { mode }),
    });
    const result = await response.json().catch(() => ({})) as { status?: string; message?: string };
    if (response.status === 409 && result.status === 'force_required') {
      confirmingId.value = launch.rowId;
      return;
    }
    if (!response.ok || result.status !== 'stopped') {
      throw new Error(result.message ?? 'Не удалось остановить запуск.');
    }
    changeVersion += 1;
    const stopped = { ...launch, status: 'stopped' as const, ports: [] };
    stoppedRows.set(launch.rowId, stopped);
    startupAttemptsByRow.delete(launch.rowId);
    restartIdsByRow.set(launch.rowId, launch.id);
    rowSnapshots.set(launch.rowId, stopped);
    launches.value = launches.value.map((item) => item.rowId === launch.rowId ? stopped : item);
    confirmingId.value = '';
  } catch (reason) {
    actionErrors.value = {
      ...actionErrors.value,
      [launch.rowId]: reason instanceof Error ? reason.message : 'Не удалось остановить запуск.',
    };
  } finally {
    busyId.value = '';
  }
}

async function startLaunch(launch: Launch) {
  const settings = settingsFor(launch.rowId);
  busyId.value = launch.rowId;
  delete actionErrors.value[launch.rowId];
  try {
    if (!settings.cwd.trim()) throw new Error('Укажите рабочую папку проекта.');
    const restartId = restartIdsByRow.get(launch.rowId) ?? launch.id;
    const response = await fetch(`/api/launches/${encodeURIComponent(restartId)}/start`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: settings.cwd.trim(), args: parseArguments(settings.args), env: parseEnvironment(settings.env) }),
    });
    const result = await response.json().catch(() => ({})) as { status?: string; pid?: number; attemptId?: string; message?: string; projectName?: string };
    if (!response.ok || result.status !== 'started' || typeof result.pid !== 'number' || !Number.isInteger(result.pid)) {
      throw new Error(result.message ?? 'Не удалось запустить проект.');
    }
    pendingStarts.set(launch.rowId, { pid: result.pid, launchId: launch.id, attemptId: result.attemptId });
    if (result.attemptId) startupAttemptsByRow.set(launch.rowId, { launchId: restartId, attemptId: result.attemptId });
    restartIdsByRow.set(launch.rowId, restartId);
    const running = {
      ...launch,
      name: result.projectName?.trim() || launch.name,
      status: 'running' as const,
      ports: [],
    };
    projectNamesByRow.set(launch.rowId, running.name);
    stoppedRows.set(launch.rowId, running);
    rowSnapshots.set(launch.rowId, running);
    launches.value = launches.value.map((item) => item.rowId === launch.rowId ? running : item);
    changeVersion += 1;
  } catch (reason) {
    const stopped = { ...launch, status: 'stopped' as const, ports: [] };
    stoppedRows.set(launch.rowId, stopped);
    launches.value = launches.value.map((item) => item.rowId === launch.rowId ? stopped : item);
    actionErrors.value = {
      ...actionErrors.value,
      [launch.rowId]: reason instanceof Error ? reason.message : 'Не удалось запустить проект.',
    };
  } finally {
    busyId.value = '';
  }
}

function stopLaunch(launch: Launch) { void requestStop(launch, 'graceful'); }
function confirmForceStop(launch: Launch) { void requestStop(launch, 'force'); }
function cancelForceStop() { confirmingId.value = ''; }

onMounted(() => {
  mounted = true;
  void refresh().finally(() => {
    if (mounted) scheduleRefresh();
  });
});

onUnmounted(() => {
  mounted = false;
  if (timer !== undefined) window.clearTimeout(timer);
});
</script>

<template>
  <main class="panel">
    <header class="panel__header">
      <div>
        <h1>Панель процессов</h1>
      </div>
      <span class="connection" :class="{ 'connection--error': error }">
        {{ error ? 'Нет связи' : 'Обновляется автоматически' }}
      </span>
    </header>

    <p v-if="error" class="notice notice--error">{{ error }}</p>
    <p v-if="loading && launches.length === 0" class="notice">Проверяем запуски…</p>

    <section class="table-card" aria-label="Запуски проектов">
      <table v-if="launches.length > 0">
        <thead>
          <tr>
            <th>Название</th>
            <th>Статус</th>
            <th>Порты</th>
            <th>Действие</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="launch in launches" :key="launch.rowId">
            <td class="name">{{ launch.name }}</td>
            <td>
              <span class="status" :class="`status--${launch.status}`">
                {{ launch.status === 'running' ? 'Работает' : 'Остановлен' }}
              </span>
            </td>
            <td>{{ launch.ports.length > 0 ? launch.ports.join(', ') : '—' }}</td>
            <td>
              <button v-if="launch.status === 'running'" class="button button--stop" :disabled="busyId === launch.rowId || pendingStarts.has(launch.rowId)" type="button" @click="stopLaunch(launch)">
                {{ busyId === launch.rowId ? 'Останавливаем…' : 'Остановить' }}
              </button>
              <form v-else class="start-settings" @submit.prevent="startLaunch(launch)">
                <label>Рабочая папка
                  <input v-model="settingsFor(launch.rowId).cwd" type="text" autocomplete="off" placeholder="C:\\projects\\my-app">
                </label>
                <label>Аргументы (по одному в строке)
                  <textarea v-model="settingsFor(launch.rowId).args" rows="2" placeholder="--host\n127.0.0.1"></textarea>
                </label>
                <label>Переменные окружения (KEY=VALUE)
                  <textarea v-model="settingsFor(launch.rowId).env" rows="2" placeholder="PANEL_QA_MODE=ok"></textarea>
                </label>
                <button class="button button--start" :disabled="busyId === launch.rowId" type="submit">
                  {{ busyId === launch.rowId ? 'Запускаем…' : 'Запустить' }}
                </button>
              </form>
              <p v-if="actionErrors[launch.rowId]" class="row-error">{{ actionErrors[launch.rowId] }}</p>
              <div v-if="confirmingId === launch.rowId" class="confirm" role="dialog" aria-label="Подтвердите принудительную остановку">
                <p>Мягкая остановка не сработала. Завершить процессы принудительно?</p>
                <button class="button button--force" type="button" @click="confirmForceStop(launch)">Завершить</button>
                <button class="button button--cancel" type="button" @click="cancelForceStop">Отмена</button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else-if="!loading" class="empty">Запущенных процессов нет</p>
    </section>
  </main>
</template>
