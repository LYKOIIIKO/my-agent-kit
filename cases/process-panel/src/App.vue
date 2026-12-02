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
let timer: number | undefined;

async function refresh() {
  try {
    const response = await fetch('/api/launches', { cache: 'no-store' });
    if (!response.ok) throw new Error('Не удалось получить список запусков.');
    launches.value = await response.json() as Launch[];
    error.value = '';
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : 'Не удалось получить список запусков.';
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  refresh();
  timer = window.setInterval(refresh, 2000);
});

onUnmounted(() => {
  if (timer !== undefined) window.clearInterval(timer);
});
</script>

<template>
  <main class="panel">
    <header class="panel__header">
      <div>
        <p class="eyebrow">LOCAL DEVELOPMENT</p>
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
            <td><span class="muted">—</span></td>
          </tr>
        </tbody>
      </table>
      <p v-else-if="!loading" class="empty">Запущенных процессов нет</p>
    </section>
  </main>
</template>
