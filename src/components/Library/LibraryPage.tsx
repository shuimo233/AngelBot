import { useNavigationStore } from '$stores/navigation';
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button, Dialog } from '../../ui';
import { getMemories } from '$lib/commands/memory';
import { useSettingsStore } from '$stores/settings';
import mascot from '../../../artwork/mascot/sd/default-transparent.png';
import { KnowledgePage } from '../Knowledge/KnowledgePage';
import { ActivityPage } from './ActivityPage';
import { ExtensionsPanel, useLibraryConnections } from './ExtensionsPanel';
import { LibraryMemoryPanel, useLibraryMemoryCollection } from './LibraryMemoryPanel';
import { PersonaLibraryPanel } from './PersonaLibraryPanel';
import { useLibrarySkills } from './useLibrarySkills';
import './LibraryPage.css';

type LibraryTab = 'memory' | 'knowledge' | 'skills' | 'connections' | 'persona';
const slots: { id: LibraryTab; label: string; purpose?: string; icon: ReactNode }[] = [
  { id: 'memory', label: '记忆', purpose: '关于我和相处约定', icon: <><path d="M5 19V4a1 1 0 0 1 1-1h13v18H6a2 2 0 0 1 0-4h13"/><path className="library-gold" d="M10 3v8l2-2 2 2V3"/></> },
  { id: 'knowledge', label: '参考资料', icon: <><path d="M12 7c-3-2-6-2-9-2v13c3 0 6 0 9 2 3-2 6-2 9-2V5c-3 0-6 0-9 2zm0 0v13"/><path className="library-gold" d="m6 9 3 1m-3 2 3 1m6-3 3-1"/></> },
  { id: 'skills', label: '技能', purpose: '复用流程', icon: <><path d="m3 21 1-4L18 3l3 3L7 20zm11-14 3 3"/><path className="library-gold" d="M6 1v8M2 5h8m8 9v6m-3-3h6"/></> },
  { id: 'connections', label: '应用连接', purpose: '外部工具', icon: <path d="M11 7 8 4a4 4 0 0 0-6 6l3 3m8 4 3 3a4 4 0 0 0 6-6l-3-3M6 18 18 6" /> },
  { id: 'persona', label: '性格设置', purpose: '回应方式', icon: <path d="M5 17C5 9 11 3 20 3c0 9-6 15-15 14Zm-2 3L14 9M9 20h10" /> },
];

const targetTab = (tab?: string): LibraryTab => tab === 'persona' ? 'persona' : tab ? 'memory' : 'knowledge';

function readSummary({ loading, error }: { loading: boolean; error: string | boolean }, loaded: string) {
  if (error) return '读取失败';
  return loading ? '正在读取…' : loaded;
}

function isEmpty({ loading, error }: { loading: boolean; error: string | boolean }, count: number) {
  return !loading && !error && count === 0;
}

export function LibraryPage() {
  const destination = useNavigationStore(state => state.libraryTarget);
  const [tab, setTab] = useState<LibraryTab>(targetTab(destination?.tab));
  const [recordsOpen, setRecordsOpen] = useState(false);
  const tabId = useId();
  const personaName = useSettingsStore(s => s.activeProfile.name.trim() || 'AngelBot');
  const catalog = useLibrarySkills();
  const connections = useLibraryConnections();
  const pendingMemories = useRef<ReturnType<typeof getMemories> | null>(null);
  const readMemories = useCallback(() => {
    pendingMemories.current ??= getMemories().finally(() => { pendingMemories.current = null; });
    return pendingMemories.current;
  }, []);
  const constraints = useLibraryMemoryCollection('constraints');
  const facts = useLibraryMemoryCollection('facts', readMemories);
  // Mount already reads the catalog. A later settings handoff can follow a write
  // while this page stayed mounted, even if the destination tab hasn't changed.
  const lastDestination = useRef(destination);
  useEffect(() => {
    const refresh = destination !== lastDestination.current;
    lastDestination.current = destination;
    if (!destination) return;
    if (refresh && destination.tab === 'facts') void facts.reload();
    if (refresh && destination.tab === 'constraints') void constraints.reload();
    const nextTab = targetTab(destination.tab);
    setTab(nextTab);
    setRecordsOpen(false);
    const frame = requestAnimationFrame(() => document.getElementById(tabId + '-' + nextTab)?.focus());
    return () => cancelAnimationFrame(frame);
  }, [destination, tabId, facts.reload, constraints.reload]);
  const [knowledge, setKnowledge] = useState({ loading: true, error: false, count: 0 });
  const memories = {
    loading: facts.loading || constraints.loading, error: facts.error || constraints.error,
  };
  const enabledMemory = constraints.items.filter(item => item.enabled).length
    + facts.items.filter(item => item.enabled && item.fact?.scope === 'global').length;
  const enabledSkills = catalog.items.filter(item => item.enabled !== false).length;
  const values: Record<LibraryTab, string> = {
    persona: personaName,
    memory: readSummary(memories, enabledMemory ? '已启用 ' + enabledMemory + ' 条' : '暂无启用记忆'),
    knowledge: readSummary(knowledge, knowledge.count ? `可查阅 ${knowledge.count} 份` : '暂无可查阅资料'),
    skills: readSummary(catalog, enabledSkills ? `已启用 ${enabledSkills} 项` : '暂无启用技能'),
    connections: readSummary(connections, connections.configuredCount
      ? `配置 ${connections.configuredCount} · 启用 ${connections.enabledCount}` : '当前空间暂无连接'),
  };
  const empty: Partial<Record<LibraryTab, boolean>> = {
    memory: isEmpty(memories, facts.items.length + constraints.items.length),
    knowledge: isEmpty(knowledge, knowledge.count),
    skills: isEmpty(catalog, catalog.items.length),
    connections: isEmpty(connections, connections.configuredCount),
  };
  const selectByKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const delta: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1 };
    const vertical: Record<string, number[]> = {
      ArrowDown: [2, 3, 4, 4, 0], ArrowUp: [4, 4, 0, 1, 2],
    };
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? slots.length - 1
      : vertical[event.key] ? vertical[event.key][index]
      : event.key in delta ? (index + delta[event.key] + slots.length) % slots.length : undefined;
    if (next === undefined) return;
    event.preventDefault();
    setTab(slots[next].id);
    document.getElementById(tabId + '-' + slots[next].id)?.focus();
  };
  return <main className="library-page ui-morning" aria-label="资料库">
    <div className="library-layout">
      <header className="library-header">
        <h1>资料库</h1>
        <Button variant="ghost" size="small" aria-haspopup="dialog" onClick={() => setRecordsOpen(true)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" /></svg>
          使用记录
        </Button>
      </header>
      <section className="library-loadout" aria-label="配装">
        <div className="library-formation">
          <div className="library-actor" aria-hidden="true"><img src={mascot} alt="" /></div>
          <div className="library-slots" role="tablist" aria-label="资料库分类">
            {slots.map(({ id, label, purpose, icon }, index) => {
              const value = values[id];
              const valueId = tabId + '-value-' + id;
              const purposeId = tabId + '-purpose-' + id;
              const description = purpose ? purposeId + ' ' + valueId : valueId;
              return <button key={id} id={tabId + '-' + id} data-slot={id} data-empty={empty[id] || undefined} type="button" role="tab"
                aria-label={label} aria-describedby={description}
                tabIndex={tab === id ? 0 : -1} aria-selected={tab === id} aria-controls={tabId + '-panel-' + id}
                onClick={() => setTab(id)} onKeyDown={event => selectByKey(event, index)}>
                <span className="library-stamp"><svg viewBox="0 0 24 24" aria-hidden="true">{icon}</svg></span>
                <span className="library-slot-copy">
                  <strong>{id === 'persona' ? '性格' : label}</strong>
                  {purpose && <span id={purposeId} hidden>{purpose}</span>}
                  <span id={valueId} className="library-slot-value">{value}</span>
                </span>
              </button>;
            })}
          </div>
        </div>
      </section>
      {slots.map(({ id }) => (
        <section key={id} className="library-content" role="tabpanel" id={tabId + '-panel-' + id}
          aria-labelledby={tabId + '-' + id} hidden={tab !== id}>
          {id === 'knowledge' && <KnowledgePage previewFirst={false} onLibrarySummaryChange={setKnowledge} readMemories={readMemories} />}
          {tab === id && id === 'persona' && <PersonaLibraryPanel />}
          {id === 'memory' && <LibraryMemoryPanel kind="facts" active={tab === id} collection={facts} constraints={constraints} destination={destination} />}
          {tab === id && id === 'skills' && <ExtensionsPanel kind="skills" catalog={catalog} />}
          {tab === id && id === 'connections' && <ExtensionsPanel kind="connections" connections={connections} />}
        </section>
      ))}
      <Dialog open={recordsOpen} title="使用记录" onClose={() => setRecordsOpen(false)} className="library-history-dialog ui-morning">
        <ActivityPage /><Button size="small" onClick={() => setRecordsOpen(false)}>关闭</Button>
      </Dialog>
    </div>
  </main>;
}
