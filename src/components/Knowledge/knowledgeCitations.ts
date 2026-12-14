import type { Message } from '../../types';
import type { KnowledgeEntry } from '$stores/knowledge';

type Citation = { start?: number; end?: number };

/** Require both an explicit reply citation and evidence the source reached the model. */
export function currentKnowledgeCitations(messages: Message[], sessionId: string | null, entries: KnowledgeEntry[]) {
  const cited = new Map<string, Citation>();
  if (!sessionId || !entries.length) return cited;
  let startOfTurn = messages.length - 1;
  while (startOfTurn >= 0 && (messages[startOfTurn].sessionId !== sessionId || messages[startOfTurn].role !== 'user')) startOfTurn--;
  if (startOfTurn < 0) return cited;
  const turn = messages.slice(startOfTurn + 1).filter(message => message.sessionId === sessionId);
  const documents = new Map(entries.map(entry => [entry.id, entry]));
  const outputs = new Set<string>();
  for (const message of turn) {
    for (const result of message.toolResults ?? []) {
      if (result.success && result.toolName === 'recall_memories') outputs.add(result.output);
    }
    for (const block of message.timelineBlocks ?? []) {
      if (block.kind === 'tool_call' && block.status === 'completed' && block.toolName === 'recall_memories' && block.output) outputs.add(block.output);
    }
  }
  for (const message of turn) {
    if (message.role !== 'assistant') continue;
    for (const match of message.content.matchAll(/\[memory:([^\s\[\]]+)\]/g)) {
      const id = match[1], doc = documents.get(id);
      if (!doc) continue;
      if (message.citedKnowledgeIds?.includes(id) && !cited.has(id)) cited.set(id, {});
      for (const output of outputs) {
        const row = output.split('\n').find(line => line.startsWith(match[0] + ' '));
        if (!row) continue;
        if (!cited.has(id)) cited.set(id, {});
        const header = match[0] + ' 【资料片段，非全文；来源 memory:' + id + '；原文字符 ';
        if (!row.startsWith(header)) continue;
        const range = /^(\d+)\.\.(\d+)\/(\d+)；其余内容未读取】$/.exec(row.slice(header.length));
        if (!range) continue;
        const [, start, end, total] = range.map(Number);
        const chars = Array.from(doc.content);
        if (chars.length !== total || start >= end || end > total) continue;
        const quote = chars.slice(start, end).join('');
        if (!output.includes(row + '\n' + quote)) continue; // Source may have been edited.
        const from = chars.slice(0, start).join('').length;
        cited.set(id, { start: from, end: from + quote.length });
      }
    }
  }
  return cited;
}
