/** Match the existing daily scheduler; never downgrade an unsupported frequency. */
export function normalizeDailySchedule(value: string): string | null {
  const match = value.trim().match(/^(?:每天\s*)?([01]?\d|2[0-3]):([0-5]\d)$/);
  return match ? `每天 ${match[1].padStart(2, '0')}:${match[2]}` : null;
}

export function previewNextDailyRun(value: string, now = new Date()): Date | null {
  const normalized = normalizeDailySchedule(value);
  if (!normalized) return null;
  const [hour, minute] = normalized.slice(-5).split(':').map(Number);
  for (let offset = 0; offset < 3; offset++) {
    const runAt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, hour, minute);
    if (runAt > now && runAt.getHours() === hour && runAt.getMinutes() === minute) return runAt;
  }
  return null;
}

export function formatScheduleTime(value?: number | null, now = new Date()): string {
  if (value == null) return '等待设置';
  const date = new Date(value * 1000);
  if (!Number.isFinite(date.getTime())) return '时间待核对';
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const sameDay = (other: Date) => date.getFullYear() === other.getFullYear()
    && date.getMonth() === other.getMonth() && date.getDate() === other.getDate();
  if (sameDay(now)) return `今天 ${time}`;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (sameDay(tomorrow)) return `明天 ${time}`;
  const year = date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}年`;
  return `${year}${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}
