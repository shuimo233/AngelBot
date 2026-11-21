import { listen } from '@tauri-apps/api/event';
import { invoke } from './invoke';

export interface ChatReplyTarget {
  workspaceId: string;
  sessionId: string;
  messageId: string;
}

export function reportVisibleChatSession(sessionId: string | null): Promise<void> {
  return invoke<void>('set_visible_chat_session', { sessionId });
}

export function listenForChatReplyActivation(activate: (target: ChatReplyTarget) => void) {
  return listen<ChatReplyTarget>('angelbot:open-chat-reply', event => activate(event.payload));
}
