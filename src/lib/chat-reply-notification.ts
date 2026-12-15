import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke, isTauriRuntime } from './invoke';

const CHAT_REPLIES_UPDATED = 'angelbot:chat-replies-updated';

export interface ChatReplyTarget {
  workspaceId: string;
  sessionId: string;
  messageId: string;
  /** Only explicit tool decisions can clear these targets. They are never unread replies. */
  kind?: 'approval';
}

export function reportVisibleChatSession(sessionId: string | null): Promise<void> {
  return invoke<void>('set_visible_chat_session', { sessionId });
}

export function listenForChatReplyActivation(activate: (target: ChatReplyTarget) => void) {
  return listen<ChatReplyTarget>('angelbot:open-chat-reply', event => activate(event.payload));
}

export function getUnreadChatReplies(): Promise<ChatReplyTarget[]> {
  return invoke<ChatReplyTarget[]>('get_unread_chat_replies');
}

export function markChatReplyRead(target: ChatReplyTarget): Promise<boolean> {
  if (target.kind === 'approval') return Promise.resolve(false);
  return invoke<boolean>('mark_chat_reply_read', { target });
}

export function announceDevChatRepliesUpdate() {
  if (!isTauriRuntime()) window.dispatchEvent(new Event(CHAT_REPLIES_UPDATED));
}

export function useUnreadChatReplies() {
  const [targets, setTargets] = useState<ChatReplyTarget[]>([]);
  const request = useRef(0);
  const marking = useRef(new Set<string>());
  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const unread = await getUnreadChatReplies();
      if (id === request.current) setTargets(unread);
    } catch {
      // A failed refresh leaves the last confirmed state visible.
    }
  }, []);
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    const read = () => { if (!disposed) void refresh(); };
    window.addEventListener('focus', read);
    window.addEventListener(CHAT_REPLIES_UPDATED, read);
    if (isTauriRuntime()) {
      // Subscribe before reading to close the startup snapshot/event race.
      void listen(CHAT_REPLIES_UPDATED, read).then(unlisten => {
        if (disposed) unlisten();
        else { stop = unlisten; read(); }
      }, read);
    } else read();
    return () => {
      disposed = true;
      ++request.current;
      stop?.();
      window.removeEventListener('focus', read);
      window.removeEventListener(CHAT_REPLIES_UPDATED, read);
    };
  }, [refresh]);
  const markRead = useCallback(async (target: ChatReplyTarget) => {
    if (marking.current.has(target.messageId)) return;
    marking.current.add(target.messageId);
    try {
      if (await markChatReplyRead(target)) await refresh();
    } catch {
      // Keep the marker until storage confirms the acknowledgement.
    } finally {
      marking.current.delete(target.messageId);
    }
  }, [refresh]);
  return { targets, markRead };
}
