import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useKnowledgeStore, type KnowledgeEntry } from '$stores/knowledge';
import { deleteMemory, saveMemory, setMemoryPaused, updateMemory, type RustMemory } from '$lib/commands/memory';
import { useSessionsStore } from '$stores/sessions';
import { useMessagesStore } from '$stores/messages';
import { currentKnowledgeCitations } from './knowledgeCitations';
import { loadTextAttachments, TEXT_ATTACHMENT_ACCEPT } from '$lib/text-attachments';
import { LibraryScopeEditor, LibraryScopeFilter, useLibraryScopeFilter } from '../Library/LibraryScope';
import { Button, IconButton, SingleFieldEditorDialog, Switch } from '../../ui';
import './KnowledgePage.css';

function titleOf(content: string) {
  return content.split('\n').find(line => line.trim())?.replace(/^\s{0,3}#{1,6}\s+/, '').trim() || '未命名资料';
}
const formatDate = (ts: number) => new Date(ts * 1000).toLocaleDateString();
// A Markdown heading already appears in the detail header; avoid repeating it.
const bodyOf = (content: string) => content.replace(/^\s{0,3}#{1,6}\s+[^\n]*(?:\n|$)/, '').trim();
const compactWidth = 760;
const availabilityByStage: Record<string, string> = {
  active: '可查阅', paused: '已收起', archived: '已归档', summarized: '已整理',
};

function availability(entry: KnowledgeEntry) {
  if (entry.scope !== 'global') return '仅手动查看';
  return availabilityByStage[entry.forgetStage] ?? '状态待核对';
}

function rememberListPosition(row: HTMLElement) {
  const offsets: Array<{ element: HTMLElement; top: number }> = [];
  for (let element = row.parentElement; element; element = element.parentElement) {
    offsets.push({ element, top: element.scrollTop });
  }
  return { row, offsets };
}

type LibrarySummary = { loading: boolean; error: boolean; count: number };

export function KnowledgePage({ onLibrarySummaryChange, readMemories, previewFirst = true }: {
  previewFirst?: boolean;
  onLibrarySummaryChange?: (summary: LibrarySummary) => void;
  readMemories?: () => Promise<RustMemory[]>;
} = {}) {
  const { entries, isLoading, hasLoaded, error, query, setQuery, loadKnowledge } = useKnowledgeStore();
  const filter = useLibraryScopeFilter();
  const [draftScope, setDraftScope] = useState<string | null>(null);
  const addScope = draftScope ?? filter.forNew;
  const [editScope, setEditScope] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sort, setSort] = useState('updated');
  const [source, setSource] = useState('all');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [visibleCount, setVisibleCount] = useState(30);
  const [showAddForm, setShowAddForm] = useState(false);
  const [draft, setDraft] = useState('');
  const [keep, setKeep] = useState(true);
  const [editEntry, setEditEntry] = useState<KnowledgeEntry | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const sessionId = useSessionsStore(state => state.activeSessionId);
  const messages = useMessagesStore(state => state.messages);
  const citations = useMemo(() => currentKnowledgeCitations(messages, sessionId, entries), [messages, sessionId, entries]);
  const [locatedId, setLocatedId] = useState<string | null>(null);
  const markRef = useRef<HTMLElement>(null);
  const [operationEntry, setOperationEntry] = useState<KnowledgeEntry | null>(null);
  const [compact, setCompact] = useState(false);
  const [reading, setReading] = useState(false);
  const pageRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const rowEditTrigger = useRef<HTMLButtonElement | null>(null);
  const restoreEditFocus = useRef(false);
  const focusTarget = useRef<'detail' | 'list' | null>(null);
  const listPosition = useRef<ReturnType<typeof rememberListPosition> | null>(null);
  const locked = busy || editEntry !== null || confirmDelete;

  useEffect(() => { void loadKnowledge(readMemories); }, [loadKnowledge, readMemories]);
  useEffect(() => {
    onLibrarySummaryChange?.({
      loading: isLoading || (!hasLoaded && !error),
      error: Boolean(error),
      count: entries.filter(entry => entry.scope === 'global' && entry.forgetStage === 'active').length,
    });
  }, [entries, error, hasLoaded, isLoading, onLibrarySummaryChange]);
  const search = query.trim().toLowerCase();
  useEffect(() => { setVisibleCount(30); }, [search, source, sort, filter.value, filter.includeGlobal]);
  const filtered = entries.filter(entry => filter.matches(entry.scope)
    && (!search || entry.content.toLowerCase().includes(search))
    && (source === 'all' || (source === 'user' ? entry.source === 'user' : entry.source !== 'user')))
    .sort((a, b) => sort === 'name' ? titleOf(a.content).localeCompare(titleOf(b.content)) : b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const matchingEntry = filtered.find(entry => entry.id === selectedId);
  const selected = editEntry ?? (locked && operationEntry ? operationEntry : matchingEntry ?? (!previewFirst || compact && reading ? undefined : filtered[0]));
  const detailOnly = compact && (reading || Boolean(operationEntry)) && Boolean(selected);
  const citation = selected ? citations.get(selected.id) : undefined;
  const showQuote = selected?.id === locatedId && citation?.start !== undefined && citation.end !== undefined;
  useLayoutEffect(() => {
    if (showQuote) { markRef.current?.focus({ preventScroll: true }); markRef.current?.scrollIntoView?.({ block: 'nearest' }); }
  }, [showQuote]);

  const changeAvailability = async (entry: KnowledgeEntry) => {
    if (locked || entry.scope !== 'global') return;
    const pausing = entry.forgetStage === 'active';
    setBusy(true); setActionError(''); setNotice('');
    try {
      await setMemoryPaused(entry.id, pausing);
      await loadKnowledge();
      setNotice(pausing ? '资料已收起' : '资料已恢复');
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setOperationEntry(null); setBusy(false); }
  };

  useLayoutEffect(() => {
    const page = pageRef.current;
    if (!page) return;
    const update = (width: number) => { if (width > 0) setCompact(width <= compactWidth); };
    update(page.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => update(entry.contentRect.width));
    observer.observe(page);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (compact && reading && !selected && !locked) {
      focusTarget.current = 'list';
      setReading(false);
    }
    if (focusTarget.current === 'detail' && detailOnly) {
      focusTarget.current = null;
      detailRef.current?.focus({ preventScroll: true });
      detailRef.current?.scrollIntoView?.({ block: 'start' });
    } else if (focusTarget.current === 'list' && !detailOnly && !locked) {
      focusTarget.current = null;
      const saved = listPosition.current;
      listPosition.current = null;
      const target = saved?.row.isConnected ? saved.row : searchRef.current ?? addButtonRef.current;
      target?.focus({ preventScroll: true });
      for (const { element, top } of saved?.offsets ?? []) {
        if (element.isConnected && element.scrollTop !== top) element.scrollTop = top;
      }
    }
  }, [compact, reading, selected, detailOnly, locked]);

  const returnToList = () => {
    focusTarget.current = 'list';
    setReading(false);
  };

  const add = async () => {
    if (!draft.trim() || locked) return;
    setBusy(true); setActionError(''); setNotice('');
    try {
      const id = crypto.randomUUID();
      const savedId = await saveMemory({ id, scope: addScope, category: 'knowledge', content: draft.trim(), importance: 3, source: 'user', isPermanent: keep, userConfirmed: true });
      setDraft(''); setDraftScope(null); setShowAddForm(false); setSelectedId(savedId);
      if (search && !draft.toLowerCase().includes(search)) setQuery('');
      if (source === 'other') setSource('all');
      if (!filter.matches(addScope)) filter.reset();
      setNotice(savedId === id ? '已存入' + filter.scopes.label(addScope) + '范围' : '内容已存在，已打开原条目。');
      await loadKnowledge();
      if (compact) { focusTarget.current = 'detail'; setReading(true); }
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '保存失败，请重试。'); }
    finally { setBusy(false); }
  };
  useLayoutEffect(() => {
    if (editEntry || !restoreEditFocus.current) return;
    restoreEditFocus.current = false;
    const trigger = rowEditTrigger.current;
    rowEditTrigger.current = null;
    const target = trigger?.isConnected ? trigger : editButtonRef.current ?? searchRef.current ?? addButtonRef.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [editEntry]);

  const openEditor = (entry: KnowledgeEntry, trigger?: HTMLButtonElement) => {
    rowEditTrigger.current = trigger ?? null;
    setSelectedId(entry.id);
    setEditEntry(entry);
    setEditScope(entry.scope);
    setActionError('');
    setNotice('');
  };

  const closeEditor = () => {
    restoreEditFocus.current = true;
    setEditEntry(null);
  };

  const edit = async (value: string) => {
    if (!editEntry) return;
    const content = value === editEntry.content ? value : value.trim();
    await updateMemory({
      id: editEntry.id, content, expectedScope: editEntry.scope, scope: editScope, category: editEntry.category,
      importance: editEntry.importance, isPermanent: editEntry.isPermanent,
    });
    await loadKnowledge();
    if (search && !content.toLowerCase().includes(search)) setQuery('');
    if (!filter.matches(editScope)) filter.reset();
    setNotice('修改已保存');
  };
  const remove = async () => {
    if (!selected || busy) return;
    setBusy(true); setActionError(''); setNotice('');
    try {
      await deleteMemory(selected.id);
      if (detailOnly) returnToList();
      setConfirmDelete(false); setOperationEntry(null); setSelectedId(null); setNotice('资料已删除。'); await loadKnowledge();
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : '删除失败，请核对后重试。'); }
    finally { setBusy(false); }
  };
  const importFile = async (file?: File) => {
    if (!file || locked || draft.trim()) return;
    setBusy(true); setActionError(''); setNotice('');
    try {
      const [loaded] = await loadTextAttachments([file]);
      setDraft('# ' + loaded.name + '\n\n' + loaded.text); setShowAddForm(true);
      setNotice('文字已读入草稿。保存后不随原文件更新。');
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : '无法读取文件，未添加资料。'); }
    finally { setBusy(false); }
  };

  return <div ref={pageRef} className={`knowledge-page${compact ? ' knowledge-page--compact' : ''}`}>
    <div hidden={detailOnly}>
    <div className="knowledge-toolbar" role="group" aria-label="参考资料工具栏">
      <h2>参考资料</h2>
      <div className="knowledge-search-tools">
        <LibraryScopeFilter filter={filter} name="参考资料" disabled={locked} />
        {entries.length > 0 && <>
        <input ref={searchRef} className="knowledge-search-input" type="search" aria-label="搜索资料" placeholder="搜索标题或正文…" disabled={locked} value={query} onChange={event => setQuery(event.target.value)} />
        <Button size="small" variant="ghost" disabled={locked} aria-expanded={filtersOpen} onClick={() => setFiltersOpen(open => !open)}>筛选与排序{source !== 'all' || sort !== 'updated' ? ' · 已设置' : ''}</Button>
        </>}
      </div>
      <div className="knowledge-actions">
        <Button ref={addButtonRef} size="small" className="knowledge-add-button" disabled={locked} aria-expanded={showAddForm} onClick={() => {
          if (!draft) setDraftScope(filter.forNew);
          setShowAddForm(value => !value);
          setActionError('');
        }}>{showAddForm ? '收起添加' : '添加资料'}</Button>
        <input ref={fileInput} type="file" hidden aria-label="导入资料文件" accept={TEXT_ATTACHMENT_ACCEPT} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; void importFile(file); }} />
      </div>
    </div>
    {entries.length > 0 && filtersOpen && <div className="knowledge-filters"><label>来源<select aria-label="资料来源" disabled={locked} value={source} onChange={event => setSource(event.target.value)}><option value="all">全部来源</option><option value="user">手动添加</option><option value="other">其他来源</option></select></label><label>排序<select aria-label="资料排序" disabled={locked} value={sort} onChange={event => setSort(event.target.value)}><option value="updated">最近更新</option><option value="name">按标题</option></select></label></div>}
    {showAddForm && <section className="knowledge-add-form" aria-label="添加资料">
      <div className="knowledge-form-heading"><Button size="small" aria-describedby="knowledge-import-hint" title={draft.trim() ? '先保存或清空草稿，避免覆盖内容' : undefined} disabled={locked || Boolean(draft.trim())} onClick={() => fileInput.current?.click()}>从文件读取</Button><span id="knowledge-import-hint" className="knowledge-add-hint">文本、DOCX、XLSX、PDF 文字层</span></div>
      <LibraryScopeEditor scopes={filter.scopes} value={addScope} disabled={locked} onChange={setDraftScope} />
      <label className="knowledge-draft-label" htmlFor="knowledge-draft">资料内容</label>
      <textarea id="knowledge-draft" autoFocus value={draft} disabled={locked} onChange={event => setDraft(event.target.value)} rows={6} placeholder="第一行写标题，下面写正文。支持 Markdown。" />
      <div className="knowledge-add-form-footer">
        <label className="knowledge-retention"><input type="checkbox" checked={keep} disabled={locked} onChange={event => setKeep(event.target.checked)} />长期保留</label>
        <div className="knowledge-actions"><Button size="small" variant="primary" disabled={!draft.trim() || locked} onClick={() => void add()}>{busy ? '处理中…' : '保存资料'}</Button></div>
      </div>
      <details className="knowledge-help"><summary>保留规则与导入限制</summary><p>长期保留的资料不随时间衰减。</p><p>最多提取 16 KiB 文字。DOCX、XLSX、PDF 原文件最多 4 MiB，PDF 最多 40 页。扫描件需先 OCR。</p></details>
    </section>}
    </div>
    {actionError && <p role="alert" className="knowledge-error">{actionError}</p>}
    {notice && <p role="status" className="knowledge-add-hint">{notice}</p>}
    {error && <div className="knowledge-error" role="alert"><span>{error} {entries.length > 0 && '当前展示上次读取的资料。'}</span><button type="button" disabled={isLoading || locked} onClick={() => void loadKnowledge()}>重新加载</button></div>}
    {isLoading && <p role="status" className="knowledge-add-hint">正在读取资料…</p>}
    {!isLoading && !filtered.length && !selected && !error && (entries.length > 0
      ? <div className="knowledge-empty"><h3>没有匹配资料</h3>
          {filter.value !== 'all' && <Button size="small" variant="ghost" onClick={filter.reset}>查看全部范围</Button>}
        </div>
      : !showAddForm && <div className="knowledge-empty"><h3>暂无参考资料</h3></div>)}
    {(filtered.length > 0 || selected) && <div className="knowledge-browser" data-inspector={Boolean(selected) && !compact}>
      <div className="knowledge-list" aria-label="资料列表" hidden={detailOnly}>{filtered.slice(0, visibleCount).map(entry =>
        <div key={entry.id} className="knowledge-row" data-selected={selected?.id === entry.id} data-enabled={entry.forgetStage === 'active'}>
        <button type="button" className="knowledge-entry" disabled={locked} aria-pressed={selected?.id === entry.id} onClick={event => {
        setSelectedId(entry.id); setLocatedId(null); setActionError(''); setNotice('');
        if (compact) {
          listPosition.current = rememberListPosition(event.currentTarget);
          focusTarget.current = 'detail'; setReading(true);
        }
      }}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3h9l5 5v13H5ZM14 3v5h5M9 12h6m-6 4h6" /></svg>
        <strong>{titleOf(entry.content)}</strong>
        {citations.has(entry.id) && <span className="knowledge-entry-meta">本轮已引用</span>}
      </button>
      <div className="library-row-scope">{filter.scopes.label(entry.scope)}</div>
      <div className="knowledge-row-actions">
        <IconButton size="small" label={'编辑资料：' + titleOf(entry.content)} title="编辑资料"
          disabled={locked} onClick={event => openEditor(entry, event.currentTarget)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16-1 5 5-1L20 8l-4-4Z M14 6l4 4" /></svg>
        </IconButton>
        {entry.scope === 'global' && ['active', 'paused'].includes(entry.forgetStage)
          ? <Switch role="switch" checked={entry.forgetStage === 'active'} disabled={locked}
            label={<span className="library-memory-sr-only">{(entry.forgetStage === 'active' ? '收起资料：' : '恢复查阅：') + titleOf(entry.content)}</span>}
            wrapperClassName="library-memory-toggle" onChange={() => void changeAvailability(entry)} />
          : <small>{availability(entry)}</small>}
      </div>
      </div>)}{filtered.length > visibleCount && <button type="button" disabled={locked} onClick={() => setVisibleCount(count => count + 30)}>显示更多（还有 {filtered.length - visibleCount} 条）</button>}</div>
      {selected && <article ref={detailRef} tabIndex={-1} className="knowledge-detail" aria-label="资料详情" hidden={compact && !detailOnly} onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented || locked) return;
        event.preventDefault(); event.stopPropagation();
        if (detailOnly) returnToList();
        else setSelectedId(null);
      }}>
        {detailOnly && <button className="knowledge-back" type="button" disabled={locked} onClick={returnToList}>返回列表</button>}
        <header>
          <h3>{titleOf(selected.content)}</h3>
          <div className="knowledge-actions knowledge-document-actions">
            <Button ref={editButtonRef} size="small" disabled={locked} onClick={() => openEditor(selected)}>编辑</Button>
            {!compact && !previewFirst && <IconButton size="small" label="关闭详情" disabled={locked} onClick={() => setSelectedId(null)}>×</IconButton>}
            <IconButton label="删除资料" tooltip size="small" disabled={locked}
              onClick={() => { setOperationEntry(selected); setConfirmDelete(true); setActionError(''); }}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13m-8 4v5m4-5v5" />
              </svg>
            </IconButton>
          </div>
        </header>
        <div className="knowledge-access">
          <span>{filter.scopes.label(selected.scope)}</span><span>{availability(selected)}</span>
          {selected.scope === 'global' && ['active', 'paused'].includes(selected.forgetStage) && <Button size="small" disabled={locked} onClick={() => void changeAvailability(selected)}>{selected.forgetStage === 'paused' ? '恢复查阅' : '收起资料'}</Button>}
          {citation && (citation.start !== undefined ? <button type="button" disabled={locked} aria-pressed={showQuote} onClick={() => setLocatedId(showQuote ? null : selected.id)}>{showQuote ? '返回排版' : '本轮引用 · 定位原文'}</button> : <span>本轮已引用</span>)}
        </div>
        {confirmDelete && <div className="knowledge-delete-confirm" role="group" aria-label="确认删除资料"><p>删除“{titleOf(selected.content)}”？此操作无法在资料页撤销。</p><button type="button" disabled={busy} onClick={() => void remove()}>确认删除</button><button type="button" disabled={busy} onClick={() => { setConfirmDelete(false); setOperationEntry(null); }}>保留资料</button></div>}
        {showQuote && citation ? <div className="knowledge-source-text">{selected.content.slice(0, citation.start)}<mark ref={markRef} tabIndex={-1}>{selected.content.slice(citation.start, citation.end)}</mark>{selected.content.slice(citation.end)}</div>
          : <div className="knowledge-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ children, href }) => <span>{children}{href ? ` (${href})` : ''}</span>, img: ({ alt }) => <span>[图片：{alt || '不加载外部图片'}]</span> }}>{bodyOf(selected.content) || '这份资料只有标题。'}</ReactMarkdown></div>}
        <footer className="knowledge-entry-meta"><span>更新于 {formatDate(selected.updatedAt)}</span><details className="knowledge-help"><summary>资料信息</summary><p>{selected.scope === 'global' ? '共享资料 · 所有对话' : '限定范围资料'}{selected.isPermanent ? ' · 长期保留' : ''}</p><p>创建于 {formatDate(selected.createdAt)} · {selected.source === 'user' ? '手动添加' : '其他来源'}</p></details></footer>
      </article>}
    </div>}
    {editEntry && <SingleFieldEditorDialog open title="编辑资料" label="编辑资料内容"
      extraFieldsChanged={editScope !== editEntry.scope}
      extraFields={disabled => <LibraryScopeEditor scopes={filter.scopes} original={editEntry.scope} value={editScope}
        disabled={disabled} onChange={setEditScope} />}
      initialValue={editEntry.content} onSave={edit} onClose={closeEditor} className="knowledge-edit-dialog" />}
  </div>;
}
