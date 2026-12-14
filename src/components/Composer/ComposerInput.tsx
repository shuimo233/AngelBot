"use client";

import { useRef, useState, useCallback, useEffect, useId, forwardRef, useImperativeHandle, type ReactNode } from 'react';
import { useSettingsStore } from '$stores/settings';
import { useAppearanceStore } from '$stores/appearance';
import { usePreferencesStore, type RunningEnterAction } from '$stores/preferences';
import { getModelConfigReadiness, openModelSettings, type ModelConfigReadiness } from '$lib/model-config';
import type { TextAttachment } from '$types';
import { loadTextAttachments, TEXT_ATTACHMENT_ACCEPT, validateTextAttachments } from '$lib/text-attachments';
import { TextAttachmentDetails } from '../TextAttachmentDetails';
import { IconButton } from '../../ui';
import { useExecutionPermissionStore } from '$stores/executionPermission';
import { ConversationOptions } from './ConversationOptions';
import './ComposerInput.css';

// ── Icons ───────────────────────────────────────────────────────────────────────

const AttachIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
  </svg>
);



const SendIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 19V5m-6 6 6-6 6 6" />
  </svg>
);

const SoundOnIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
    <path d="M19.07 4.93a10 10 0 010 14.14M15.54 8.46a5 5 0 010 7.07"/>
  </svg>
);

const SoundOffIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
    <line x1="23" y1="9" x2="17" y2="15"/>
    <line x1="17" y1="9" x2="23" y2="15"/>
  </svg>
);

// ── Types ───────────────────────────────────────────────────────────────────────


export interface ComposerInputHandle {
  focus: (position?: 'end') => void;
  insertText: (text: string) => void;
  insertIfEmpty: (text: string) => void;
  prependText: (text: string) => void;
  addFiles: (files: File[]) => void;
  restoreFiles: (files: TextAttachment[]) => boolean;
}

/** Message admission only; acceptance does not imply task completion. */
export type ComposerSendResult = 'accepted' | 'not_sent' | 'unknown';

export interface ComposerRouteProject {
  id: string;
  name: string;
  activeSessionId: string;
}

export interface ComposerRouteDecision {
  message: string;
  projects: ComposerRouteProject[];
  isCurrent: () => boolean;
}

type PendingRouteDecision = {
  decision: ComposerRouteDecision;
  generation: number;
  inputRevision: number;
  attachmentRevision: number;
};

export interface ComposerInputProps {
  /** Text input value */
  value: string;
  onChange: (value: string) => void;
  onSend: (message: string, files?: TextAttachment[], project?: ComposerRouteProject | null) =>
    ComposerSendResult | ComposerRouteDecision | Promise<ComposerSendResult | ComposerRouteDecision>;
  runControls?: ReactNode;
  runAction?: ReactNode;
  queueContent?: ReactNode;
  idleContent?: ReactNode;
  onCancelRouting?: () => void;
  onStop?: () => void;
  stopPending?: boolean;
  onSteer?: (message: string) => void | Promise<void>;
  onFollowUp?: (message: string) => void | Promise<void>;
  /** Attachments never cross a session or workspace switch except explicit routing. */
  scopeKey?: string;
  sessionId?: string;
  /** Agent is currently running */
  isStreaming: boolean;
  soundEnabled: boolean;
  onSoundToggle: () => void;
  disabled?: boolean;
  /** Keep drafting available while history is being checked; block admission only. */
  sendDisabled?: boolean;
}

// ── Main Component ─────────────────────────────────────────────────────────────

export const ComposerInput = forwardRef<ComposerInputHandle, ComposerInputProps>(
  function ComposerInput({
    value,
    onChange,
    onSend,
    runControls,
    runAction,
    queueContent,
    idleContent,
    onCancelRouting,
    onStop,
    stopPending = false,
    onSteer,
    onFollowUp,
    isStreaming,
    soundEnabled,
    onSoundToggle,
    disabled,
    sendDisabled: blocked = false,
    scopeKey = '',
    sessionId,
  }, ref) {

    const changingPermission = useExecutionPermissionStore(state =>
      state.saving || Boolean(sessionId && state.sessions[sessionId]?.status === 'saving'));
    const sendDisabled = blocked || changingPermission;
    const modelState = useSettingsStore((state) =>
      getModelConfigReadiness(state.activeApiConfig, state.apiConfigLoaded, state.apiConfigLoadError).kind);
    const chatFontSize = useAppearanceStore((state) => state.chatFontSize);
    const chatFontFamily = useAppearanceStore((state) => state.chatFontFamily);
    const attachmentReaderEnabled = usePreferencesStore((state) => state.preferences.habits.useLongTermMemory ?? true);
    const runningEnterAction = usePreferencesStore(state => state.runningEnterAction);

    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const routeMessageId = useId();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const scopeRef = useRef({ key: scopeKey, generation: 0 });
    const filesRef = useRef<TextAttachment[]>([]);
    const attachmentRevisionRef = useRef(0);
    const readsRef = useRef(0);
    const sendingRef = useRef(false);
    const runSubmission = useRef<object | null>(null);
    const [runFeedback, setRunFeedback] = useState({ generation: 0, pending: false, error: '' });
    const mountedRef = useRef(true);
    const valueRef = useRef(value);
    const valueRevisionRef = useRef(0);
    const pendingRouteRef = useRef<PendingRouteDecision | null>(null);
    const [pendingRoute, setPendingRoute] = useState<PendingRouteDecision | null>(null);
    const updatePendingRoute = useCallback((next: PendingRouteDecision | null) => {
      pendingRouteRef.current = next;
      setPendingRoute(next);
    }, []);
    if (valueRef.current !== value) valueRevisionRef.current++;
    valueRef.current = value;
    if (scopeRef.current.key !== scopeKey) {
      scopeRef.current = { key: scopeKey, generation: scopeRef.current.generation + 1 };
      filesRef.current = [];
      pendingRouteRef.current = null;
      readsRef.current = 0;
      sendingRef.current = false;
      runSubmission.current = null;
    }
    const generation = scopeRef.current.generation;
    const [fileDraft, setFileDraft] = useState({ generation, files: [] as TextAttachment[] });
    const [fileStatus, setFileStatus] = useState({ generation, reading: false, sending: false, error: '' });
    const attachedFiles = fileDraft.generation === generation ? fileDraft.files : [];
    const hasReferenceAttachments = attachedFiles.some((file) => file.referenceOnly);
    const hasInlineAttachments = attachedFiles.some((file) => !file.referenceOnly);
    const attachmentSendNote = [
      hasInlineAttachments && (hasReferenceAttachments ? '普通附件正文随消息发给模型。' : '正文随消息发给模型。'),
      hasReferenceAttachments && (attachmentReaderEnabled
        ? '按需附件在模型读取时发送正文。'
        : '长期记忆已关闭，按需附件仅有引用，正文不可读。'),
    ].filter(Boolean).join(' ');
    const status = fileStatus.generation === generation ? fileStatus : { reading: false, sending: false, error: '' };
    // One bounded loader serves file selection, drop and paste. Concurrent
    // reads merge against the current draft and must not outlive their scope.
    useEffect(() => {
      mountedRef.current = true;
      return () => { mountedRef.current = false; scopeRef.current.generation++; };
    }, []);
    const processFiles = useCallback(async (files: File[]) => {
      if (!files.length || disabled) return;
      const readGeneration = scopeRef.current.generation;
      const current = () => mountedRef.current && scopeRef.current.generation === readGeneration;
      readsRef.current++;
      setFileStatus({ generation: readGeneration, reading: true, sending: sendingRef.current, error: '' });
      try {
        const loaded = await loadTextAttachments(files, filesRef.current);
        if (!current()) return;
        const combined = [...filesRef.current, ...loaded];
        validateTextAttachments(combined);
        attachmentRevisionRef.current++;
        filesRef.current = combined;
        setFileDraft({ generation: readGeneration, files: combined });
      } catch (error) {
        if (current()) setFileStatus({ generation: readGeneration, reading: readsRef.current > 1,
          sending: sendingRef.current, error: `${error instanceof Error ? error.message : '无法读取文件，请重新选择。'} 本次附件未添加，原有附件和草稿已保留。` });
      } finally {
        if (current()) {
          readsRef.current--;
          setFileStatus((previous) => ({ ...previous, generation: readGeneration,
            reading: readsRef.current > 0, sending: sendingRef.current }));
        }
      }
    }, [disabled]);

    const restoreFiles = useCallback((files: TextAttachment[]) => {
      const combined = [...filesRef.current, ...files.filter((file) => !filesRef.current.includes(file))];
      try { validateTextAttachments(combined); }
      catch {
        setFileStatus({ generation: scopeRef.current.generation, reading: readsRef.current > 0,
          sending: sendingRef.current, error: '未发送附件无法全部恢复：当前草稿已达到附件限制。现有草稿未被覆盖，请先处理当前附件，再重新选择未发送的文件。' });
        return false;
      }
      filesRef.current = combined;
      setFileDraft({ generation: scopeRef.current.generation, files: filesRef.current });
      return true;
    }, []);

    const removeFile = (file: TextAttachment) => {
      attachmentRevisionRef.current++;
      filesRef.current = filesRef.current.filter((candidate) => candidate !== file);
      setFileDraft({ generation, files: filesRef.current });
    };

    const setAttachmentReferenceOnly = (file: TextAttachment, referenceOnly: boolean) => {
      if (referenceOnly && !attachmentReaderEnabled) return;
      attachmentRevisionRef.current++;
      filesRef.current = filesRef.current.map((candidate) => {
        if (candidate !== file) return candidate;
        const next = { ...candidate };
        if (referenceOnly) next.referenceOnly = true;
        else delete next.referenceOnly;
        return next;
      });
      setFileDraft({ generation, files: filesRef.current });
    };

    // ── Imperative handle ───────────────────────────────────────────────────

    useImperativeHandle(ref, () => ({
      focus(position?: 'end') {
        const input = textareaRef.current;
        if (!input) return;
        input.focus({ preventScroll: true });
        if (position === 'end') input.setSelectionRange(input.value.length, input.value.length);
      },
      insertIfEmpty(text: string) {
        if (value.trim()) return;
        onChange(text);
        requestAnimationFrame(() => textareaRef.current?.focus());
      },
      insertText(text: string) {
        const ta = textareaRef.current;
        if (!ta) { onChange(value + (value ? ' ' : '') + text); return; }
        const start = ta.selectionStart ?? value.length;
        const end = ta.selectionEnd ?? value.length;
        const before = value.slice(0, start);
        const after = value.slice(end);
        const sep = before.length > 0 && !before.endsWith(' ') ? ' ' : '';
        onChange(before + sep + text + after);
        requestAnimationFrame(() => {
          const pos = start + sep.length + text.length;
          ta.setSelectionRange(pos, pos);
          ta.focus();
        });
      },
      prependText(text: string) {
        if (!text.trim()) return;
        const combined = [text, value].filter((t) => t.trim()).join('\n\n');
        onChange(combined);
        requestAnimationFrame(() => textareaRef.current?.focus());
      },
      addFiles(files: File[]) { void processFiles(files); },
      restoreFiles,
    }), [value, onChange, processFiles, restoreFiles]);

    // ── Send ────────────────────────────────────────────────────────────────

    const isCurrentRoute = useCallback((pending: PendingRouteDecision | null): pending is PendingRouteDecision =>
      pending !== null && pending === pendingRouteRef.current
      && pending.generation === scopeRef.current.generation && pending.inputRevision === valueRevisionRef.current
      && pending.attachmentRevision === attachmentRevisionRef.current && pending.decision.isCurrent(), []);
    const currentRoute = isCurrentRoute(pendingRoute) ? pendingRoute : null;
    const focusDraft = () => {
      const scope = scopeRef.current.generation;
      requestAnimationFrame(() => {
        if (scopeRef.current.generation === scope) textareaRef.current?.focus({ preventScroll: true });
      });
    };
    const returnToDraft = () => {
      updatePendingRoute(null);
      focusDraft();
    };
    const runPending = runFeedback.generation === generation && runFeedback.pending;
    const canSend = Boolean(value.trim() || attachedFiles.length > 0) && !isStreaming && !disabled && !sendDisabled && !status.reading && !status.sending && !runPending;
    const runActionOrder: RunningEnterAction[] = runningEnterAction === 'steer' ? ['queue', 'steer'] : ['steer', 'queue'];
    const runActions = runActionOrder.filter(action => action === 'queue' ? onFollowUp : onSteer);
    const primaryRunAction = runActions.at(-1);
    const canSubmitRunText = Boolean(value.trim()) && attachedFiles.length === 0 && !status.reading && !disabled && !sendDisabled && !stopPending && !runPending;

    const handleSend = useCallback(async (selection?: { pending: PendingRouteDecision; project: ComposerRouteProject | null }) => {
      if (selection ? !isCurrentRoute(selection.pending) : isCurrentRoute(pendingRouteRef.current)) return;
      const msg = value.trim();
      const submittedFiles = filesRef.current;
      if ((!msg && submittedFiles.length === 0) || isStreaming || disabled || sendDisabled || readsRef.current || sendingRef.current || runSubmission.current) return;
      const { activeApiConfig, apiConfigLoaded, apiConfigLoadError } = useSettingsStore.getState();
      const readiness = getModelConfigReadiness(activeApiConfig, apiConfigLoaded, apiConfigLoadError);
      if (sendOpensModelSetup(readiness.kind)) {
        openModelSettings();
        return;
      }
      const retainedDraftNotice = submittedFiles.length ? '草稿和附件仍保留。' : '草稿仍保留。';
      const unconfirmedSendNotice = `消息未确认送达，${retainedDraftNotice}请先核对会话记录。`;
      const sendGeneration = scopeRef.current.generation;
      const submittedRevision = valueRevisionRef.current;
      const attachmentRevision = attachmentRevisionRef.current;
      sendingRef.current = true;
      updatePendingRoute(null);
      // Retain the submitted snapshots in this closure for failed admission,
      // but do not treat them as the next draft or block text-only steering.
      filesRef.current = filesRef.current.filter((file) => !submittedFiles.includes(file));
      setFileDraft({ generation: sendGeneration, files: filesRef.current });
      setFileStatus({ generation: sendGeneration, reading: false, sending: true, error: '' });
      try {
        const files = submittedFiles.length ? submittedFiles : undefined;
        const result = selection ? await onSend(msg, files, selection.project) : await onSend(msg, files);
        if (!mountedRef.current || scopeRef.current.generation !== sendGeneration) return;
        if (result !== 'accepted') {
          const restored = restoreFiles(submittedFiles);
          const routesAvailable = typeof result === 'object' && restored
            && submittedRevision === valueRevisionRef.current && attachmentRevision === attachmentRevisionRef.current
            && result.isCurrent();
          if (routesAvailable) updatePendingRoute({ decision: result, generation: sendGeneration,
            inputRevision: submittedRevision, attachmentRevision });
          if (restored) setFileStatus({ generation: sendGeneration, reading: readsRef.current > 0, sending: false,
            error: routesAvailable ? '' : result === 'unknown' ? unconfirmedSendNotice : `消息尚未发送，${retainedDraftNotice}` });
        } else {
          if (valueRevisionRef.current === submittedRevision && valueRef.current.trim() === msg) onChange('');
        }
      } catch {
        if (mountedRef.current && scopeRef.current.generation === sendGeneration) {
          const restored = restoreFiles(submittedFiles);
          if (restored) setFileStatus({ generation: sendGeneration, reading: readsRef.current > 0, sending: false,
            error: unconfirmedSendNotice });
        }
      } finally {
        if (mountedRef.current && scopeRef.current.generation === sendGeneration) {
          sendingRef.current = false;
          setFileStatus((previous) => ({ ...previous, sending: false }));
        }
      }
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.style.height = 'auto';
          textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 220)}px`;
        }
      });
    }, [value, isStreaming, disabled, sendDisabled, onSend, onChange, restoreFiles, isCurrentRoute, updatePendingRoute]);

    const submitRunText = async (mode: RunningEnterAction, trigger?: HTMLButtonElement) => {
      const submit = mode === 'queue' ? onFollowUp : onSteer;
      if (!submit || !canSubmitRunText || runSubmission.current) return;
      if (trigger) {
        // Let the click finish assigning focus before this action is disabled or unmounted.
        queueMicrotask(() => {
          const active = document.activeElement;
          if (scopeRef.current.generation === generation && (active === trigger || active === document.body)) {
            textareaRef.current?.focus({ preventScroll: true });
          }
        });
      }
      const request = {};
      const revision = valueRevisionRef.current;
      runSubmission.current = request;
      setRunFeedback({ generation, pending: true, error: '' });
      let error = '';
      try {
        const result = submit(value.trim());
        if (result) await result;
        if (mountedRef.current && runSubmission.current === request && valueRevisionRef.current === revision) onChange('');
      } catch (cause) {
        error = `${cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '未能送达引导。'} 草稿已保留。`;
      } finally {
        if (mountedRef.current && runSubmission.current === request) {
          runSubmission.current = null;
          setRunFeedback({ generation, pending: false, error });
        }
      }
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      const alternateMode = isStreaming && runActions.length === 2 && e.shiftKey && (e.ctrlKey || e.metaKey);
      if (e.key !== 'Enter' || (e.shiftKey && !alternateMode) || e.nativeEvent.isComposing) return;
      e.preventDefault();
      if (isStreaming) {
        if (primaryRunAction) void submitRunText(alternateMode ? runActions[0] : primaryRunAction);
      } else void handleSend();
    };

    const handleInput = useCallback(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(ta.scrollHeight, 220)}px`;
    }, []);

    const handlePaste = useCallback((e: React.ClipboardEvent) => {
      const items = Array.from(e.clipboardData?.items ?? []);
      const fileItems = items.filter((item) => item.kind === 'file');
      if (!fileItems.length) return;
      e.preventDefault();
      const files = fileItems.map((item) => item.getAsFile()).filter((f): f is File => f !== null);
      void processFiles(files);
    }, [processFiles]);

    // Reflow the draft when input wraps differently after a window resize.
    useEffect(() => {
      window.addEventListener('resize', handleInput);
      return () => window.removeEventListener('resize', handleInput);
    }, [handleInput]);

    useEffect(() => {
      handleInput();
    }, [value, chatFontSize, chatFontFamily, handleInput]);

    // ── Render ──────────────────────────────────────────────────────────────

    return (
      <div className={`composer-input-root${isStreaming ? ' composer-input-root--running' : ''}`}
        onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          void processFiles(Array.from(event.dataTransfer.files));
        }}>
        {/* Hidden file input */}
        <input
          ref={fileInputRef}
          type="file"
          accept={TEXT_ATTACHMENT_ACCEPT}
          aria-label="选择文本附件"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            void processFiles(files);
            e.target.value = '';
          }}
        />

        {queueContent}
        <div className="composer-bar" role={isStreaming ? 'group' : undefined} aria-label={isStreaming ? '运行控制' : undefined}>
          {isStreaming && runControls}
          {attachedFiles.length > 0 && (
            <div className="composer-files-strip" aria-label="待发送文本附件">
              {attachedFiles.map((file, index) => (
                <div key={index} className="composer-file-chip">
                  <TextAttachmentDetails file={file} draft />
                  <label className="composer-file-mode" title={attachmentReaderEnabled
                    ? '模型需要时再读取附件正文'
                    : '读取附件正文需要开启长期记忆'}>
                    <input type="checkbox" checked={file.referenceOnly === true}
                      aria-label={`按需读取 ${file.name}`}
                      aria-description={attachmentReaderEnabled ? '勾选后，正文仅在模型读取时发送。' : '读取正文需要开启长期记忆。'}
                      disabled={disabled || status.sending || (!attachmentReaderEnabled && !file.referenceOnly)}
                      onChange={(event) => setAttachmentReferenceOnly(file, event.currentTarget.checked)} />
                    按需读取
                  </label>
                  <button type="button" className="composer-file-remove" onClick={() => removeFile(file)}
                    aria-label={'移除附件 ' + file.name} title="移除附件">
                    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                      <path d="m6 6 12 12M18 6 6 18" />
                    </svg>
                  </button>
                </div>
              ))}
            </div>
          )}
          {status.reading && <div className="composer-attachment-note" role="status">正在读取文件文字…</div>}
          {attachedFiles.length > 0 && <div className="composer-attachment-note">
            {isStreaming && '附件已暂存，本轮结束后可发送。'}{attachmentSendNote}
          </div>}
          {status.error && <div role="alert" className="composer-attachment-error">{status.error}</div>}
          {runFeedback.generation === generation && runFeedback.error && <div role="alert" className="composer-attachment-error">{runFeedback.error}</div>}
          <textarea
            className="composer-textarea"
            aria-label="消息输入"
            ref={textareaRef}
            value={value}
            onChange={(e) => {
              if (!runPending && runFeedback.error) setRunFeedback({ generation, pending: false, error: '' });
              onChange(e.target.value);
            }}
            onKeyDown={handleKeyDown}
            onInput={handleInput}
            onPaste={handlePaste}
            placeholder={
              stopPending ? '准备下一条消息…'
                : isStreaming && primaryRunAction
                ? (primaryRunAction === 'queue' ? '输入下一轮消息，按 Enter 排队…' : '给当前任务补充要求，按 Enter 发送…')
                : isStreaming
                ? 'AngelBot 正在运行…'
                : '给 AngelBot 发消息…'
            }
            rows={1}
            disabled={disabled}
          />

          {!isStreaming && (currentRoute || onCancelRouting) && (
            <section className="workspace-route-choice" role="group" aria-labelledby={routeMessageId}>
              <span id={routeMessageId} role="status">{currentRoute
                ? `${currentRoute.decision.message} 尚未发送。` : '正在确认项目归属，尚未发送。'}</span>
              <div className="workspace-route-choice__actions">
                {currentRoute ? <>
                  <button type="button" disabled={!canSend} onClick={() => { void handleSend({ pending: currentRoute, project: null }); }}>在日常中发送</button>
                  {currentRoute.decision.projects.map(project => <button type="button" key={project.id} disabled={!canSend}
                    onClick={() => { void handleSend({ pending: currentRoute, project }); }}>发到 {project.name}</button>)}
                  <button type="button" onClick={returnToDraft}>返回编辑</button>
                </> : <button type="button" onClick={() => { onCancelRouting?.(); focusDraft(); }}>取消判断</button>}
              </div>
            </section>
          )}

          <div className="composer-toolbar-row">
            <div className="env-options-row">
              <button
                type="button"
                className="composer-icon-button"
                onClick={() => fileInputRef.current?.click()}
                disabled={disabled}
                aria-label="添加文本附件"
                title="添加文本、DOCX、XLSX 或 PDF（文档原文件最多 4 MiB；文字每个 16 KiB、合计 32 KiB，最多 4 个）"
              >
                <AttachIcon />
              </button>
              <ConversationOptions key={sessionId} sessionId={sessionId} scopeKey={scopeKey} isStreaming={isStreaming} disabled={disabled} />
              {!isStreaming && <>
                <button
                  type="button"
                  className="composer-icon-button"
                  onClick={onSoundToggle}
                  aria-label="完成音效"
                  aria-pressed={soundEnabled}
                  title={soundEnabled ? '关闭完成音效' : '开启完成音效'}
                >
                  {soundEnabled ? <SoundOnIcon /> : <SoundOffIcon />}
                </button>
              </>}
            </div>
            <div className="composer-bar-right">
              {isStreaming ? (
                <>
                  {value.trim() && runActions.map(action => {
                    const primary = action === primaryRunAction;
                    const label = action === 'queue' ? '排队' : '引导';
                    return <button key={action} type="button" disabled={!canSubmitRunText}
                      className={primary ? 'composer-run-action composer-run-action--primary' : 'composer-run-action'}
                      title={`${action === 'queue' ? '当前任务结束后发送' : '给当前任务补充要求'} (${primary ? 'Enter' : 'Ctrl+Shift+Enter'})`}
                      aria-keyshortcuts={primary ? 'Enter' : 'Control+Shift+Enter Meta+Shift+Enter'}
                      onClick={event => void submitRunText(action, event.currentTarget)}>
                      {label}{primary && <span aria-hidden="true">↵</span>}
                    </button>;
                  })}
                  {runAction}
                  {onStop && <IconButton tooltip label="停止运行" className="agent-run-stop"
                    busy={stopPending} onClick={onStop}>
                    <span className="agent-run-stop-icon" />
                  </IconButton>}
                </>
              ) : (
                <button
                  type="button"
                  className="composer-submit"
                  disabled={!canSend || Boolean(currentRoute)}
                  onClick={() => { void handleSend(); }}
                  aria-label="发送"
                  title={sendOpensModelSetup(modelState) ? '先打开模型设置，保留草稿' : '发送'}
                >
                  <SendIcon />
                </button>
              )}
            </div>
          </div>
        </div>
        {idleContent && modelState === 'ready' && !disabled && !isStreaming && !sendDisabled && !currentRoute
          && !status.reading && !status.sending && !status.error && !value.trim() && attachedFiles.length === 0 && idleContent}
      </div>
    );
  }
);
function sendOpensModelSetup(kind: ModelConfigReadiness['kind']) {
  // Scripted desktop tests provide their own model without saving credentials.
  return import.meta.env.VITE_ANGELBOT_DESKTOP_E2E !== '1' && (kind === 'needs-credentials' || kind === 'invalid');
}
