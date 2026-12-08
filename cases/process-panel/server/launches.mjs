export function normalizeLaunches(value) {
  if (!Array.isArray(value)) return value && typeof value === 'object' ? [value] : [];
  return value.filter((launch) => launch && typeof launch === 'object');
}

export function toPublicLaunch(launch) {
  const pid = Number(launch.npmPid ?? String(launch.id ?? '').split('-')[0]);
  const name = typeof launch.projectName === 'string' && launch.projectName.trim()
    ? launch.projectName.trim()
    : `npm run dev · PID ${pid}`;

  return {
    id: String(launch.id),
    name,
    status: 'running',
    ports: Array.from(new Set((Array.isArray(launch.ports) ? launch.ports : [])
      .map(Number).filter((port) => Number.isInteger(port) && port > 0))),
  };
}
