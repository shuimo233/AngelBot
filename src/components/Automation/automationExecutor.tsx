const executors = new Map([
  ['maa', { label: 'MAA 当前任务队列', glyph: <path d="M8 6.5h8c2.1 0 3.5 1.4 4 3.4l1.3 6.2c.5 2.5-2.2 3.7-3.7 2.1l-2.2-2.4H8.6l-2.2 2.4c-1.5 1.6-4.2.4-3.7-2.1L4 9.9c.5-2 1.9-3.4 4-3.4ZM8.2 9.6v4m-2-2h4m5.9-1.6h.01m2 2.1h.01" /> }],
  ['agent', { label: '助手任务', glyph: <path d="m5.5 19 6.5-15 6.5 15M8 14h8" /> }],
  ['script', { label: '本地脚本', glyph: <><rect x="2.5" y="4.5" width="19" height="15" rx="2.5" /><path d="m6.5 9 3 3-3 3m6.5 0h4" /></> }],
  ['notification', { label: '本地通知', glyph: <path d="M18 9a6 6 0 0 0-12 0c0 5-2.5 7-2.5 7h17S18 14 18 9Zm-8.2 10a2.5 2.5 0 0 0 4.4 0" /> }],
]);

export function automationExecutor(kind: string) {
  return executors.get(kind);
}
