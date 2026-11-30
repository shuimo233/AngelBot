import { invoke } from '$lib/invoke';

export type QueuedFollowUp = { id: string; text: string; unconfirmed?: boolean };

export type QueueAction =
  | { kind: 'read' }
  | { kind: 'add' | 'edit'; id: string; text: string }
  | { kind: 'claim' | 'release' | 'moveUp' | 'remove'; id: string };

export function composerQueue(sessionId: string, action: QueueAction): Promise<QueuedFollowUp[]> {
  return invoke('composer_queue', { sessionId, action });
}
