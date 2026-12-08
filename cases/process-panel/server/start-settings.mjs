export function parseArguments(value) {
  return value.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

export function parseEnvironment(value) {
  const env = {};
  for (const line of value.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    const separator = line.indexOf('=');
    if (separator <= 0) throw new Error('Переменные окружения укажите в формате KEY=VALUE.');
    const key = line.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Некорректное имя переменной: ${key}`);
    env[key] = line.slice(separator + 1);
  }
  return env;
}
