<script setup lang="ts">
const cwd = defineModel<string>('cwd', { required: true });
const args = defineModel<string>('args', { required: true });
const env = defineModel<string>('env', { required: true });
defineProps<{ busy: boolean; picking?: boolean }>();
defineEmits<{ submit: [] }>();
</script>

<template>
  <form class="start-settings" @submit.prevent="$emit('submit')">
    <label>Рабочая папка
      <input v-model="cwd" type="text" autocomplete="off" placeholder="C:\projects\my-app" :disabled="busy || picking">
    </label>
    <slot name="folder-picker" />
    <label>Аргументы (по одному в строке)
      <textarea v-model="args" rows="2" :placeholder="'--host\n127.0.0.1'" :disabled="busy"></textarea>
    </label>
    <label>Переменные окружения (KEY=VALUE)
      <textarea v-model="env" rows="2" placeholder="PORT=3000" :disabled="busy"></textarea>
    </label>
    <div class="start-settings__actions">
      <button class="button button--start" :disabled="busy || picking" type="submit">
        {{ busy ? 'Запускаем…' : 'Запустить' }}
      </button>
      <slot name="actions" />
    </div>
  </form>
</template>
