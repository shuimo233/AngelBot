import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface ReceiptNotices {
  seen: Record<string, string>;
  acknowledge: (workspaceId: string, automationId: string, runId: string) => void;
}

export const receiptNoticeKey = (workspaceId: string, automationId: string) => JSON.stringify([workspaceId, automationId]);

/** Remember one viewed or dismissed receipt per task, independently of its execution status. */
export const useReceiptNotices = create<ReceiptNotices>()(persist((set) => ({
  seen: {},
  acknowledge: (workspaceId, automationId, runId) => set(state => {
    const key = receiptNoticeKey(workspaceId, automationId);
    return state.seen[key] === runId ? state : { seen: { ...state.seen, [key]: runId } };
  }),
}), { name: 'angelbot-automation-receipt-notices' }));
