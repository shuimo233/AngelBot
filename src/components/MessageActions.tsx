/**
 * MessageActions — per-message action button bar.
 * Renders below each message bubble. Role determines which buttons appear.
 */
"use client";

import { useState, useRef, useEffect, useLayoutEffect } from 'react';
import type { Message } from '$types';
import { saveMessageReply } from '$lib/commands/message';
import { Button, IconButton } from '../ui';
import './MessageActions.css';

export interface MessageActionsProps {
  message: Message;
  onEdit?: (messageId: string, newContent: string) => void;
  onDelete?: (messageId: string) => void;
  onCopy?: (messageId: string) => void;
  disabled?: boolean;
  isStreaming?: boolean;
  recoveredEditContent?: string;
}

// ── Icons ───────────────────────────────────────────────────────────────────────

const EditIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/>
    <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/>
  </svg>
);

const TrashIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="3 6 5 6 21 6"/>
    <path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/>
    <path d="M10 11v6M14 11v6"/>
    <path d="M9 6V4h6v2"/>
  </svg>
);

const CopyIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
    <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/>
  </svg>
);

const CheckIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="20 6 9 17 4 12"/>
  </svg>
);

const SaveIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <path d="m7 10 5 5 5-5M12 15V3" />
  </svg>
);

// ── InlineEdit ─────────────────────────────────────────────────────────────────

interface InlineEditProps {
  initialContent: string;
  onConfirm: (newContent: string) => void;
  onCancel: () => void;
  disabled?: boolean;
}

function InlineEdit({ initialContent, onConfirm, onCancel, disabled }: InlineEditProps) {
  const [value, setValue] = useState(initialContent);

  const handleConfirm = () => {
    const trimmed = value.trim();
    if (disabled || !trimmed) return;
    onConfirm(trimmed);
  };

  return (
    <div className="message-inline-editor" aria-label="编辑消息">
      <textarea
        className="message-inline-editor-input"
        value={value}
        disabled={disabled}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); handleConfirm(); }
          if (event.key === 'Escape') { event.preventDefault(); onCancel(); }
        }}
        autoFocus
        rows={3}
        aria-label="编辑后的消息内容"
      />
      <div className="message-inline-editor-footer">
        {disabled && <span className="message-inline-editor-hint" role="status">当前操作处理中，暂不能重新发送</span>}
        <div className="message-inline-editor-actions">
          <Button size="small" variant="ghost" onClick={onCancel}>取消</Button>
          <Button size="small" variant="primary" onClick={handleConfirm}
            aria-keyshortcuts="Control+Enter Meta+Enter" disabled={disabled || !value.trim()}>
            重新发送
          </Button>
        </div>
      </div>
    </div>
  );
}

// ── Main Component ─────────────────────────────────────────────────────────────

export function MessageActions({ message, onEdit, onDelete, onCopy, disabled, isStreaming, recoveredEditContent }: MessageActionsProps) {
  const editTrigger = useRef<HTMLButtonElement>(null);
  const restoreEditFocus = useRef(false);
  const [editing, setEditing] = useState<{ source: Message; content: string } | null>(null);
  const [copyState, setCopyState] = useState<{
    source: Message; status: 'pending' | 'copied' | 'error';
  } | null>(null);
  const copyAttempt = useRef<symbol | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>();
  const [exportState, setExportState] = useState<{
    source: Message; pending: boolean; notice?: string; error?: string;
  } | null>(null);
  const exportAttempt = useRef<symbol | null>(null);
  useEffect(() => {
    setEditing(recoveredEditContent !== undefined && message.role === 'user'
      ? { source: message, content: recoveredEditContent } : null);
    setCopyState(null);
    setExportState(null);
    return () => {
      exportAttempt.current = null;
      copyAttempt.current = null;
      clearTimeout(copyTimer.current);
    };
  }, [message.id, message.sessionId, message.content, recoveredEditContent]);
  const isCurrent = (source?: Message | null) => source?.id === message.id
    && source.sessionId === message.sessionId && source.content === message.content;
  const isEditing = isCurrent(editing?.source);
  useLayoutEffect(() => {
    if (isEditing || !restoreEditFocus.current) return;
    restoreEditFocus.current = false;
    editTrigger.current?.focus({ preventScroll: true });
  }, [isEditing]);

  const activeExport = isCurrent(exportState?.source) ? exportState : null;
  const activeCopy = isCurrent(copyState?.source) ? copyState : null;
  const copied = activeCopy?.status === 'copied';

  const handleSave = async () => {
    if (disabled || isStreaming || exportAttempt.current || message.role !== 'assistant' || !message.content.trim()) return;
    const attempt = Symbol();
    exportAttempt.current = attempt;
    setExportState({ source: message, pending: true });
    try {
      const result = await saveMessageReply(message.sessionId, message.id);
      if (exportAttempt.current !== attempt) return;
      setExportState({ source: message, pending: false,
        notice: result.status === 'saved' ? `已保存回复快照：${result.name}` : undefined });
    } catch (error) {
      if (exportAttempt.current === attempt) setExportState({ source: message, pending: false,
        error: error instanceof Error ? error.message : '未能确认保存结果，请先检查所选位置；原回复未改变。' });
    } finally {
      if (exportAttempt.current === attempt) exportAttempt.current = null;
    }
  };

  const handleCopy = async () => {
    if (disabled || isStreaming || copyAttempt.current || !message.content.trim()) return;
    const attempt = Symbol();
    copyAttempt.current = attempt;
    clearTimeout(copyTimer.current);
    setCopyState({ source: message, status: 'pending' });
    try {
      await navigator.clipboard.writeText(message.content);
    } catch {
      if (copyAttempt.current === attempt) {
        copyAttempt.current = null;
        setCopyState({ source: message, status: 'error' });
      }
      return;
    }
    if (copyAttempt.current !== attempt) return;
    copyAttempt.current = null;
    setCopyState({ source: message, status: 'copied' });
    copyTimer.current = setTimeout(() => setCopyState(null), 1800);
    onCopy?.(message.id);
  };

  const handleEditConfirm = (newContent: string) => {
    if (disabled || !isCurrent(editing?.source)) return;
    onEdit?.(message.id, newContent);
    setEditing(null);
  };

  if (editing && isEditing) {
    return (
      <InlineEdit
        initialContent={editing.content}
        onConfirm={handleEditConfirm}
        onCancel={() => { restoreEditFocus.current = true; setEditing(null); }}
        disabled={disabled}
      />
    );
  }

  const isUser = message.role === 'user';
  const isAssistant = message.role === 'assistant';

  // A live placeholder or partial reply is not a finished result to copy/export.
  // Keep the existing component mounted so terminal content unlocks these actions.
  if (isAssistant && (isStreaming || !message.content.trim())) return null;

  return (
    <div className="message-actions">
      {isUser && (
        <>
          <IconButton ref={editTrigger} tooltip size="small" label="编辑" className="action-btn"
            onClick={() => setEditing({ source: message, content: message.content })} disabled={disabled}
            title={disabled ? '请先等待当前操作结束后编辑消息' : '编辑消息'}>
            <EditIcon />
          </IconButton>
          <IconButton tooltip size="small" label="删除" className="action-btn message-action-delete"
            onClick={() => onDelete?.(message.id)} disabled={disabled}
            title={disabled ? '请先等待当前操作结束后删除消息' : '删除消息'}>
            <TrashIcon />
          </IconButton>
        </>
      )}
      {isAssistant && (
        <>
          <IconButton tooltip size="small" className="action-btn"
            label={copied ? '已复制' : activeCopy?.status === 'pending' ? '正在复制…' : '复制'}
            title={activeCopy?.status === 'pending' || copied ? undefined : '复制回复'}
            busy={activeCopy?.status === 'pending'} disabled={disabled} onClick={() => void handleCopy()}>
            {copied ? <CheckIcon /> : <CopyIcon />}
          </IconButton>
          {activeCopy?.status === 'error' && <span role="alert"
            style={{ fontSize: 12, overflowWrap: 'anywhere', color: 'var(--color-danger)' }}>
            无法复制到剪贴板，请手动选择正文复制；原回复未改变。
          </span>}
          <IconButton tooltip size="small" className="action-btn" label={activeExport?.pending ? '正在保存…' : '保存回复…'}
            title={activeExport?.pending ? undefined : '将回复另存为 Markdown 或文本文件'}
            onClick={() => void handleSave()} busy={activeExport?.pending} disabled={disabled}>
            <SaveIcon />
          </IconButton>
          {(activeExport?.notice || activeExport?.error) && <span role={activeExport.error ? 'alert' : 'status'}
            style={{ fontSize: 12, overflowWrap: 'anywhere', color: activeExport.error ? 'var(--color-danger)' : 'var(--color-muted)' }}>
            {activeExport.error ?? activeExport.notice}
          </span>}
        </>
      )}
    </div>
  );
}
