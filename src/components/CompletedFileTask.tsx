import { useId, useState } from 'react';
import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Nodes } from 'mdast';
import { authoritativeToolResultsByCallId } from '$lib/commands/agent-event';
import { isResultUnknown, projectCommandExited } from '$lib/tool-action-result';
import type { Message, ToolCall } from '$types';
import { Button, Dialog } from '../ui';
import { WorkspaceFileLink, workspaceFilePath, workspaceFilePathFromHref } from './MessageMarkdown';
import { groupBlocksIntoSegments } from './ContentBlockRenderer';
import './CompletedFileTask.css';

const fileActions: Record<string, string> = { read_file: '读取', write_file: '写入', edit_file: '编辑' };
const visibleStepLimit = 20;

function filePath(call: ToolCall): string | null {
  try {
    return workspaceFilePath(JSON.parse(call.arguments)?.path);
  } catch {
    return null;
  }
}

function fileReceipts(final: Message, byId: ReadonlyMap<string, Message>) {
  // Approval continuations are linked to their preceding assistant reply, not
  // to nearby turns. Tool IDs collapse repeated projections of the same call.
  const chain: Message[] = [];
  const visited = new Set<string>();
  let current: Message | undefined = final;
  while (current?.role === 'assistant' && !visited.has(current.id)) {
    chain.push(current);
    visited.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  chain.reverse();
  const history = chain.flatMap(message => message.toolResults ?? []);
  const results = authoritativeToolResultsByCallId(history);
  const calls = new Map<string, ToolCall>();
  for (const message of chain) {
    for (const call of message.toolCalls ?? []) if (!calls.has(call.id)) calls.set(call.id, call);
  }
  return { history, results, calls };
}

export type DeliveredFile = { path: string; receipt: 'written' | 'writtenAndRead' | 'read' };
const receiptLabels = { written: '已写入', writtenAndRead: '已写入并读回', read: '已读回' };
const cachedReplyPaths = new WeakMap<Message, Set<string>>();

function replyFileLinks(message: Message): Set<string> {
  const cached = cachedReplyPaths.get(message);
  if (cached) return cached;
  const lastSegment = !message.content.trim() && groupBlocksIntoSegments(message.timelineBlocks ?? []).at(-1);
  const text = message.content.trim() || (lastSegment && lastSegment.kind === 'text' ? lastSegment.content : '');
  const paths = new Set<string>();
  if (text.toLowerCase().includes('angelbot-file:')) {
    const definitions = new Map<string, string>();
    const references: string[] = [];
    const add = (url?: string) => {
      const path = workspaceFilePathFromHref(url);
      if (path) paths.add(path);
    };
    function visit(node: Nodes) {
      if (node.type === 'link') add(node.url);
      if (node.type === 'linkReference') references.push(node.identifier);
      if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
      if ('children' in node) node.children.forEach(visit);
    }
    visit(fromMarkdown(text));
    for (const ref of references) add(definitions.get(ref));
  }
  cachedReplyPaths.set(message, paths);
  return paths;
}

export function completedReplyDeliveries(messages: readonly Message[], sessionId: string) {
  const byId = new Map(messages.filter(message => message.sessionId === sessionId).map(message => [message.id, message]));
  const deliveries = new Map<string, DeliveredFile[]>();
  for (const final of byId.values()) {
    if (final.role !== 'assistant' || final.taskRun?.status !== 'completed') continue;
    const { history, calls, results } = fileReceipts(final, byId);
    if ([...results.values()].some(isResultUnknown)) continue;
    const written = new Map<string, DeliveredFile>();
    let commandExited = false;
    let checkedCommandFiles = false;
    const readAfterCommand = new Set<string>();
    for (const result of history) {
      if (results.get(result.callId) !== result) continue;
      const call = calls.get(result.callId);
      if (!call || result.toolName !== call.name) continue;
      if (call.name === 'run_project_command') {
        commandExited = projectCommandExited(result);
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(fileActions, call.name)) continue;
      const path = filePath(call);
      if (!path || result.confirmationStatus === 'rejected' || result.confirmationStatus === 'cancelled') continue;
      const succeeded = result.success && result.confirmationStatus !== 'pending' && result.verification?.matched !== false;
      if (call.name === 'read_file') {
        if (commandExited) checkedCommandFiles = true;
        if (written.has(path)) written.set(path, { path, receipt: succeeded ? 'writtenAndRead' : 'written' });
        if (succeeded && commandExited) readAfterCommand.add(path);
        else readAfterCommand.delete(path);
      } else if (succeeded) {
        readAfterCommand.delete(path);
        written.set(path, { path, receipt: 'written' });
      } else {
        readAfterCommand.delete(path);
        written.delete(path);
      }
    }
    if (checkedCommandFiles) {
      const links = replyFileLinks(final);
      if (links.size) {
        const namedFiles: DeliveredFile[] = [];
        for (const path of links) {
          const direct = written.get(path);
          if (direct) namedFiles.push(direct);
          else if (readAfterCommand.has(path)) namedFiles.push({ path, receipt: 'read' });
        }
        if (namedFiles.length) deliveries.set(final.id, namedFiles);
        continue;
      }
    }
    if (written.size) deliveries.set(final.id, [...written.values()]);
  }
  return deliveries;
}

export function ReplyFileDelivery({ files, label = '本次交付文件' }: { files: (DeliveredFile & { buttonId?: string })[]; label?: string }) {
  return <ul className="reply-file-delivery" aria-label={label}>
    {files.map(({ path, receipt, buttonId }) => {
      const slash = path.lastIndexOf('/');
      return <li key={path}>
        <WorkspaceFileLink path={path} id={buttonId} description={receiptLabels[receipt]}>
          <span className="reply-file-delivery__file">
            <strong>{path.slice(slash + 1)}</strong>
            {slash > 0 && <span className="reply-file-delivery__directory">{path.slice(0, slash)}</span>}
          </span>
          <span className="reply-file-delivery__receipt">{receiptLabels[receipt]}</span>
        </WorkspaceFileLink>
      </li>;
    })}
  </ul>;
}

export function latestCompletedFileTask(messages: readonly Message[], sessionId: string) {
  // Only offer the same files the reply itself can deliver. A later lookup or
  // failed operation must not replace the last confirmed delivery.
  const deliveries = completedReplyDeliveries(messages, sessionId);
  if (!deliveries.size) return null;
  const scoped = messages.filter(message => message.sessionId === sessionId);
  const byId = new Map(scoped.map(message => [message.id, message]));
  for (let index = scoped.length - 1; index >= 0; index--) {
    const final = scoped[index];
    const files = deliveries.get(final.id);
    if (!files || !final.taskRun) continue;

    const { results, calls } = fileReceipts(final, byId);

    const written = new Set<string>();
    const steps = [...calls.values()].flatMap(call => {
      if (!Object.prototype.hasOwnProperty.call(fileActions, call.name)) return [];
      const result = results.get(call.id);
      if (!result || result.toolName !== call.name || result.confirmationStatus === 'pending'
        || result.confirmationStatus === 'cancelled') return [];
      const path = filePath(call);
      if (!path) return [];
      const verified = result.verification?.matched !== false;
      const succeeded = result.success && verified && result.confirmationStatus !== 'rejected';
      const action = call.name === 'read_file' && succeeded && written.has(path) ? '读回' : fileActions[call.name];
      if (call.name !== 'read_file' && succeeded) written.add(path);
      const status = result.confirmationStatus === 'rejected' ? '已拒绝'
        : !verified ? '复核不一致'
        : !succeeded ? '失败'
        : result.confirmationStatus === 'approved' ? '批准后完成' : '完成';
      return [{ id: call.id, action, path, status }];
    });
    if (steps.length) {
      return { id: final.id, files, goal: final.taskRun.goal.trim().slice(0, 160), total: steps.length, steps: steps.slice(-visibleStepLimit) };
    }
  }
  return null;
}

export function CompletedFileTask({ task }: { task: NonNullable<ReturnType<typeof latestCompletedFileTask>> }) {
  const headingId = useId();
  const [showSteps, setShowSteps] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const previewCount = 3;

  return (
    <section className="workspace-completed-file-task" aria-labelledby={headingId}>
      <div className="workspace-completed-file-task__heading">
        <h3 id={headingId} className="workbench-record__title">最近成果</h3>
        <Button size="small" variant="ghost" aria-haspopup="dialog" onClick={() => setShowSteps(true)}>查看步骤</Button>
      </div>
      {task.goal && <p className="workspace-completed-file-task__goal" title={task.goal}>{task.goal}</p>}
      <ReplyFileDelivery label="最近交付文件" files={expanded ? task.files : task.files.slice(0, previewCount)} />
      {task.files.length > previewCount && (
        <Button size="small" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起文件' : `查看全部 ${task.files.length} 个文件`}
        </Button>
      )}
      <Dialog open={showSteps} title="文件步骤" className="workbench-record-dialog"
        onClose={() => setShowSteps(false)} initialFocusSelector=".workbench-record-dialog__close">
        <Button size="small" className="workbench-record-dialog__close" onClick={() => setShowSteps(false)}>关闭</Button>
        <div className="workbench-record-dialog__body workspace-completed-file-task__steps" tabIndex={0} role="region" aria-label="文件步骤内容">
          {task.goal && <p className="workspace-completed-file-task__goal">{task.goal}</p>}
          <p className="workbench-record__meta">{task.total} 个文件步骤</p>
          {task.total > task.steps.length && <p>显示最近 {task.steps.length} 个步骤</p>}
          <ol aria-label="已记录的文件步骤">
            {task.steps.map(step => <li key={step.id}><span>{step.action} <code>{step.path}</code></span><span>{step.status}</span></li>)}
          </ol>
        </div>
      </Dialog>
    </section>
  );
}
