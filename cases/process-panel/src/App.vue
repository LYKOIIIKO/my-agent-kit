<script setup lang="ts">
import { onMounted, onUnmounted, reactive, ref } from 'vue';
import LaunchSettingsForm from './LaunchSettingsForm.vue';
import NewProjectLaunch from './NewProjectLaunch.vue';
import { requestStart, type LaunchSettings, type StartedProject } from './project-start';

type Launch = {
  id: string;
  rowId: string;
  name: string;
  status: 'running' | 'stopped';
  ports: number[];
};

type StartupAttempt = { restartId?: string; attemptId: string };

const launches = ref<Launch[]>([]);
const loading = ref(true);
const error = ref('');
const actionErrors = ref<Record<string, string>>({});
const busyId = ref('');
const confirmingId = ref('');
const stoppedRows = new Map<string, Launch>();
const pendingStarts = new Map<string, number>();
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

function updateVisibleLaunch(launch: Launch) {
  launches.value = launches.value.some((item) => item.rowId === launch.rowId)
    ? launches.value.map((item) => item.rowId === launch.rowId ? launch : item)
    : [...launches.value, launch];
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
      const pending = [...pendingStarts.entries()].find(([rowId, pid]) => (
        !matchedRows.has(rowId) && pid === processId(launch.id)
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
    for (const rowId of new Set([...pendingStarts.keys(), ...startupAttemptsByRow.keys()])) {
      const snapshot = rowSnapshots.get(rowId);
      if (snapshot && !visible.some((item) => item.rowId === rowId)) visible.push(snapshot);
    }
    launches.value = visible;
    const failedStarts = await Promise.all([...startupAttemptsByRow.entries()].map(async ([rowId, attempt]) => {
      try {
        const path = attempt.restartId ? `/api/launches/${encodeURIComponent(attempt.restartId)}` : '/api/launches';
        const response = await fetch(`${path}/start-status/${encodeURIComponent(attempt.attemptId)}`, { cache: 'no-store' });
        if (!response.ok) return null;
        const result = await response.json() as { status?: string; message?: string };
        return result.status === 'failed'
          ? { rowId, attempt, message: result.message ?? 'Не удалось запустить проект.' }
          : null;
      } catch {
        return null;
      }
    }));
    for (const failed of failedStarts) {
      if (!failed || startupAttemptsByRow.get(failed.rowId) !== failed.attempt) continue;
      startupAttemptsByRow.delete(failed.rowId);
      pendingStarts.delete(failed.rowId);
      const current = stoppedRows.get(failed.rowId)
        ?? launches.value.find((item) => item.rowId === failed.rowId)
        ?? rowSnapshots.get(failed.rowId);
      if (current) {
        const stopped = { ...current, status: 'stopped' as const, ports: [] };
        stoppedRows.set(failed.rowId, stopped);
        updateVisibleLaunch(stopped);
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

function registerStartedProject(launch: Launch, result: StartedProject, restartId?: string) {
  const { rowId } = launch;
  const discovered = launches.value.find((item) => item.status === 'running' && processId(item.id) === result.pid);
  const running: Launch = {
    ...launch,
    id: discovered?.id ?? launch.id,
    name: result.projectName || launch.name,
    status: 'running',
    ports: discovered?.ports ?? [],
  };
  if (discovered) {
    physicalRowIds.set(discovered.id, rowId);
    if (discovered.rowId !== rowId) {
      launches.value = launches.value.filter((item) => item.rowId !== discovered.rowId);
      rowSnapshots.delete(discovered.rowId);
    }
  } else {
    pendingStarts.set(rowId, result.pid);
  }
  if (result.attemptId) startupAttemptsByRow.set(rowId, { restartId, attemptId: result.attemptId });
  if (restartId) restartIdsByRow.set(rowId, restartId);
  projectNamesByRow.set(rowId, running.name);
  stoppedRows.delete(rowId);
  rowSnapshots.set(rowId, running);
  updateVisibleLaunch(running);
  changeVersion += 1;
}

async function startLaunch(launch: Launch) {
  if (busyId.value === launch.rowId) return;
  busyId.value = launch.rowId;
  delete actionErrors.value[launch.rowId];
  try {
    const restartId = restartIdsByRow.get(launch.rowId);
    const result = await requestStart(settingsFor(launch.rowId), restartId);
    registerStartedProject(launch, result, restartId);
  } catch (reason) {
    const stopped = { ...launch, status: 'stopped' as const, ports: [] };
    stoppedRows.set(launch.rowId, stopped);
    updateVisibleLaunch(stopped);
    actionErrors.value = {
      ...actionErrors.value,
      [launch.rowId]: reason instanceof Error ? reason.message : 'Не удалось запустить проект.',
    };
  } finally {
    busyId.value = '';
  }
}

function addStartedProject(settings: LaunchSettings, result: StartedProject) {
  const rowId = crypto.randomUUID();
  const name = result.projectName || `npm run dev · PID ${result.pid}`;
  settingsByRow[rowId] = settings;
  registerStartedProject({ id: rowId, rowId, name, status: 'running', ports: [] }, result);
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

    <NewProjectLaunch @started="addStartedProject" />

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
              <LaunchSettingsForm
                v-else
                v-model:cwd="settingsFor(launch.rowId).cwd"
                v-model:args="settingsFor(launch.rowId).args"
                v-model:env="settingsFor(launch.rowId).env"
                :busy="busyId === launch.rowId"
                @submit="startLaunch(launch)"
              />
              <p v-if="actionErrors[launch.rowId]" class="row-error" role="alert">{{ actionErrors[launch.rowId] }}</p>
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
