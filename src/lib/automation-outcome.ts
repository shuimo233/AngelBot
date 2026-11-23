import type { AutomationRunSummary } from '$lib/commands/automation';

type WorkspaceAction = '确认' | '继续处理' | '查看结果' | '查看进度';

type AutomationOutcome = {
  label: string;
  state: 'completed' | 'verify' | 'attention' | 'pending' | 'neutral';
  guidance?: string;
  workspaceAction?: WorkspaceAction;
};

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
  switch (run.status) {
    case 'queued':
      return { label: '排队中', state: 'pending', guidance: '等待主 Agent 处理' };
    case 'running':
      if (agent) return { label: '执行中', state: 'pending', workspaceAction: '查看进度' };
      if (run.stopControl === 'requested') return { label: '正在停止', state: 'pending', guidance: '正在清理本次运行，等待结束回执。' };
      return {
        label: '已登记，等待结果', state: 'pending',
        guidance: run.stopControl === 'available' ? '停止针对本次运行，暂停影响后续调度。' : '只有开始回执，运行状态待确认。',
      };
    case 'awaiting_confirmation':
      return { label: '等待确认', state: 'attention', workspaceAction: agent ? '确认' : undefined };
    case 'attention_required':
      if (run.ownerReviewedAt != null) {
        return { label: '结果未知 · 已核对', state: 'neutral' };
      }
      return {
        label: '结果未知', state: 'attention',
        guidance: `请核对${maa ? ' MAA 的队列' : local ? '脚本的执行' : '实际'}状态，确认本次已结束。`,
      };
    case 'needs_attention':
      return {
        label: '需要处理', state: 'attention', workspaceAction: agent ? '继续处理' : undefined,
        guidance: reminder ? '请检查 Windows 通知设置。需要时可手动提醒。' : undefined,
      };
    case 'failed':
      return {
        label: maa ? '队列有失败' : '执行失败', state: 'attention', workspaceAction: agent ? '继续处理' : undefined,
        guidance: maa ? '请在 MAA 核对失败项。' : local ? '请检查运行输出和实际结果。' : undefined,
      };
    case 'timed_out':
      return { label: '已超时', state: 'attention', guidance: '请核对实际结果后再重试。' };
    case 'interrupted':
      return { label: '已中断', state: 'attention', workspaceAction: agent ? '继续处理' : undefined,
        guidance: agent ? undefined : '请核对实际结果后再重试。' };
    case 'completed':
      if (agent) return { label: '已完成', state: 'completed', workspaceAction: '查看结果' };
      if (reminder) return { label: '提醒已触发', state: 'neutral', guidance: 'Windows 通知送达情况未知。' };
      return {
        label: maa ? '队列已结束' : local ? '脚本已结束' : '执行已结束', state: 'verify',
        guidance: maa ? '请到 MAA 核对游戏结果。' : '业务结果待核对。',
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
