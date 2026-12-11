<script setup lang="ts">
import { ref } from 'vue';
import LaunchSettingsForm from './LaunchSettingsForm.vue';
import { requestStart, type LaunchSettings, type StartedProject } from './project-start';

const emit = defineEmits<{ started: [settings: LaunchSettings, result: StartedProject] }>();
const settings = ref<LaunchSettings | null>(null);
const error = ref('');
const starting = ref(false);
const picking = ref(false);

function openForm() {
  error.value = '';
  settings.value = { cwd: '', args: '', env: '' };
}

function closeForm() {
  settings.value = null;
}

async function pickFolder() {
  const draft = settings.value;
  if (!draft || picking.value || starting.value) return;
  picking.value = true;
  error.value = '';
  try {
    const response = await fetch('/api/project-folder', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    const result = await response.json().catch(() => ({})) as { cwd?: string | null; message?: string };
    if (!response.ok || result.cwd === undefined) {
      throw new Error(result.message ?? 'Не удалось открыть окно выбора папки.');
    }
    if (result.cwd !== null) draft.cwd = result.cwd;
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : 'Не удалось открыть окно выбора папки.';
  } finally {
    picking.value = false;
  }
}

async function startProject() {
  const draft = settings.value;
  if (!draft || starting.value || picking.value) return;
  starting.value = true;
  error.value = '';
  try {
    const result = await requestStart(draft);
    emit('started', { ...draft }, result);
    closeForm();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : 'Не удалось запустить проект.';
  } finally {
    starting.value = false;
  }
}
</script>

<template>
  <div class="project-launch">
    <button v-if="!settings" class="button button--start" type="button" @click="openForm">Запустить проект</button>
    <template v-else>
      <LaunchSettingsForm
        v-model:cwd="settings.cwd"
        v-model:args="settings.args"
        v-model:env="settings.env"
        :busy="starting"
        :picking="picking"
        @submit="startProject"
      >
        <template #folder-picker>
          <button class="button button--secondary" type="button" :disabled="picking || starting" @click="pickFolder">
            {{ picking ? 'Ожидаем выбора папки…' : 'Выбрать папку…' }}
          </button>
        </template>
        <template #actions>
          <button class="button button--secondary" type="button" :disabled="picking || starting" @click="closeForm">
            Отмена
          </button>
        </template>
      </LaunchSettingsForm>
      <p v-if="error" class="row-error" role="alert">{{ error }}</p>
    </template>
  </div>
</template>
