import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type ThinkingEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type ThinkingCapability = {
  options: ThinkingEffort[];
  default_effort: ThinkingEffort | null;
  notice?: string | null;
};

interface ThinkingEffortState {
  effort: ThinkingEffort;
  legacyEffort: boolean;
  setEffort: (effort: ThinkingEffort) => void;
}

export const useThinkingEffortStore = create<ThinkingEffortState>()(
  persist(
    (set) => ({
      effort: 'medium',
      legacyEffort: false,
      setEffort: (effort) => set({ effort, legacyEffort: false }),
    }),
    {
      name: 'angelbot-thinking-effort',
      version: 1,
      migrate: (stored) => {
        const effort = (stored as Partial<ThinkingEffortState> | undefined)?.effort;
        if (effort === 'low' || effort === 'medium' || effort === 'high') {
          return { effort, legacyEffort: true };
        }
        return { effort: 'medium', legacyEffort: false };
      },
    }
  )
);
