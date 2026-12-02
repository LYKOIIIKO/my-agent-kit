<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';

type Launch = {
  id: string;
  name: string;
  status: 'running' | 'stopped';
  ports: number[];
};

const launches = ref<Launch[]>([]);
const loading = ref(true);
const error = ref('');
const actionErrors = ref<Record<string, string>>({});
const busyId = ref('');
const confirmingId = ref('');
const stoppedRows = new Map<string, Launch>();
let timer: number | undefined;
let changeVersion = 0;

async function refresh() {
  const requestVersion = changeVersion;
  try {
    const response = await fetch('/api/launches', { cache: 'no-store' });
    if (!response.ok) throw new Error('Не удалось получить список запусков.');
    const discovered = await response.json() as Launch[];
    if (requestVersion !== changeVersion) return;
    const active = discovered.filter((launch) => !stoppedRows.has(launch.id));
    launches.value = [...active, ...stoppedRows.values()];
    error.value = '';
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : 'Не удалось получить список запусков.';
  } finally {
    loading.value = false;
  }
}

function scheduleRefresh() {
  timer = window.setTimeout(async () => {
    await refresh();
    scheduleRefresh();
  }, 2000);
}

async function requestStop(launch: Launch, mode: 'graceful' | 'force') {
  busyId.value = launch.id;
  delete actionErrors.value[launch.id];
  try {
    const response = await fetch(`/api/launches/${encodeURIComponent(launch.id)}/stop`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(mode === 'force' ? { mode, confirm: true } : { mode }),
    });
    const result = await response.json().catch(() => ({})) as { status?: string; message?: string };
    if (response.status === 409 && result.status === 'force_required') {
      confirmingId.value = launch.id;
      return;
    }
    if (!response.ok || result.status !== 'stopped') {
      throw new Error(result.message ?? 'Не удалось остановить запуск.');
    }
    changeVersion += 1;
    const stopped = { ...launch, status: 'stopped' as const };
    stoppedRows.set(launch.id, stopped);
    launches.value = launches.value.map((item) => item.id === launch.id ? stopped : item);
    confirmingId.value = '';
  } catch (reason) {
    actionErrors.value = {
      ...actionErrors.value,
      [launch.id]: reason instanceof Error ? reason.message : 'Не удалось остановить запуск.',
    };
  } finally {
    busyId.value = '';
  }
}

function stopLaunch(launch: Launch) { void requestStop(launch, 'graceful'); }
function confirmForceStop(launch: Launch) { void requestStop(launch, 'force'); }
function cancelForceStop() { confirmingId.value = ''; }

onMounted(() => {
  void refresh().finally(scheduleRefresh);
});

onUnmounted(() => {
  if (timer !== undefined) window.clearInterval(timer);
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
          <tr v-for="launch in launches" :key="launch.id">
            <td class="name">{{ launch.name }}</td>
            <td>
              <span class="status" :class="`status--${launch.status}`">
                {{ launch.status === 'running' ? 'Работает' : 'Остановлен' }}
              </span>
            </td>
            <td>{{ launch.ports.length > 0 ? launch.ports.join(', ') : '—' }}</td>
            <td>
              <button v-if="launch.status === 'running'" class="button button--stop" :disabled="busyId === launch.id" type="button" @click="stopLaunch(launch)">
                {{ busyId === launch.id ? 'Останавливаем…' : 'Остановить' }}
              </button>
              <span v-else class="muted">—</span>
              <p v-if="actionErrors[launch.id]" class="row-error">{{ actionErrors[launch.id] }}</p>
              <div v-if="confirmingId === launch.id" class="confirm" role="dialog" aria-label="Подтвердите принудительную остановку">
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
