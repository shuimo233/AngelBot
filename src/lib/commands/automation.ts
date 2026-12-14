import { invoke, isTauriRuntime } from '$lib/invoke';
import { AUTOMATIONS_UPDATED_EVENT } from '$lib/automation-events';

export interface AutomationScriptStep {
  scriptPath: string;
  scriptArgs?: string[];
  workingDir?: string;
}
export interface Automation {
  scriptSteps?: AutomationScriptStep[];
  modelInstruction?: string;
  id:string; title:string; prompt:string; triggerKind:string; triggerValue:string; enabled:boolean; permissionSummary:string; executorKind:string; workspaceId?:string; scriptPath?:string; scriptArgs:string[]; workingDir?:string; timeoutSeconds:number; nextRunAt?:number; lastRunAt?:number; }
export type AutomationNotificationStatus = 'unconfirmed' | 'requested' | 'muted' | 'unavailable';
export type MaaTaskStatus = 'completed' | 'failed' | 'unconfirmed';
export interface MaaTaskReceipt { taskId: number; chain: string | null; status: MaaTaskStatus; }
export interface MaaTaskResults { items: MaaTaskReceipt[]; omitted: number; }
export interface AutomationRunSummary { id:string; status:string; summary:string; exitCode?:number|null; startedAt:number; scheduledAt?:number; stopControl?:'available'|'requested'; notificationStatus?: AutomationNotificationStatus; ownerReviewedAt?:number; maaTasks?: MaaTaskResults; }
export interface AutomationRun extends AutomationRunSummary { output:string; }
export interface AutomationDashboardItem extends Automation { latestRun:AutomationRunSummary|null; lastSkippedAt:number|null; lastMissedAt?:number|null; scheduleRecoveryRunId?:string; maaAutoUpdate?:boolean; }
export interface AutomationRunRequest { automationId: string; runId: string; }
export interface AutomationDashboard { items: AutomationDashboardItem[]; acceptedRequests: AutomationRunRequest[]; }
export const getAutomationDashboard = (pendingRequests: AutomationRunRequest[] = []) =>
  invoke<AutomationDashboard>('get_automation_dashboard', { pendingRequests });
export const getAutomations = () => invoke<Automation[]>('get_automations');
export interface WorkspaceAutomationStatus {
  id: string;
  title: string;
  workspaceId: string;
  executorKind: string;
  triggerKind: string;
  triggerValue: string;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  latestRun: AutomationRunSummary | null;
  lastSkippedAt: number | null;
  lastMissedAt?: number | null;
  mostRecentMissAt?: number | null;
  lastOccurrenceRunId?: string;
  maaConfig: {
    appId: string;
    appDisplayName: string | null;
    launchEmulator: boolean;
    allowAutoUpdate: boolean;
    timeoutSeconds: number;
  } | null;
}
export interface WorkspaceAutomationOverview { items: WorkspaceAutomationStatus[]; truncated: boolean; }
export const getWorkspaceAutomationOverview = (workspaceId: string) =>
  invoke<WorkspaceAutomationOverview>('get_workspace_automation_overview', { workspaceId });
export type CreateAutomationInput = { enabled?: boolean } & Pick<Automation,'scriptSteps'|'modelInstruction'|'title'|'prompt'|'triggerKind'|'triggerValue'|'permissionSummary'|'executorKind'|'workspaceId'|'scriptPath'|'scriptArgs'|'workingDir'|'timeoutSeconds'>;
/** Script paths refer to source files on create, and to authorized managed copies on read. */
export const createAutomation = (input: CreateAutomationInput) => invoke<Automation>('create_automation', input);
export interface CreateMaaAutomationInput {
  title: string;
  triggerValue: string;
  workspaceId: string;
  appId: string;
  launchEmulator: boolean;
  allowAutoUpdate?: boolean;
  timeoutSeconds?: number;
  expectedApp: { executablePath: string; revision: number };
}
export const createMaaAutomation = (input: CreateMaaAutomationInput) => invoke<Automation>('create_maa_automation', { ...input });
export const setMaaAutoUpdate = (id: string, enabled: boolean) => invoke<void>('set_maa_auto_update', { id, enabled });
export const setAutomationEnabled = (id:string, enabled:boolean) => invoke<void>('set_automation_enabled',{id,enabled});
export async function updateAutomationDailyTime(id: string, expectedTriggerValue: string, time: string): Promise<void> {
  await invoke<void>('update_automation_daily_time', { id, expectedTriggerValue, time });
  if (!isTauriRuntime()) window.dispatchEvent(new Event(AUTOMATIONS_UPDATED_EVENT));
}
export const deleteAutomation = (id:string) => invoke<void>('delete_automation',{id});
export type ManualAutomationStart = { status: 'accepted' } | { status: 'rejected'; error: string };
export const runAutomationNow = (id: string, runId: string, expectedUnknownRunId?: string) =>
  invoke<ManualAutomationStart>('run_automation_now', { id, runId, ...(expectedUnknownRunId === undefined ? {} : { expectedUnknownRunId }) });
export const stopAutomationRun = (automationId:string, runId:string) => invoke<void>('stop_automation_run',{id:automationId,runId});
export const restoreAutomationSchedule = (id: string, runId: string) =>
  invoke<void>('restore_automation_schedule', { id, runId });
/** Explicit scan command; periodic scans are owned by the desktop host. */
export const runDueAutomations = () => invoke<number>('run_due_automations');
export const getAutomationRuns = (automationId:string) => invoke<AutomationRun[]>('get_automation_runs',{automationId});
export const getAutomationRunSummaries = (automationId: string) =>
  invoke<AutomationRunSummary[]>('get_automation_runs', { automationId, includeOutput: false });
export const getAutomationRun = (workspaceId: string | undefined, automationId: string, runId: string) =>
  invoke<AutomationRun | null>('get_automation_run', { workspaceId: workspaceId ?? null, automationId, runId });
