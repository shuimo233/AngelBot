import { useEffect, useState } from 'react';
import { useKnowledgeStore } from '$stores/knowledge';
import { useNavigationStore } from '$stores/navigation';
import { useWorkspacesStore } from '$stores/workspaces';
import { AssistantAvatar, useActiveAssistantName } from './AssistantAvatar';

export { pickTodayAutomations } from './WorkspaceReminders';

const DISMISS_PREFIX = 'angelbot.emptyState.dismissed.';
const KNOWLEDGE_SUGGESTION_KEY = 'no-knowledge';

export interface StarterPrompt {
  key: string;
  title: string;
  prompt: string;
}

const PERSONAL_STARTERS: StarterPrompt[] = [
  {
    key: 'plan-today',
    title: '整理今天的安排',
    prompt: '帮我把今天要处理的事情整理成按优先级排序的行动清单。先问我缺少的关键信息。',
  },
  {
    key: 'create-reminder',
    title: '创建一个提醒',
    prompt: '请帮我创建一个提醒：',
  },
  {
    key: 'use-knowledge',
    title: '根据资料整理内容',
    prompt: '根据我的资料库，整理一份关于……的摘要，并标注不确定信息。',
  },
];

const PROJECT_STARTERS: StarterPrompt[] = [
  {
    key: 'understand-project',
    title: '了解当前项目',
    prompt: '先阅读当前项目的关键文件，概括它的目标、当前状态、风险和下一步。不要修改文件。',
  },
  {
    key: 'diagnose-problem',
    title: '处理一个明确问题',
    prompt: '请先定位并说明这个问题的原因，再给出最小修改方案：',
  },
  {
    key: 'review-changes',
    title: '检查近期变更',
    prompt: '检查当前项目的未提交修改，指出潜在问题并给出验证建议，不要直接改动。',
  },
];

export function starterPromptsForWorkspace(isProject: boolean): StarterPrompt[] {
  return isProject ? PROJECT_STARTERS : PERSONAL_STARTERS;
}

export function greetingForHour(hour: number): string {
  if (hour < 12) return '早上好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function isSuggestionDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISS_PREFIX + KNOWLEDGE_SUGGESTION_KEY) === '1';
  } catch {
    return false;
  }
}

function dismissSuggestion(): void {
  try {
    localStorage.setItem(DISMISS_PREFIX + KNOWLEDGE_SUGGESTION_KEY, '1');
  } catch {
    // localStorage 不可用时忽略，建议下次仍会展示
  }
}

export function ChatStarterPrompts({ isProject, onDraftSelect }: {
  isProject: boolean;
  onDraftSelect: (prompt: string) => void;
}) {
  return (
    <section className="messages-empty-starters" aria-label="对话示例">
      {starterPromptsForWorkspace(isProject).map((starter) => (
        <button key={starter.key} type="button" className="messages-empty-starter"
          onClick={() => onDraftSelect(starter.prompt)}>
          {starter.title}
        </button>
      ))}
    </section>
  );
}

export function ChatEmptyState() {
  const assistantName = useActiveAssistantName();
  const activeWorkspaceKind = useWorkspacesStore((state) =>
    state.workspaces.find((workspace) => workspace.id === state.activeWorkspaceId)?.kind);

  return (
    <div className="messages-empty">
      {activeWorkspaceKind === 'personal' ? <div className="messages-empty-identity">
        <AssistantAvatar />
        <div><p className="messages-empty-name">{assistantName}</p><h2 className="messages-empty-title">{greetingForHour(new Date().getHours())}</h2></div>
      </div> : <h2 className="messages-empty-title">{greetingForHour(new Date().getHours())}</h2>}
      {activeWorkspaceKind === 'project' && <p className="messages-empty-hint">在工作台查看文件和任务。</p>}
    </div>
  );
}

export function ChatKnowledgeSuggestion({ onDismiss }: { onDismiss?: () => void }) {
  const hasKnowledge = useKnowledgeStore((state) => state.entries.length > 0);
  const hasLoaded = useKnowledgeStore((state) => state.hasLoaded);
  const knowledgeLoading = useKnowledgeStore((state) => state.isLoading);
  const knowledgeError = useKnowledgeStore((state) => state.error);
  const setPage = useNavigationStore((state) => state.setPage);
  const [dismissed, setDismissed] = useState(isSuggestionDismissed);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    if (dismissed || hasKnowledge || hasLoaded || checked) return;
    setChecked(true);
    const state = useKnowledgeStore.getState();
    if (!state.isLoading && !state.hasLoaded) void state.loadKnowledge();
  }, [checked, dismissed, hasKnowledge, hasLoaded]);

  if (dismissed || hasKnowledge || !hasLoaded || knowledgeLoading || knowledgeError) return null;
  return (
    <div className="messages-empty-suggestion">
      <button type="button" className="messages-empty-suggestion-action" onClick={() => setPage('knowledge')}>
        添加第一条资料
      </button>
      <button type="button" className="messages-empty-suggestion-dismiss" aria-label="忽略添加资料建议"
        onClick={() => { dismissSuggestion(); setDismissed(true); onDismiss?.(); }}>
        ×
      </button>
    </div>
  );
}
