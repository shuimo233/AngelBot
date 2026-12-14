import { create } from 'zustand';

export type AppPage = 'chat' | 'projects' | 'memory' | 'tasks' | 'knowledge' | 'persona';
export type LibraryDestination = 'persona' | 'facts' | 'constraints';
export interface AutomationTarget { automationId: string; workspaceId: string; showHistory?: boolean; runId?: string; }

interface NavigationState {
  currentPage: AppPage;
  libraryTarget: { tab: LibraryDestination } | null;
  openLibrary: (tab: LibraryDestination) => void;
  automationTarget: AutomationTarget | null;
  setPage: (page: AppPage) => void;
  openAutomation: (target: AutomationTarget) => void;
}

export const useNavigationStore = create<NavigationState>((set) => ({
  currentPage: 'chat',
  automationTarget: null,
  libraryTarget: null,
  setPage: page => set({ currentPage: page, automationTarget: null, libraryTarget: null }),
  openLibrary: tab => set({ currentPage: 'knowledge', libraryTarget: { tab }, automationTarget: null }),
  openAutomation: target => set({ currentPage: 'tasks', automationTarget: { ...target }, libraryTarget: null }),
}));
