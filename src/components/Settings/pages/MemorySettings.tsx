import { useCallback, useEffect, useState } from 'react';
import { useNavigationStore } from '$stores/navigation';
import { usePreferencesStore } from '$stores/preferences';
import { describeUserPreferences } from '$lib/evolution';
import { memoryCategoryLabel } from '../../Memory/memoryPresentation';
import { Button, Dialog, IconButton, InlineNotice, Input } from '../../../ui';
import { LearnedHabits } from '../components/LearnedHabits';
import { SettingsSection, SettingsRow } from '../components/SettingsSection';
import { ToggleField } from '../components/ToggleField';
import {
  acceptEvolutionProposal,
  getEvolutionProposals,
  rejectEvolutionProposal,
  setMemoryPermanent,
  getMemories,
  type EvolutionProposal,
} from '$lib/commands/memory';
import './PersonalitySections.css';
import './PersonalityReviewActions.css';
import './PersonalityReading.css';
import './MemorySettings.css';

type ProposalDraft = { content: string; importance: number; permanent: boolean };

export function useProposalEdits() {
  return useState<Record<string, ProposalDraft>>({});
}

export type ProposalEdits = ReturnType<typeof useProposalEdits>;

function originalDraft(proposal: EvolutionProposal): ProposalDraft {
  return { content: proposal.content ?? '', importance: proposal.importance ?? 5, permanent: false };
}

interface MemorySettingsProps {
  proposalEdits?: ProposalEdits;
  onOpenLibrary?: (tab: 'facts' | 'constraints') => void;
}

export function MemorySettings({ proposalEdits, onOpenLibrary = useNavigationStore.getState().openLibrary }: MemorySettingsProps) {
  const [showHabits, setShowHabits] = useState(false);
  const preferences = usePreferencesStore((s) => s.preferences);
  const memoryEnabled = preferences.habits.useLongTermMemory ?? true;
  const setMemoryControls = usePreferencesStore((s) => s.setMemoryControls);
  const memoryControlsBusy = usePreferencesStore((s) => s.memoryControlsBusy);
  const memoryControlsError = usePreferencesStore((s) => s.memoryControlsError);
  const learningHint = !preferences.evolutionEnabled
    ? '回复时停用学到的习惯。已有记录仍可查看或清理。'
    : !memoryEnabled
      ? '长期记忆已关闭，偏好学习暂停。'
      : '从对话中学习交流偏好，使用当前模型额度。';
  const summary = showHabits && describeUserPreferences(preferences);
  const [topicVersion, setTopicVersion] = useState(0);
  const refreshTopics = useCallback(() => setTopicVersion(v => v + 1), []);

  return <div className="settings-page-content memory-settings">
    <div className="settings-rows" role="group" aria-label="记忆开关" aria-busy={memoryControlsBusy}>
      <ToggleField label="使用长期记忆" description="关闭后，新回合、续接和定时任务停用记忆。已有记忆保留。"
        checked={memoryEnabled} disabled={memoryControlsBusy}
        onChange={(useLongTermMemory) => void setMemoryControls({ useLongTermMemory })} />
      <ToggleField label="启用偏好学习" description={learningHint}
        checked={preferences.evolutionEnabled} disabled={memoryControlsBusy}
        onChange={(evolutionEnabled) => void setMemoryControls({ evolutionEnabled })} />
      {memoryControlsError && <InlineNotice tone="danger">记忆设置未能同步。{memoryControlsError}</InlineNotice>}
      <SettingsRow title="管理记录">
        <Button size="small" onClick={() => onOpenLibrary('facts')}>关于我</Button>
        <Button size="small" onClick={() => onOpenLibrary('constraints')}>约定</Button>
        <Button size="small" aria-haspopup="dialog" onClick={() => setShowHabits(true)}>学习记录</Button>
      </SettingsRow>
    </div>

    <MemoryProposals refreshTopics={refreshTopics} edits={proposalEdits} />
    <TopicSettings version={topicVersion} />

    <Dialog open={showHabits} title="学习记录" className="memory-learning-records"
      initialFocusSelector="input[type=search]" onClose={() => setShowHabits(false)}
      headerActions={<IconButton label="关闭学习记录" onClick={() => setShowHabits(false)}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M3 3l10 10M3 13 13 3" />
        </svg>
      </IconButton>}>
      <LearnedHabits enabled={preferences.evolutionEnabled && memoryEnabled} />
      {summary && <div className="evolution-summary">
        <h4>当前设定的偏好</h4>
        <p className="personality-preference-lines">{summary}</p>
      </div>}
    </Dialog>
  </div>;
}

function MemoryProposals({ refreshTopics, edits }: { refreshTopics: () => void; edits?: ProposalEdits }) {
  const [evolutionProposals, setEvolutionProposals] = useState<EvolutionProposal[]>([]);
  const localEdits = useProposalEdits();
  const [proposalDrafts, setProposalDrafts] = edits ?? localEdits;
  const [loadingProposals, setLoadingProposals] = useState(true);
  const [pendingProposal, setPendingProposal] = useState<string>();
  const [proposalError, setProposalError] = useState<string | null>(null);

  const loadEvolutionProposals = useCallback(async () => {
    setLoadingProposals(true);
    setProposalError(null);
    try {
      const proposals = await getEvolutionProposals('pending');
      setEvolutionProposals(proposals);
      setProposalDrafts(previous => {
        const pending = new Set(proposals.map(proposal => proposal.id));
        if (Object.keys(previous).every(id => pending.has(id))) return previous;
        return Object.fromEntries(Object.entries(previous).filter(([id]) => pending.has(id)));
      });
    } catch (err) {
      setProposalError(err instanceof Error ? err.message : '暂时无法读取待确认的建议，请重试。');
    } finally {
      setLoadingProposals(false);
    }
  }, [setProposalDrafts]);

  useEffect(() => { void loadEvolutionProposals(); }, [loadEvolutionProposals]);

  function updateProposalDraft(proposal: EvolutionProposal, patch: Partial<ProposalDraft>) {
    setProposalDrafts(previous => {
      const initial = originalDraft(proposal);
      const draft = { ...(previous[proposal.id] ?? initial), ...patch };
      const next = { ...previous, [proposal.id]: draft };
      if (draft.content === initial.content && draft.importance === initial.importance && !draft.permanent) {
        delete next[proposal.id];
      }
      return next;
    });
  }

  const handleAcceptProposal = useCallback(async (proposal: EvolutionProposal) => {
    setPendingProposal(proposal.id);
    try {
      setProposalError(null);
      const draft = proposalDrafts[proposal.id];
      await acceptEvolutionProposal({
        id: proposal.id,
        content: proposal.proposalType === 'memory' ? draft?.content ?? proposal.content ?? '' : undefined,
        importance: proposal.proposalType === 'memory' ? draft?.importance ?? proposal.importance ?? 5 : undefined,
        permanent: proposal.proposalType === 'memory' ? draft?.permanent ?? false : undefined,
      });
      await loadEvolutionProposals();
      refreshTopics();
    } catch (err) {
      setProposalError(err instanceof Error ? err.message : '暂时无法采用这条建议，请重试。');
    } finally {
      setPendingProposal(undefined);
    }
  }, [loadEvolutionProposals, refreshTopics, proposalDrafts]);

  const handleRejectProposal = useCallback(async (id: string) => {
    setPendingProposal(id);
    try {
      setProposalError(null);
      await rejectEvolutionProposal(id);
      await loadEvolutionProposals();
    } catch (err) {
      setProposalError(err instanceof Error ? err.message : '暂时无法忽略这条建议，请重试。');
    } finally {
      setPendingProposal(undefined);
    }
  }, [loadEvolutionProposals]);

  return <SettingsSection title="待确认的建议"
    status={!loadingProposals && !proposalError && evolutionProposals.length === 0 ? '暂无' : undefined}
    action={<Button size="small" variant="ghost" aria-label="刷新待确认的建议"
      onClick={loadEvolutionProposals} busy={loadingProposals} disabled={pendingProposal !== undefined}>
      {loadingProposals ? '正在刷新…' : '刷新'}
    </Button>}>
    {proposalError && <InlineNotice tone="danger">{proposalError}</InlineNotice>}
    {evolutionProposals.length > 0 && <div className="personality-learning-details">
      <div className="proposal-list">
        {evolutionProposals.map((proposal) => {
          const draft = proposalDrafts[proposal.id] ?? originalDraft(proposal);
          const isMemory = proposal.proposalType === 'memory';
          const busy = loadingProposals || pendingProposal !== undefined;
          const invalid = isMemory && (!draft.content.trim() || !Number.isInteger(draft.importance)
            || draft.importance < 1 || draft.importance > 10);
          return (
            <div className="proposal-item" key={proposal.id} aria-busy={pendingProposal === proposal.id}>
              <div className="proposal-meta">
                <span className="proposal-type">
                  {isMemory ? '记忆建议' : '偏好建议'}
                </span>
                {proposal.category && (
                  <span className="proposal-category">{memoryCategoryLabel(proposal.category)}</span>
                )}
              </div>

              {isMemory ? (
                <>
                  <textarea
                    aria-label="建议记住的内容"
                    disabled={busy}
                    className="proposal-content-input"
                    value={draft.content}
                    rows={2}
                    onChange={(e) => updateProposalDraft(proposal, { content: e.target.value })}
                  />
                  <div className="proposal-controls">
                    <label>
                      重要性
                      <input
                        type="number"
                        disabled={busy}
                        min={1}
                        max={10}
                        value={draft.importance}
                        onChange={(e) => updateProposalDraft(proposal, { importance: Number(e.target.value) })}
                      />
                    </label>
                    <label className="proposal-permanent">
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={draft.permanent}
                        onChange={(e) => updateProposalDraft(proposal, { permanent: e.target.checked })}
                      />
                      永久保留
                    </label>
                  </div>
                </>
              ) : (
                <pre className="proposal-json">{proposal.preferencesJson}</pre>
              )}

              {proposal.summary && (
                <p className="proposal-summary">{proposal.summary}</p>
              )}

              <div className="proposal-actions">
                <Button variant="ghost" size="small" disabled={busy} onClick={() => handleRejectProposal(proposal.id)}>
                  忽略
                </Button>
                <Button size="small" disabled={busy || invalid} onClick={() => handleAcceptProposal(proposal)}>
                  {isMemory ? '加入长期记忆' : '更新偏好'}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>}
  </SettingsSection>;
}

const PinIcon = ({ permanent }: { permanent: boolean }) =>
  permanent ? (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
      <path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/>
    </svg>
  ) : (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/>
    </svg>
  );

const ShieldIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
  </svg>
);

type TopicMemory = { id: string; content: string; category: string; is_permanent: boolean };

function TopicSettings({ version }: { version: number }) {
  const topics = usePreferencesStore(s => s.preferences.topics);
  const addInterest = usePreferencesStore(s => s.addInterest);
  const removeInterest = usePreferencesStore(s => s.removeInterest);
  const addAvoid = usePreferencesStore(s => s.addAvoidTopic);
  const removeAvoid = usePreferencesStore(s => s.removeAvoidTopic);
  const [records, setRecords] = useState<TopicMemory[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const hasTopics = topics.interests.length + topics.avoidTopics.length > 0;

  useEffect(() => {
    if (!hasTopics) return;
    let active = true;
    setError('');
    setRecords([]);
    void getMemories().then(memories => {
      if (active) setRecords(memories.filter(m => m.category === 'preference' || m.category === 'personality'));
    }).catch(() => { if (active) setError('暂时无法核对话题的保留状态。'); });
    return () => { active = false; };
  }, [version, hasTopics]);

  async function togglePermanent(record: TopicMemory) {
    setBusy(true);
    setError('');
    try {
      await setMemoryPermanent(record.id, !record.is_permanent);
      setRecords(current => current.map(m => m.id === record.id ? { ...m, is_permanent: !record.is_permanent } : m));
    } catch {
      setError('未能修改保留状态，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return <SettingsSection title="话题偏好">
    <div className="personality-learning-topics">
      <TopicGroup label="感兴趣的话题" kind="interest" topics={topics.interests} onAdd={addInterest}
        onRemove={removeInterest} records={records} onToggle={togglePermanent} busy={busy} />
      <TopicGroup label="想避免的话题" kind="avoid" topics={topics.avoidTopics} onAdd={addAvoid}
        onRemove={removeAvoid} records={records} onToggle={togglePermanent} busy={busy} />
    </div>
    {hasTopics && error && <InlineNotice tone="danger">{error}</InlineNotice>}
  </SettingsSection>;
}

function TopicGroup({ label, kind, topics, onAdd, onRemove, records, onToggle, busy }: {
  label: string;
  kind: 'interest' | 'avoid';
  topics: string[];
  onAdd: (topic: string) => void;
  onRemove: (topic: string) => void;
  records: TopicMemory[];
  onToggle: (record: TopicMemory) => void;
  busy: boolean;
}) {
  const [value, setValue] = useState('');
  const category = kind === 'interest' ? 'preference' : 'personality';
  const add = () => {
    if (!value.trim()) return;
    onAdd(value.trim());
    setValue('');
  };

  return <div className="topic-group">
    <span className="field-label">{label}</span>
    <div className="memory-topic-input">
      <Input type="text" aria-label={label} value={value} onChange={e => setValue(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) add(); }} />
      <Button size="small" aria-label={'添加' + label} disabled={!value.trim()} onClick={add}>添加</Button>
    </div>
    {topics.length > 0 && <div className="topic-tags">{topics.map(topic => {
      // A manually entered topic may have no backing memory. Never pin an unrelated record.
      const matches = records.filter(m => m.content === topic && m.category === category);
      const record = matches.length === 1 ? matches[0] : undefined;
      const pinLabel = record?.is_permanent ? '取消永久保留' : '永久保留';
      return <span key={topic} className={'tag ' + kind + (record?.is_permanent ? ' permanent' : '')}>
        {record?.is_permanent && <ShieldIcon />}
        <span className="tag-text">{topic}</span>
        {record && <button type="button" className="tag-pin" onClick={() => onToggle(record)} disabled={busy}
          title={pinLabel} aria-label={pinLabel + '：' + topic}>
          <PinIcon permanent={record.is_permanent} />
        </button>}
        <button type="button" className="tag-remove" aria-label={'移除' + label + '：' + topic} onClick={() => onRemove(topic)}>×</button>
      </span>;
    })}</div>}
  </div>;
}
