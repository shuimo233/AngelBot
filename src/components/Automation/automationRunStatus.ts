import { automationOutcome } from '$lib/automation-outcome';
import type { Automation, AutomationRunSummary } from '$lib/commands/automation';

export function automationRunStatus(item: Automation, run: AutomationRunSummary) {
  const outcome = automationOutcome(item.executorKind, run);
  // We can verify that a text result was generated, not that a script's
  // intended external side effect succeeded.
  if (item.executorKind === 'script' && item.modelInstruction && run.status === 'completed' && run.exitCode === 0) {
    return { ...outcome, label: '已整理输出', state: 'completed' as const, tone: 'enabled', guidance: undefined };
  }
  if (run.status === 'attention_required' && run.ownerReviewedAt == null) {
    return { ...outcome, label: '结果待核对', tone: 'verify' };
  }
  const tone = outcome.state === 'completed' ? 'enabled'
    : outcome.state === 'attention' && run.status !== 'failed' ? 'verify' : outcome.state;
  return { ...outcome, tone };
}
