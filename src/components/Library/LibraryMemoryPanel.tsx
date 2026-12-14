import { useCallback, useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { LibraryDestination } from '$stores/navigation';
import {
  getLibraryRules, getMemories, getMemoryHistory, saveLibraryRule, saveMemory, setLibraryRuleEnabled,
  setMemoryPaused, updateMemory, type LibraryRule, type RustMemory,
} from '$lib/commands/memory';
import { Button, Dialog, IconButton, SingleFieldEditorDialog, Switch } from '../../ui';
import { LibraryScopeEditor, LibraryScopeFilter, useLibraryScopeFilter } from './LibraryScope';
import { memoryOverviewSourceLabel } from '../Memory/memoryPresentation';
import { MemoryGovernanceSettings } from '../Settings/pages/MemoryGovernanceSettings';
import './LibraryMemoryPanel.css';

type Kind = 'constraints' | 'facts';
type MemoryView = Kind | 'all';
const kinds = { all: '全部记忆', facts: '关于我', constraints: '相处约定' };
type Item = { key: string; id: string; content: string; enabled: boolean } & (
  { rule: LibraryRule; fact?: never } | { fact: RustMemory; rule?: never }
);
type Citation = { title: string; text?: string; source: string; at?: number; scope?: string; editedAt?: number };
type Inspector = { itemId: string } & (
  { view: 'content' } | { view: 'source'; citation?: Citation; error?: string }
);
type ReadMemories = () => Promise<RustMemory[]>;

async function loadItems(kind: Kind, readMemories: ReadMemories): Promise<Item[]> {
  if (kind === 'constraints') {
    return (await getLibraryRules()).map(rule => ({ key: 'rule-' + rule.id, id: rule.id, content: rule.content, enabled: rule.enabled, rule }));
  }
  return (await readMemories())
    .filter(m => m.category === 'fact' && m.source !== 'knowledge' && ['active', 'paused'].includes(m.forget_stage))
    .map(fact => ({ key: 'fact-' + fact.id, id: fact.id, content: fact.content, enabled: fact.forget_stage === 'active', fact }));
}

export function useLibraryMemoryCollection(kind: Kind, readMemories = getMemories) {
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const version = useRef(0);
  const read = useCallback(async (reader: ReadMemories) => {
    const current = ++version.current;
    setLoading(true);
    setError('');
    try {
      const next = await loadItems(kind, reader);
      if (current === version.current) {
        setItems(next);
        return next;
      }
    } catch (err) {
      if (current === version.current) setError(reason(err));
    } finally {
      if (current === version.current) setLoading(false);
    }
  }, [kind]);
  useEffect(() => {
    void read(readMemories);
    return () => { version.current++; };
  }, [read, readMemories]);
  const reload = useCallback(() => read(getMemories), [read]);
  return { items, loading, error, reload };
}

async function citationFor(item: Item, scope: string): Promise<Citation> {
  if (item.rule) {
    const rule = item.rule;
    const source = rule.source === 'library_user' ? '手动添加'
      : rule.source === 'explicit_user_preference' ? '对话中保存的约定' : memoryOverviewSourceLabel(rule.source);
    return {
      title: rule.conversation ? '对话原话' : '最初记录', text: rule.original,
      at: rule.sourceTime, source: rule.conversation || source, scope,
    };
  }
  const history = await getMemoryHistory(item.id);
  const first = history.slice().reverse().find(entry =>
    (entry.operation === 'create' || entry.operation === 'evolution_accept') && entry.newContent
  );
  return {
    title: '事实来源', text: first?.newContent ?? undefined, at: first?.createdAt ?? item.fact.created_at,
    source: memoryOverviewSourceLabel(item.fact.source), scope,
    editedAt: history.find(entry => entry.operation === 'update' && entry.newContent)?.createdAt,
  };
}

const reason = (err: unknown) => err instanceof Error ? err.message : String(err);
const date = (seconds: number) => new Date(seconds * 1000).toLocaleDateString();
const rowLabel = (action: string, content: string) => action + '：' +
  (content.length > 56 ? content.slice(0, 55) + '…' : content);

function Glyph({ children }: { children: ReactNode }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true">{children}</svg>;
}

type CollectionState = ReturnType<typeof useLibraryMemoryCollection>;
type CollectionProps = { kind: Kind; active?: boolean; constraints?: CollectionState; destination?: { tab: LibraryDestination } | null };

export function LibraryMemoryPanel({ kind, collection, constraints, destination, active }: CollectionProps & { collection?: CollectionState }) {
  return collection
    ? <MemoryCollection key={kind} kind={kind} collection={collection} constraints={constraints} destination={destination} active={active} />
    : <StandaloneCollection key={kind} kind={kind} active={active} />;
}

function StandaloneCollection({ kind, active }: { kind: Kind; active?: boolean }) {
  const collection = useLibraryMemoryCollection(kind);
  return <MemoryCollection kind={kind} active={active} collection={collection} />;
}

function DetailsContent({ item, inspector, showSource }: { item: Item; inspector: Inspector; showSource: () => void }) {
  const { citation, error } = inspector.view === 'source' ? inspector : {};
  const sameText = citation?.text?.trim() === item.content.trim();
  return <>
    {inspector.view === 'source' && <p className="library-memory-detail-label">当前正文</p>}
    {sameText ? <blockquote className="library-memory-current-text">{item.content}</blockquote>
      : <p className="library-memory-current-text">{item.content}</p>}
    {inspector.view === 'content' ? <Button className="library-memory-open-source" variant="ghost" size="small"
      onClick={showSource}>查看来源</Button>
      : error ? <div className="library-memory-status">
        <p role="alert">{error}</p><Button variant="ghost" size="small" onClick={showSource}>重试</Button>
      </div>
      : !citation ? <p className="library-memory-status" role="status">正在读取来源…</p>
      : <>
        {!sameText && (citation.text ? <>
          <p className="library-memory-detail-label">原文</p>
          <blockquote>{citation.text}</blockquote>
        </> : <p className="library-memory-status">尚无可核对的原始正文。</p>)}
        <dl className="library-memory-source">
          <div><dt>来源</dt><dd>{citation.source}</dd></div>
          {citation.scope && <div><dt>范围</dt><dd>{citation.scope}</dd></div>}
          {!!citation.at && <div><dt>记录时间</dt><dd>{date(citation.at)}</dd></div>}
          {!!citation.editedAt && <div><dt>内容更新</dt><dd>{date(citation.editedAt)}</dd></div>}
        </dl>
      </>}
  </>;
}

function MemoryCollection({ kind, collection, constraints, destination, active = true }: CollectionProps & { collection: CollectionState }) {
  const [view, setView] = useState<MemoryView>(constraints ? 'all' : kind);
  const filter = useLibraryScopeFilter();
  const isRule = view === 'constraints';
  const primary = isRule && constraints ? constraints : collection;
  const secondary = view === 'all' ? constraints : undefined;
  const items = secondary ? [...primary.items, ...secondary.items] : primary.items;
  const loading = primary.loading || secondary?.loading;
  const error = primary.error || secondary?.error;
  const heading = view === 'all' ? '记忆' : isRule ? '约定' : '关于我';
  const addLabel = view === 'all' ? '添加记忆' : isRule ? '添加约定' : '补充事实';
  const inspectorId = useId();
  const [query, setQuery] = useState('');
  const [enabledOnly, setEnabledOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [governance, setGovernance] = useState(false);
  const [editor, setEditor] = useState<{ item?: Item; kind: Kind; initial: string; scope: string } | null>(null);
  const editingRule = editor?.kind === 'constraints';
  const [saveNotice, setSaveNotice] = useState<{ itemId?: string } | null>(null);
  const [actionError, setActionError] = useState('');
  const [inspector, setInspector] = useState<Inspector | null>(null);
  const [wide, setWide] = useState(false);
  const collectionRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const inspectorTrigger = useRef<HTMLButtonElement | null>(null);
  const editorTrigger = useRef<HTMLButtonElement | null>(null);
  const savedFocus = useRef<string | null>(null);
  const searchControl = useRef<HTMLInputElement>(null);
  const addControl = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const sourceVersion = useRef(0);
  const needle = query.trim().toLocaleLowerCase();
  const scopeOf = (item: Item) => item.fact?.scope ?? 'global';
  const matchesQuery = (item: Item) => !needle ||
    [item.content, item.rule?.conversation, item.rule?.conversation && item.rule.original,
      filter.scopes.label(scopeOf(item))].some(text => text?.toLocaleLowerCase().includes(needle));
  const shown = items.filter(item => (!enabledOnly || (item.enabled && scopeOf(item) === 'global'))
    && filter.matches(scopeOf(item)) && matchesQuery(item));
  const groups = view === 'all'
    ? [{ title: kinds.facts, rows: shown.filter(item => item.fact) },
       { title: kinds.constraints, rows: shown.filter(item => item.rule) }]
    : [{ title: '', rows: shown }];
  const inspectorItemId = inspector?.itemId;
  const inspectorView = inspector?.view;
  const selected = active && inspector && shown.find(item => item.key === inspectorItemId);
  const selectedId = selected ? selected.key : undefined;
  const highlightedId = editor?.item?.key ?? selectedId ?? saveNotice?.itemId;
  const savedItem = saveNotice?.itemId ? items.find(item => item.key === saveNotice.itemId) : undefined;
  const savedOutsideFilter = savedItem && !shown.some(item => item.key === savedItem.key);
  const detailsTitle = inspector?.view === 'source' ? inspector.citation?.title ?? '查看来源' : '条目正文';

  useEffect(() => {
    if (destination?.tab === 'facts' || destination?.tab === 'constraints') {
      setView(destination.tab);
      setQuery('');
      setEnabledOnly(false);
      setGovernance(false);
      setInspector(null);
      setSaveNotice(null);
      filter.setValue('all');
      filter.setIncludeGlobal(true);
    }
  }, [destination, filter.setValue, filter.setIncludeGlobal]);
  useEffect(() => {
    const element = collectionRef.current;
    if (!element) return;
    setWide(element.clientWidth >= 720);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 720));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (wide && selectedId) inspectorRef.current?.focus({ preventScroll: true });
  }, [selectedId, inspectorView, wide]);
  useEffect(() => {
    if (!inspectorItemId || selectedId) return;
    sourceVersion.current++;
    setInspector(null);
  }, [inspectorItemId, selectedId]);
  useEffect(() => () => { sourceVersion.current++; }, []);
  useEffect(() => {
    if (editor) return;
    const trigger = editorTrigger.current;
    editorTrigger.current = null;
    const targetId = savedFocus.current;
    savedFocus.current = null;
    const target = targetId && document.getElementById(inspectorId + '-edit-' + targetId);
    if (target) {
      target.closest('li')?.scrollIntoView?.({ block: 'center' });
      target.focus({ preventScroll: true });
    } else if (trigger && !trigger.isConnected) {
      (searchControl.current ?? addControl.current)?.focus();
    }
  }, [editor, inspectorId, needle, enabledOnly, filter.value]);

  async function operate(operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setActionError('');
    try { await operation(); }
    catch (err) { setActionError(reason(err)); }
    finally { pending.current = false; setBusy(false); }
  }

  async function save(value: string) {
    if (!editor) return;
    const { item, scope } = editor;
    const content = value === item?.content ? value : value.trim();
    let savedId = item?.id;
    if (editingRule) await saveLibraryRule(content, item?.id);
    else if (item?.fact) {
      const m = item.fact;
      await updateMemory({ id: m.id, expectedScope: m.scope, scope, category: m.category, content,
        importance: m.importance, isPermanent: m.is_permanent });
    } else {
      savedId = await saveMemory({ id: crypto.randomUUID(), scope, category: 'fact', content,
        importance: 5, source: 'user', userConfirmed: true });
    }
    const updated = await (editingRule && constraints ? constraints : collection).reload();
    const saved = updated?.find(next => savedId ? next.id === savedId : next.content === content);
    if (item && saved) savedFocus.current = saved.key;
    setSaveNotice({ itemId: saved?.key });
  }

  function revealSaved(item: Item) {
    savedFocus.current = item.key;
    if (!matchesQuery(item)) setQuery('');
    if (!filter.matches(scopeOf(item))) filter.reset();
    if (enabledOnly && (!item.enabled || scopeOf(item) !== 'global')) setEnabledOnly(false);
  }

  function closeDetails(restoreFocus = false) {
    sourceVersion.current++;
    setInspector(null);
    if (!restoreFocus) return;
    const trigger = inspectorTrigger.current;
    if (trigger?.isConnected) {
      if (wide) trigger.focus({ preventScroll: true });
    } else {
      (searchControl.current ?? addControl.current)?.focus({ preventScroll: true });
    }
  }

  async function inspect(item: Item) {
    const current = ++sourceVersion.current;
    setInspector({ itemId: item.key, view: 'source' });
    try {
      const citation = await citationFor(item, filter.scopes.label(scopeOf(item)) +
        (scopeOf(item) !== 'global' ? ' · 仅手动查看' : ''));
      if (current === sourceVersion.current) setInspector({ itemId: item.key, view: 'source', citation });
    } catch (err) {
      if (current === sourceVersion.current) setInspector({ itemId: item.key, view: 'source', error: reason(err) });
    }
  }

  function openSource(item: Item) {
    document.getElementById(inspectorId)?.focus({ preventScroll: true });
    void inspect(item);
  }

  function showDetails(event: MouseEvent<HTMLButtonElement>, item: Item, view: Inspector['view']) {
    inspectorTrigger.current = event.currentTarget;
    if (inspector?.itemId === item.key && inspector.view === view) { closeDetails(); return; }
    if (view === 'source') void inspect(item);
    else {
      sourceVersion.current++;
      setInspector({ itemId: item.key, view });
    }
  }

  function edit(trigger: HTMLButtonElement, item?: Item) {
    if (pending.current) return;
    closeDetails();
    setSaveNotice(null);
    editorTrigger.current = trigger;
    const initial = item ? scopeOf(item) : filter.forNew;
    setEditor({ item, initial, scope: initial, kind: item ? item.rule ? 'constraints' : 'facts' : isRule ? 'constraints' : 'facts' });
  }

  const toggle = (item: Item) => operate(async () => {
    setSaveNotice(null);
    if (item.rule) await setLibraryRuleEnabled(item.id, !item.enabled);
    else await setMemoryPaused(item.id, item.enabled);
    await (item.rule && constraints ? constraints : collection).reload();
  });
  const refresh = () => { setActionError(''); void primary.reload(); void secondary?.reload(); };
  function switchView(next: MemoryView) {
    setView(next);
    closeDetails();
    setSaveNotice(null);
    setActionError('');
    setEnabledOnly(false);
  }

  return <div className="library-memory" data-kind={view} ref={collectionRef}>
    {governance ? <>
      <Button size="small" variant="ghost" onClick={() => { setGovernance(false); refresh(); }}>返回关于我</Button>
      <MemoryGovernanceSettings />
    </> : <>
      <div className="library-memory-body" data-inspector={wide && !!selected}>
        <div className="library-memory-list-column">
          <header className="library-memory-header">
            {constraints ? <div className="library-memory-kinds" role="group" aria-label="记忆类型">
              {(Object.keys(kinds) as MemoryView[]).map(next => <Button key={next} variant="ghost" size="small"
                data-memo={next} aria-pressed={view === next} onClick={() => switchView(next)}>{kinds[next]}</Button>)}
            </div> : <h2>{isRule ? '我的约定' : heading}</h2>}
            <div className="library-memory-filters">
              <LibraryScopeFilter filter={filter} name="记忆" />
              <label className="library-memory-search">
                <Glyph><circle cx="10" cy="10" r="5" /><path d="m14 14 5 5" /></Glyph>
                <input ref={searchControl} className="ui-input" type="search" aria-label={'搜索' + heading} placeholder={isRule || view === 'all' ? '搜索记忆或原话' : '搜索关于我'}
                  value={query} onChange={event => setQuery(event.target.value)} />
              </label>
              {isRule && <label className="library-memory-filter"><input type="checkbox" checked={enabledOnly}
                onChange={event => setEnabledOnly(event.target.checked)} />仅看已启用</label>}
            </div>
            <div className="library-memory-actions">
              {saveNotice && !savedItem &&
                <span className="library-memory-saved" role="status">已保存</span>}
              <Button ref={addControl} variant="primary" size="small" className="library-memory-add"
                disabled={busy} onClick={event => edit(event.currentTarget)}>
                <Glyph><path d="M12 5v14M5 12h14" /></Glyph>{addLabel}
              </Button>
            </div>
          </header>
          {savedOutsideFilter && <div className="library-memory-saved-outside">
            <span className="library-memory-saved" role="status">已保存 · 不符合当前筛选</span>
            <Button variant="ghost" size="small" onClick={() => revealSaved(savedItem)}>定位已保存条目</Button>
          </div>}
          {(error || actionError) && <div className="library-memory-status library-memory-error">
            <p role="alert">{actionError || error}</p><Button size="small" variant="ghost" onClick={refresh}>重试</Button>
          </div>}
          {loading && items.length === 0 && <p className="library-memory-status" role="status">正在读取…</p>}
          {!loading && !error && shown.length === 0 && <p className="library-memory-status" role="status">
            {items.length ? '没有匹配的条目' : isRule ? '还没有约定' : view === 'all' ? '还没有记忆' : '还没有保存的事实'}
            {filter.value !== 'all' && <Button size="small" variant="ghost" onClick={filter.reset}>查看全部范围</Button>}
          </p>}
          {groups.map(({ title, rows }) => rows.length > 0 && <div className="library-memory-group" key={title}>
            {title && <h3>{title}</h3>}
            <ul className="library-memory-list" aria-label={title || heading}>{rows.map(item => <li key={item.key} data-item-kind={item.rule ? 'constraints' : 'facts'}
            data-enabled={item.enabled} data-selected={item.key === highlightedId} data-saved={item.key === saveNotice?.itemId}>
            <div className="library-memory-row-copy">
              <p><button type="button" className="library-memory-row-entry" aria-label={rowLabel('查看正文', item.content)}
                title="查看正文" aria-expanded={item.key === selectedId && inspector?.view === 'content'}
                aria-controls={item.key === selectedId ? inspectorId : undefined}
                onClick={event => showDetails(event, item, 'content')}><span>{item.content}</span></button></p>
              {!item.enabled && scopeOf(item) === 'global' && <span className="library-memory-scope">已停用</span>}
              {item.key === saveNotice?.itemId && <span className="library-memory-saved" role="status">
                <Glyph><path d="m5 12 4 4L19 6" /></Glyph>已保存
              </span>}
            </div>
            <div className="library-row-scope">
              {filter.scopes.label(scopeOf(item))}
            </div>
            <div className="library-memory-actions library-memory-row-actions">
              <IconButton size="small" label={rowLabel('查看来源', item.content)} title="查看来源"
                aria-expanded={item.key === selectedId && inspector?.view === 'source'}
                aria-controls={item.key === selectedId ? inspectorId : undefined}
                onClick={event => showDetails(event, item, 'source')}>
                <Glyph><path d="M14 3H5v18h14V8Zm0 0v5h5M8 12h8m-8 4h6" /></Glyph>
              </IconButton>
              <IconButton size="small" id={inspectorId + '-edit-' + item.key}
                label={rowLabel(item.rule ? '编辑约定' : '更正事实', item.content)} title={item.rule ? '编辑约定' : '更正事实'}
                disabled={busy} onClick={event => edit(event.currentTarget, item)}>
                <Glyph><path d="m4 16-1 5 5-1L20 8l-4-4Z M14 6l4 4" /></Glyph>
              </IconButton>
              {item.fact && item.fact.scope !== 'global' ? <small className="library-memory-scope">仅手动查看</small>
                : <Switch checked={item.enabled} disabled={busy} role="switch" title={item.enabled ? '停用' : '启用'}
                  label={<span className="library-memory-sr-only">{rowLabel('启用', item.content)}</span>}
                  wrapperClassName="library-memory-toggle" onChange={() => void toggle(item)} />}
            </div>
          </li>)}</ul></div>)}
          {!isRule && <Button size="small" variant="ghost" className="library-memory-manage"
            onClick={() => { closeDetails(); setGovernance(true); }}>管理记忆</Button>}
        </div>
        {wide && inspector && selected && <aside className="library-memory-inspector" id={inspectorId} ref={inspectorRef}
          tabIndex={-1} aria-labelledby={inspectorId + '-title'} onKeyDown={event => {
            if (event.key === 'Escape') { event.stopPropagation(); closeDetails(true); }
          }}>
          <header>
            <h3 id={inspectorId + '-title'}>{detailsTitle}</h3>
            <IconButton label="关闭详情" onClick={() => closeDetails(true)}>
              <Glyph><path d="m6 6 12 12M18 6 6 18" /></Glyph>
            </IconButton>
          </header>
          <DetailsContent item={selected} inspector={inspector} showSource={() => openSource(selected)} />
        </aside>}
      </div>
    </>}
    {editor && <SingleFieldEditorDialog open className="library-memory-editor" title={editor.item ? editingRule ? '编辑约定' : '更正事实' : addLabel}
      extraFieldsChanged={!editingRule && editor.scope !== editor.initial}
      extraFields={disabled => <>
        {view === 'all' && !editor.item && <div className="library-memory-kinds" role="group" aria-label="新增记忆类型">
          {(['facts', 'constraints'] as const).map(next => <Button key={next} size="small" variant="ghost"
            disabled={disabled} aria-pressed={editor.kind === next}
            onClick={() => setEditor({ ...editor, kind: next })}>{kinds[next]}</Button>)}
        </div>}
        {editingRule ? <div className="library-scope-control library-scope-editor">适用范围 · 通用（日常与项目）</div>
          : <LibraryScopeEditor scopes={filter.scopes} value={editor.scope} original={editor.item?.fact?.scope}
              disabled={disabled} onChange={scope => setEditor({ ...editor, scope })} />}
      </>}
      label={editingRule ? '约定内容' : '事实内容'} initialValue={editor.item?.content ?? ''}
      maxLength={editingRule ? 2000 : undefined} onSave={save} onClose={() => setEditor(null)} />}
    <Dialog open={active && !wide && !!inspector && !!selected} title={detailsTitle}
      id={inspectorId} onClose={() => closeDetails(true)} className="library-memory-dialog">
      {inspector && selected && <>
        <DetailsContent item={selected} inspector={inspector} showSource={() => openSource(selected)} />
        <footer><Button size="small" onClick={() => closeDetails(true)}>关闭</Button></footer>
      </>}
    </Dialog>
  </div>;
}
