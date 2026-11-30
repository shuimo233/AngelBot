import { describe, expect, it } from 'vitest';
import { formatScheduleTime, normalizeDailySchedule, previewNextDailyRun } from './dailySchedule';

describe('daily scheduler input', () => {
  it.each([['9:00', '每天 09:00'], ['每天 18:30', '每天 18:30'], [' 00:00 ', '每天 00:00']])('normalizes %s without changing the frequency', (input, expected) => {
    expect(normalizeDailySchedule(input)).toBe(expected);
  });
  it.each(['每周一 09:00', '工作日 09:00', '明天 09:00', '24:00', '12:60', '每天 9:00 运行脚本'])('rejects unsupported or ambiguous input: %s', input => {
    expect(normalizeDailySchedule(input)).toBeNull();
  });
});

it('shows the next local daily slot and advances to tomorrow once the time has passed', () => {
  expect(previewNextDailyRun('09:00', new Date(2026, 10, 15, 8, 59))).toEqual(new Date(2026, 10, 15, 9));
  expect(previewNextDailyRun('09:00', new Date(2026, 10, 15, 9))).toEqual(new Date(2026, 10, 16, 9));
  expect(previewNextDailyRun('每周一 09:00')).toBeNull();
});

it('formats card timestamps with a local day and minute precision', () => {
  const now = new Date(2026, 11, 31, 17);
  const at = (date: Date) => date.getTime() / 1000;
  expect(formatScheduleTime(at(new Date(2026, 11, 31, 18, 3, 42)), now)).toBe('今天 18:03');
  expect(formatScheduleTime(at(new Date(2027, 0, 1, 8)), now)).toBe('明天 08:00');
  expect(formatScheduleTime(at(new Date(2027, 0, 2, 8)), now)).toBe('2027年1月2日 08:00');
});
