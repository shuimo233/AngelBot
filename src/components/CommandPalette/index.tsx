import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigationStore } from '$stores/navigation';
import { useWorkspacesStore } from '$stores/workspaces';
import { normalizeProjectSearch, projectsByRecentUse } from '$lib/project-search';
import { useDialogFocus } from '$lib/useDialogFocus';
import { settingsNavItems } from '../Settings/components/SettingsIcons';
import './CommandPalette.css';

type CommandCategory = 'workspace' | 'navigate' | 'action' | 'settings';

interface Command {
  id: string;
  label: string;
  description?: string;
  keywords?: string;
  icon?: React.ReactNode;
  category: CommandCategory;
  action: () => void | boolean | Promise<void | boolean>;
}

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: (reason: 'selected' | 'dismissed') => void;
  onWorkspaceOpened?: (workspaceId: string) => void;
}

const CATEGORY_ORDER: CommandCategory[] = ['workspace', 'navigate', 'action', 'settings'];
const PROJECT_RESULT_LIMIT = 20;
const CATEGORY_LABEL: Record<CommandCategory, string> = {
  workspace: '工作区',
  navigate: '功能',
  action: '操作',
  settings: '设置',
};

const SearchIcon = () => (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <circle cx="11" cy="11" r="8" />
    <line x1="21" y1="21" x2="16.65" y2="16.65" />
  </svg>
);

export function CommandPalette({ isOpen, onClose, onWorkspaceOpened }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [runningCommandId, setRunningCommandId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const dialogRef = useDialogFocus<HTMLElement>({
    isOpen, onClose: () => onClose('dismissed'), initialFocusSelector: '#command-palette-input',
  });
  const resultsRef = useRef<HTMLDivElement>(null);
  const generationRef = useRef(0);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const activeWorkspaceId = useWorkspacesStore((state) => state.activeWorkspaceId);
  const recentProjectIds = useWorkspacesStore((state) => state.recentProjectIds);
  const openWorkspace = useWorkspacesStore((state) => state.openWorkspace);
  const setPage = useNavigationStore((state) => state.setPage);

  const commands: Command[] = useMemo(() => [
    ...[...workspaces.filter(({ kind }) => kind === 'personal'), ...projectsByRecentUse(workspaces, recentProjectIds)].map((workspace) => ({
      id: `workspace-${workspace.id}`,
      label: workspace.kind === 'personal' ? 'AngelBot 日常' : workspace.name,
      description: workspace.kind === 'personal'
        ? '个人事务、提醒与跨项目入口'
        : workspace.rootPath ?? '项目主对话',
      category: 'workspace' as const,
      action: async () => {
        const navigation = useNavigationStore.getState();
        const generation = generationRef.current;
        // Selecting the current workspace must also supersede an older opening.
        const accepted = await openWorkspace(workspace.id);
        if (!accepted || navigation !== useNavigationStore.getState() || generation !== generationRef.current) return false;
        setPage('chat');
        onWorkspaceOpened?.(workspace.id);
        return true;
      },
    })),
    {
      id: 'navigate-projects',
      label: '全部项目',
      description: '按名称或路径筛选',
      category: 'navigate',
      action: () => setPage('projects'),
    },
    {
      id: 'navigate-automations',
      label: '自动化',
      description: '查看提醒、定时任务与运行记录',
      category: 'navigate',
      action: () => setPage('tasks'),
    },
    {
      id: 'navigate-knowledge',
      label: '资料库',
      description: '管理 AngelBot 可引用的个人资料',
      category: 'navigate',
      action: () => setPage('knowledge'),
    },
    {
      id: 'action-new-project',
      label: '打开项目文件夹',
      description: '从本机文件夹创建或重新打开项目',
      category: 'action',
      action: () => { window.dispatchEvent(new CustomEvent('new-project')); },
    },
    ...settingsNavItems.map(({ id, label, keywords, icon }) => ({
      id: `settings-${id}`,
      label,
      icon,
      keywords: `${CATEGORY_LABEL.settings} ${keywords ?? ''}`,
      category: 'settings' as const,
      action: () => { window.dispatchEvent(new CustomEvent('open-settings', { detail: id })); },
    })),
  ], [onWorkspaceOpened, openWorkspace, recentProjectIds, setPage, workspaces]);

  const filteredCommands = useMemo(() => {
    const search = normalizeProjectSearch(query);
    if (!search) return commands;
    return commands.filter(({ label, description, keywords }) =>
      normalizeProjectSearch(`${label} ${description ?? ''} ${keywords ?? ''}`).includes(search));
  }, [commands, query]);

  const { groupedCommands, visibleCommands, truncatedWorkspaces } = useMemo(() => {
    let workspaceCount = 0;
    const byCategory = new Map<CommandCategory, Command[]>();
    for (const command of filteredCommands) {
      if (command.category === 'workspace' && ++workspaceCount > PROJECT_RESULT_LIMIT) continue;
      const group = byCategory.get(command.category);
      if (group) group.push(command);
      else byCategory.set(command.category, [command]);
    }
    const groupedCommands = CATEGORY_ORDER.flatMap((category) => {
      const commands = byCategory.get(category);
      return commands ? [{ category, commands }] : [];
    });
    return { groupedCommands, visibleCommands: groupedCommands.flatMap(({ commands }) => commands),
      truncatedWorkspaces: workspaceCount > PROJECT_RESULT_LIMIT };
  }, [filteredCommands]);
  const selectedIndex = Math.max(0, visibleCommands.findIndex(command => command.id === highlightedId));
  const selectedCommand = visibleCommands[selectedIndex];
  const selectedId = selectedCommand?.id;

  useEffect(() => {
    if (!isOpen) return undefined;
    ++generationRef.current;
    setQuery('');
    setHighlightedId(null);
    setActionError('');
    setRunningCommandId(null);
    return () => {
      ++generationRef.current;
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && highlightedId !== (selectedId ?? null)) setHighlightedId(selectedId ?? null);
  }, [isOpen, highlightedId, selectedId]);

  useEffect(() => {
    if (!isOpen || !selectedId) return;
    resultsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [isOpen, selectedId, selectedIndex]);

  const execute = async (command: Command) => {
    if (runningCommandId) return;
    setRunningCommandId(command.id);
    setActionError('');
    const generation = generationRef.current;
    try {
      const accepted = await command.action();
      if (generation === generationRef.current && accepted !== false) onClose('selected');
    } catch (reason) {
      if (generation === generationRef.current) setActionError(reason instanceof Error ? reason.message : `无法执行“${command.label}”`);
    } finally {
      if (generation === generationRef.current) setRunningCommandId(null);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (visibleCommands.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlightedId(visibleCommands[(selectedIndex + 1) % visibleCommands.length].id);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlightedId(visibleCommands[(selectedIndex - 1 + visibleCommands.length) % visibleCommands.length].id);
    } else if (event.key === 'Enter' && selectedCommand) {
      event.preventDefault();
      void execute(selectedCommand);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="command-palette-overlay" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose('dismissed');
    }}>
      <section ref={dialogRef} className="command-palette" role="dialog" aria-modal="true" aria-labelledby="command-palette-title">
        <div className="command-palette-input-wrapper">
          <SearchIcon />
          <label id="command-palette-title" className="sr-only" htmlFor="command-palette-input">快速切换</label>
          <input
            id="command-palette-input"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            className="command-palette-input"
            placeholder="搜索项目、功能或设置"
            autoComplete="off"
            aria-controls="command-palette-results"
            aria-activedescendant={selectedId ? `command-${selectedId}` : undefined}
            value={query}
            onChange={(event) => { setQuery(event.target.value); setHighlightedId(null); setActionError(''); }}
            onKeyDown={handleKeyDown}
          />
          <kbd className="command-palette-hint">Esc</kbd>
        </div>

        {actionError && <div className="command-palette-error" role="alert">{actionError}<span>请重试，或从左侧工作区列表打开。</span></div>}

        <div id="command-palette-results" ref={resultsRef} className="command-palette-results" role="listbox" aria-label="快速切换结果">
          {filteredCommands.length === 0 ? (
            <div className="command-palette-empty">
              <strong>没有找到“{query.trim()}”</strong>
              <span>试试项目名称、“自动化”、“模型”或“MCP”。</span>
            </div>
          ) : groupedCommands.map((group) => (
            <div key={group.category} className="command-palette-group" data-category={group.category} role="group" aria-label={CATEGORY_LABEL[group.category]}>
              <div className="command-palette-group-label">{CATEGORY_LABEL[group.category]}</div>
              {group.commands.map((command) => {
                const selected = command.id === selectedId;
                const running = runningCommandId === command.id;
                return (
                  <div
                    key={command.id}
                    id={`command-${command.id}`}
                    className={`command-item${selected ? ' selected' : ''}`}
                    aria-disabled={Boolean(runningCommandId)}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => void execute(command)}
                    onMouseEnter={() => { if (!runningCommandId) setHighlightedId(command.id); }}
                    role="option"
                    aria-selected={selected}
                  >
                    {command.icon && <span className="command-item-icon" aria-hidden="true">{command.icon}</span>}
                    <span className="command-item-label">{running ? '正在打开…' : command.label}</span>
                    {command.description && <span className="command-item-description">{command.description}</span>}
                    {command.id === `workspace-${activeWorkspaceId}` && <span className="command-item-state">当前</span>}
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        <footer className="command-palette-footer">
          <span><kbd>↑↓</kbd> 选择</span>
          <span><kbd>Enter</kbd> 打开</span>
          {truncatedWorkspaces
            ? <span className="command-palette-footer-note command-palette-limit">前 {PROJECT_RESULT_LIMIT} 个工作区，可继续筛选</span>
            : <span className="command-palette-footer-note">Ctrl+K 随时呼出</span>}
        </footer>
      </section>
    </div>
  );
}
