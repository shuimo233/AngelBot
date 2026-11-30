import { useId, useMemo, useState } from 'react';
import { appendTavernNotes, PERSONA_NOTES_LIMIT, readTavernBook, type TavernBookPreview } from '$lib/tavern-card';
import type { TavernCharacterCard } from '$types';
import { Button, Dialog, Input } from '../../../ui';
import { PersonaWritingField } from './PersonalityCardFields';

const PAGE_SIZE = 20;

function WorldBookPicker({ book, value, onAdd, onClose }: {
  book: TavernBookPreview;
  value: string;
  onAdd: (value: string) => void;
  onClose: () => void;
}) {
  const previewId = useId();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [previewedEntryId, setPreviewedEntryId] = useState<string>();
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState('');
  const search = query.trim().toLowerCase();
  const filtered = book.entries.filter(entry => `${entry.label}\n${entry.content}`.toLowerCase().includes(search));
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const pageEntries = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const previewedEntry = pageEntries.find(entry => entry.sourceId === previewedEntryId) ?? pageEntries[0];

  const goToPage = (nextPage: number) => {
    setPage(nextPage);
    setPreviewedEntryId(undefined);
  };

  const addSelected = () => {
    try {
      onAdd(appendTavernNotes(value, book.entries.filter(entry => selected.includes(entry.sourceId))));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法加入所选内容');
    }
  };

  return (
    <Dialog open title="从随卡世界书挑选内容" className="persona-notes-dialog" onClose={onClose} initialFocusSelector="input[type='search']">
      <p className="personality-note">{book.name} · 原卡 {book.totalEntries} 条{book.omittedEntries > 0 && `（${book.omittedEntries} 条仅随原卡保留）`}</p>
      <Input type="search" aria-label="筛选可选世界书条目" placeholder="搜索标题或内容…" value={query}
        onChange={event => { setQuery(event.target.value); goToPage(0); }} />
      {pageEntries.length > 0 && <div className="persona-notes-browser">
        <div className="persona-notes-options">
          {pageEntries.map(entry => <div key={entry.sourceId}>
            <input type="checkbox" aria-label={entry.label} checked={selected.includes(entry.sourceId)} onChange={event => {
              const checked = event.target.checked;
              setSelected(previous => checked ? [...previous, entry.sourceId] : previous.filter(id => id !== entry.sourceId));
              setError('');
            }} />
            <Button variant="ghost" size="small" aria-label={`查看原文：${entry.label}`}
              aria-controls={previewId} aria-pressed={previewedEntry?.sourceId === entry.sourceId}
              onClick={() => setPreviewedEntryId(entry.sourceId)}>{entry.label}</Button>
          </div>)}
        </div>
        {previewedEntry && <section id={previewId} className="persona-notes-original" aria-label="世界书原文" tabIndex={0} key={previewedEntry.sourceId}>
          <h4>{previewedEntry.label}</h4>
          <pre>{previewedEntry.content}</pre>
        </section>}
      </div>}
      <p className="personality-note" role="status">匹配 {filtered.length} 条 · 已选 {selected.length} 条</p>
      {pages > 1 && <div className="persona-notes-actions">
        <Button variant="secondary" disabled={page === 0} onClick={() => goToPage(page - 1)}>上一页</Button>
        <span>第 {page + 1} / {pages} 页</span>
        <Button variant="secondary" disabled={page + 1 === pages} onClick={() => goToPage(page + 1)}>下一页</Button>
      </div>}
      {error && <p role="alert" className="personality-note">{error}</p>}
      <div className="persona-notes-actions">
        <Button variant="secondary" onClick={onClose}>关闭</Button>
        <Button disabled={selected.length === 0} onClick={addSelected}>将所选文字加入人设补充</Button>
      </div>
    </Dialog>
  );
}

export function PersonaNotesEditor({ card, value, onChange, preview = false }: {
  card?: TavernCharacterCard; value: string; onChange: (value: string) => void; preview?: boolean;
}) {
  const book = useMemo(() => readTavernBook(card), [card]);
  const [browsingBook, setBrowsingBook] = useState<TavernBookPreview | null>(null);
  const label = preview ? '预览人设补充' : '人设补充';
  return <div className="persona-notes-editor">
    <PersonaWritingField label={label} variant="notes" value={value} maxLength={PERSONA_NOTES_LIMIT}
      placeholder="记下角色的经历、喜好或相处细节。" onChange={onChange} />
    <p className="personality-note">剩余 {Math.max(0, PERSONA_NOTES_LIMIT - value.length)} 字 · 保存后作为对话背景{book && '，不执行世界书规则或写入个人记忆'}</p>
    {book && <>
      <Button variant="secondary" aria-haspopup="dialog" onClick={() => setBrowsingBook(book)}>
        从随卡世界书挑选内容（{book.entries.length} 条可预览）
      </Button>
      {browsingBook === book && <WorldBookPicker book={book} value={value}
        onClose={() => setBrowsingBook(null)}
        onAdd={notes => { onChange(notes); setBrowsingBook(null); }} />}
    </>}
  </div>;
}
