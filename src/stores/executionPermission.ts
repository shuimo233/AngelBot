import { create } from 'zustand';
import {
  getAgentExecutionPermission,
  setAgentExecutionPermission,
  getSessionExecutionPermission,
  setSessionExecutionPermission,
  type AgentExecutionPermission,
} from '$lib/commands/settings';

interface SessionPermission {
  // undefined means unresolved, null means the user chose to inherit.
  override?: AgentExecutionPermission | null;
  status: 'loading' | 'ready' | 'saving' | 'error';
}

interface ExecutionPermissionState {
  sessions: Record<string, SessionPermission | undefined>;
  loadSession: (id: string) => Promise<boolean>;
  saveSession: (id: string, next: AgentExecutionPermission | null) => Promise<boolean>;
  permission: AgentExecutionPermission | null;
  loading: boolean;
  saving: boolean;
  error: string | null;
  load: (refresh?: boolean) => Promise<boolean>;
  save: (permission: AgentExecutionPermission) => Promise<boolean>;
}

function sessionChange(id: string, entry: SessionPermission) {
  return (state: ExecutionPermissionState) => ({ sessions: { ...state.sessions, [id]: entry } });
}

let pendingLoad: Promise<boolean> | null = null;

export const useExecutionPermissionStore = create<ExecutionPermissionState>((set, get) => ({
  sessions: {},
  loadSession: async (id) => {
    if (!id) return false;
    const previous = get().sessions[id];
    if (previous?.status === 'loading' || previous?.status === 'saving') return true;
    set(sessionChange(id, { status: 'loading' }));
    try {
      const override = await getSessionExecutionPermission(id);
      set(sessionChange(id, { override, status: 'ready' }));
      return true;
    } catch {
      set(sessionChange(id, { status: 'error' }));
      return false;
    }
  },
  saveSession: async (id, next) => {
    const current = get().sessions[id];
    if (!id || current?.override === undefined || current.status === 'saving' || current.status === 'loading') return false;
    if (current.override === next) {
      set(sessionChange(id, { override: next, status: 'ready' }));
      return true;
    }
    set(sessionChange(id, { ...current, status: 'saving' }));
    try {
      const override = await setSessionExecutionPermission(id, next);
      set(sessionChange(id, { override, status: 'ready' }));
      return true;
    } catch {
      set(sessionChange(id, { ...current, status: 'error' }));
      return false;
    }
  },
  permission: null,
  loading: true,
  saving: false,
  error: null,
  load: (refresh = false) => {
    if (get().saving || (!refresh && get().permission !== null)) return Promise.resolve(true);
    if (pendingLoad) return pendingLoad;
    set({ loading: true, error: null });
    pendingLoad = (async () => {
      try {
        set({ permission: await getAgentExecutionPermission(), error: null });
        return true;
      } catch (reason) {
        set({ permission: null, error: reason instanceof Error ? reason.message : String(reason) });
        return false;
      } finally {
        set({ loading: false });
        pendingLoad = null;
      }
    })();
    return pendingLoad;
  },
  save: async (next) => {
    if (get().permission === null || get().loading || get().saving) return false;
    if (next === get().permission) return true;
    set({ saving: true, error: null });
    try {
      set({ permission: await setAgentExecutionPermission(next), error: null });
      return true;
    } catch (reason) {
      set({ error: reason instanceof Error ? reason.message : String(reason) });
      return false;
    } finally {
      set({ saving: false });
    }
  },
}));
