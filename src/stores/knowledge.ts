import { create } from 'zustand';
import type { RustMemory } from '$lib/commands/memory';

export interface KnowledgeEntry {
  id: string;
  content: string;
  category: string;
  importance: number;
  source: string;
  createdAt: number;
  updatedAt: number;
  scope: string;
  isPermanent: boolean;
  forgetStage: string;
}

interface KnowledgeState {
  entries: KnowledgeEntry[];
  isLoading: boolean;
  hasLoaded: boolean;
  error: string | null;
  query: string;
  setQuery: (q: string) => void;
  loadKnowledge: (readMemories?: () => Promise<RustMemory[]>) => Promise<void>;
}

let loadVersion = 0;
export const useKnowledgeStore = create<KnowledgeState>((set) => ({
  entries: [],
  isLoading: false,
  hasLoaded: false,
  error: null,
  query: '',

  setQuery: (q) => set({ query: q }),

  loadKnowledge: async (readMemories) => {
    const version = ++loadVersion;
    set({ isLoading: true, error: null });
    try {
      const read = readMemories ?? (await import('$lib/commands/memory')).getMemories;
      const all = await read();
      const knowledge = all
        .filter((m) => m.category === 'knowledge' || m.source === 'knowledge')
        .map((m) => ({
          id: m.id,
          content: m.content,
          category: m.category,
          importance: m.importance,
          source: m.source,
          createdAt: m.created_at,
          updatedAt: m.updated_at,
          scope: m.scope,
          isPermanent: m.is_permanent,
          forgetStage: m.forget_stage,
        }));
      if (version !== loadVersion) return;
      set({ entries: knowledge, isLoading: false, hasLoaded: true });
    } catch (err) {
      if (version !== loadVersion) return;
      set({ error: err instanceof Error ? err.message : 'Failed to load', isLoading: false, hasLoaded: false });
    }
  },
}));
