import { useMemo } from 'react';
import { useWorkspacesStore } from '$stores/workspaces';
import type { Workspace } from '$lib/commands/workspace';
import { memoryOverviewScopeLabel } from './memoryPresentation';

export interface ScopeOption {
  id: string;
  name: string;
  detail?: string;
  path?: string;
}

const common: ScopeOption[] = [{ id: 'global', name: '通用' }, { id: 'daily', name: '日常' }];
export const allScopes = { id: 'all', name: '全部范围' };

function projectScopes(workspaces: Workspace[]): ScopeOption[] {
  const projects = workspaces.filter(ws => ws.kind === 'project');
  return projects.map(ws => {
    const parts = ws.rootPath?.split(/[\\/]+/).filter(Boolean) ?? [];
    const peers = projects.filter(other => other.name === ws.name && other.id !== ws.id);
    let detail: string | undefined;
    if (peers.length || ['通用', '日常', '全部范围'].includes(ws.name)) {
      // Use the shortest distinct path suffix. Some restored workspaces have no path.
      for (let i = 1; i <= parts.length; i++) {
        const suffix = parts.slice(-i).join('/');
        if (peers.every(peer => peer.rootPath?.split(/[\\/]+/).filter(Boolean).slice(-i).join('/') !== suffix)) {
          detail = suffix;
          break;
        }
      }
      detail ??= ws.id;
    }
    return { id: 'project:' + ws.id, name: ws.name, detail, path: ws.rootPath };
  });
}

export function useMemoryScopes() {
  const workspaces = useWorkspacesStore(state => state.workspaces);
  const active = useWorkspacesStore(state => state.activeWorkspaceId);
  return useMemo(() => {
    const projects = projectScopes(workspaces);
    const options = [...common, ...projects];
    const byId = new Map(options.map(option => [option.id, option]));
    return {
      projects, common,
      current: byId.has('project:' + active) ? 'project:' + active : 'daily',
      has: (id: string) => byId.has(id),
      label(id: string) {
        const option = byId.get(id);
        return option ? [option.name, option.detail].filter(Boolean).join(' · ') : memoryOverviewScopeLabel(id);
      },
    };
  }, [workspaces, active]);
}

export type MemoryScopes = ReturnType<typeof useMemoryScopes>;
