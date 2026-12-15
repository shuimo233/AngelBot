import type { AutomationRunSummary, MaaTaskReceipt, MaaTaskResults, MaaTaskStatus } from '$lib/commands/automation';

type WorkspaceAction = '确认' | '继续处理' | '查看结果' | '查看进度';

type AutomationOutcome = {
  label: string;
  state: 'completed' | 'verify' | 'attention' | 'pending' | 'neutral';
  guidance?: string;
  workspaceAction?: WorkspaceAction;
  unconfirmedTaskCount?: number;
};

const maaTaskNames = new Map([
  ['StartUp', '启动游戏'], ['CloseDown', '关闭游戏'], ['Fight', '刷理智'],
  ['Recruit', '自动公招'], ['Infrast', '基建换班'], ['Mall', '信用收支'],
  ['Award', '领取奖励'], ['Roguelike', '集成战略'], ['Copilot', '自动作战'],
  ['SSSCopilot', '保全派驻'], ['ParadoxCopilot', '悖论模拟'], ['Depot', '仓库识别'],
  ['OperBox', '干员识别'], ['Reclamation', '生息演算'],
]);

const maaTaskStatus: Record<MaaTaskStatus, string> = {
  completed: 'MAA 报告完成',
  failed: 'MAA 报告失败',
  unconfirmed: '未收到结束结果',
};

export function maaTaskName(task: MaaTaskReceipt): string {
  return task.chain ? maaTaskNames.get(task.chain) ?? task.chain : `任务 #${task.taskId}`;
}

export function maaTaskResultLabel(task: MaaTaskReceipt): string {
  return maaTaskStatus[task.status];
}

export function maaTaskSummary(results?: MaaTaskResults): string | undefined {
  if (!results?.items.length) return undefined;
  const attention = results.items.filter(task => task.status !== 'completed');
  const tasks = attention.length ? attention : results.items;
  const first = tasks.slice(0, 3);
  const remainder = tasks.length - first.length;
  return [
    ...first.map(task => `${maaTaskName(task)}（${maaTaskResultLabel(task)}）`),
    remainder > 0 ? `其余 ${remainder} 项见运行记录` : undefined,
    results.omitted > 0 ? `另有 ${results.omitted} 项超出记录上限` : undefined,
  ].filter(Boolean).join('、');
}

/** A newer missed slot can take precedence over retained, settled evidence. */
export function shouldPrioritizeMissedSlot(
  lastMissedAt: number | null | undefined,
  state?: AutomationOutcome['state'],
): boolean {
  return lastMissedAt != null && state !== 'pending' && state !== 'attention';
}

export function automationOutcome(executorKind: string, run: AutomationRunSummary): AutomationOutcome {
  const maa = executorKind === 'maa';
  const local = maa || executorKind === 'script';
  const agent = executorKind === 'agent';
  const reminder = executorKind === 'notification';
  if (maa && run.status === 'update_pending') {
    return { label: '等待 MAA 更新', state: 'attention' };
  }
  switch (run.status) {
    case 'queued':
      return { label: '排队中', state: 'pending' };
    case 'running':
      if (agent) return { label: '执行中', state: 'pending', workspaceAction: '查看进度' };
      return { label: run.stopControl === 'requested' ? '正在停止' : '等待运行结果', state: 'pending' };
    case 'awaiting_confirmation':
      return { label: '等待确认', state: 'attention', workspaceAction: agent ? '确认' : undefined };
    case 'attention_required':
      if (run.ownerReviewedAt != null) {
        return { label: '已核对，结果未知', state: 'neutral' };
      }
      return {
        label: '结果未知', state: 'attention',
        guidance: maa ? '请确认 MAA 队列是否已结束。' : local ? '请确认脚本是否已结束。' : '请确认本次运行是否已结束。',
      };
    case 'needs_attention':
      return {
        label: '需要处理', state: 'attention', workspaceAction: agent ? '继续处理' : undefined,
        guidance: reminder ? '请检查 Windows 通知设置。需要时可手动提醒。' : undefined,
      };
    case 'failed':
      if (maa) {
        // Older runs can retain the queue's terminal summary without per-task receipts.
        const hasFailedTask = run.maaTasks?.items.some(task => task.status === 'failed')
          || run.summary.startsWith('MAA 队列已结束，部分任务失败；');
        return hasFailedTask
          ? { label: 'MAA 有任务失败', state: 'attention', guidance: '请到 MAA 查看失败项。' }
          : { label: 'MAA 执行失败', state: 'attention', guidance: '请查看本次运行记录。' };
      }
      return {
        label: '执行失败', state: 'attention', workspaceAction: agent ? '继续处理' : undefined,
        guidance: local ? '请查看运行记录并核对实际结果。' : undefined,
      };
    case 'timed_out':
      return { label: '已超时', state: 'attention', guidance: '请核对实际结果后再重试。' };
    case 'interrupted':
      return { label: '已中断', state: 'attention', workspaceAction: agent ? '继续处理' : undefined,
        guidance: agent ? undefined : '请核对实际结果后再重试。' };
    case 'completed':
      if (agent) return { label: '已完成', state: 'completed', workspaceAction: '查看结果' };
      if (reminder) return { label: '提醒已触发', state: 'neutral', guidance: '请查看 Windows 通知确认是否收到。' };
      if (maa && run.maaTasks?.items.length) {
        const unconfirmed = run.maaTasks.items.filter(task => task.status === 'unconfirmed').length;
        return unconfirmed
          ? { label: '队列已结束', state: 'verify', guidance: '请到 MAA 查看未确认项。', unconfirmedTaskCount: unconfirmed }
          : { label: '队列已结束', state: 'neutral' };
      }
      return {
        label: maa ? '队列已结束' : local ? '脚本已结束' : '执行已结束', state: 'verify',
        guidance: maa ? '请到 MAA 核对游戏结果。' : '请核对实际结果。',
      };
    case 'cancelled':
      return { label: local ? '已停止' : '已取消', state: 'neutral', guidance: local ? '已发生的操作不会撤回。' : undefined };
    case 'skipped':
      return { label: reminder ? '本次未发送' : '未启动', state: 'neutral', guidance: reminder ? '通知已关闭，需要时可手动提醒。' : undefined };
    case 'missed':
      return { label: '已错过', state: 'neutral' };
    default:
      return { label: '状态待核对', state: 'verify' };
  }
}

export function delayedReminderPlannedAt(executorKind: string, run: AutomationRunSummary): number | undefined {
  return executorKind === 'notification' && run.scheduledAt != null && run.startedAt - run.scheduledAt >= 60
    ? run.scheduledAt : undefined;
}

export function automationExitCode(run: AutomationRunSummary): string | undefined {
  return run.exitCode == null ? undefined : `退出码 ${run.exitCode}`;
}
