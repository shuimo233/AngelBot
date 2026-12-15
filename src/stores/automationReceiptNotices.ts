import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface ReceiptNotices {
  seen: Record<string, string>;
  acknowledge: (workspaceId: string, automationId: string, runId: string) => void;
}

export const receiptNoticeKey = (workspaceId: string, automationId: string) => JSON.stringify([workspaceId, automationId]);

// These runs are over. Seeing the evidence can retire a chat reminder, never an approval
// or an unknown outcome still waiting for the owner to confirm what actually happened.
export function canDismissReceipt(status: string, unconfirmedTaskCount = 0): boolean {
  return status === 'failed' || status === 'timed_out' || status === 'interrupted'
    || (status === 'completed' && unconfirmedTaskCount > 0);
}

/** Remember one viewed or dismissed receipt per task, independently of its execution status. */
export const useReceiptNotices = create<ReceiptNotices>()(persist((set) => ({
  seen: {},
  acknowledge: (workspaceId, automationId, runId) => set(state => {
    const key = receiptNoticeKey(workspaceId, automationId);
    return state.seen[key] === runId ? state : { seen: { ...state.seen, [key]: runId } };
  }),
}), { name: 'angelbot-automation-receipt-notices' }));
