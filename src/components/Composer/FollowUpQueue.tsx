import { useRef, useState } from 'react';
import type { QueueAction, QueuedFollowUp } from '$lib/commands/composer-queue';
import { Button, Dialog } from '../../ui';

interface FollowUpQueueProps {
  items: QueuedFollowUp[];
  editing: { id: string; text: string } | null;
  setEditing: (draft: FollowUpQueueProps['editing']) => void;
  update: (action: QueueAction) => Promise<QueuedFollowUp[] | null>;
  error?: string;
  showSend: boolean;
  sendDisabled: boolean;
  sendNext: () => void;
  focusComposer: () => void;
}

export function FollowUpQueue({ items, editing, setEditing, update, error, showSend, sendDisabled, sendNext, focusComposer }: FollowUpQueueProps) {
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLOListElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const unconfirmed = items.filter(item => item.unconfirmed).length;
  const feedback = error && <div className="chat-history-feedback" role="alert">
    <span>未能更新待发队列。{error}</span>
    <button type="button" onClick={() => void update({ kind: 'read' })}>重新载入队列</button>
  </div>;

  function focusItem(index: number) {
    requestAnimationFrame(() => {
      const row = list.current?.children[Math.min(index, list.current.children.length - 1)];
      (row?.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? closeButton.current)?.focus();
    });
  }
  function close() {
    setOpen(false);
    setEditing(null);
    if (!items.length) focusComposer();
  }

  return <>
    {items.length > 0 && <section className="composer-queue" aria-label="待发送队列">
      <button type="button" className="composer-queue-summary" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <strong>待发 {items.length} 条</strong>
        {unconfirmed > 0 && <span className="composer-queue-warning">{unconfirmed} 条送达待核对</span>}
        <span className="composer-queue-preview">{!items[0].unconfirmed && '下一条：'}{items[0].text.replace(/\s+/g, ' ')}</span>
      </button>
      {showSend && <button type="button" className="composer-queue-next" disabled={sendDisabled} onClick={sendNext}>发送下一条</button>}
    </section>}
    {!open && feedback}
    <Dialog open={open} title="待发消息" className="composer-queue-dialog" onClose={close}>
      {items.length === 0 ? <p role="status">队列已空</p> : <ol ref={list}>
        {items.map((item, index) => <li key={item.id}>
          {editing?.id === item.id ? <>
            <textarea className="composer-queue-editor" rows={2} autoFocus aria-label="待发消息内容" value={editing.text}
              onChange={event => setEditing({ id: item.id, text: event.target.value })} />
            <div className="composer-queue-actions">
              <Button size="small" disabled={!editing.text.trim()} onClick={async () => {
                if (await update({ kind: 'edit', id: item.id, text: editing.text })) {
                  setEditing(null);
                  focusItem(index);
                }
              }}>保存</Button>
              <Button size="small" onClick={() => { setEditing(null); focusItem(index); }}>取消</Button>
            </div>
          </> : <>
            <span className="composer-queue-text">{item.unconfirmed && <strong className="composer-queue-warning">送达待核对 · </strong>}{item.text}</span>
            <div className="composer-queue-actions">
              <Button size="small" aria-label={`上移第 ${index + 1} 条待发消息`}
                disabled={index === 0 || item.unconfirmed || items[index - 1]?.unconfirmed}
                onClick={async () => { if (await update({ kind: 'moveUp', id: item.id })) focusItem(index - 1); }}>上移</Button>
              <Button size="small" aria-label={`编辑第 ${index + 1} 条待发消息`} disabled={item.unconfirmed}
                onClick={() => setEditing({ id: item.id, text: item.text })}>编辑</Button>
              <Button size="small" aria-label={`移除第 ${index + 1} 条待发消息`} onClick={async () => {
                if (await update({ kind: 'remove', id: item.id })) focusItem(index);
              }}>移除</Button>
            </div>
          </>}
        </li>)}
      </ol>}
      {open && feedback}
      <div className="composer-queue-footer"><Button ref={closeButton} onClick={close}>关闭</Button></div>
    </Dialog>
  </>;
}
