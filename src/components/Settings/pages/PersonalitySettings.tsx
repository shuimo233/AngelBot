import { useState, useCallback, useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { AssistantAvatar } from '../../AssistantAvatar';
import { PersonaWritingField, PersonalityCardFields, personalityCardFields, type PersonalityCardText } from './PersonalityCardFields';
import { PersonalityChatDialog } from './PersonalityChatDialog';
import { PersonaNotesEditor } from './PersonaNotesEditor';
import { SettingsSection } from '../components/SettingsSection';
import { Button, Dialog } from '../../../ui';
import './PersonalityReading.css';
import { TraitSlider } from '../components/TraitSlider';
import { LearnedHabits } from '../components/LearnedHabits';
import { useSettingsStore } from '$stores/settings';
import { usePreferencesStore } from '$stores/preferences';
import { TRAIT_LABELS, defaultTraits } from '$lib/presets';
import { describeUserPreferences } from '$lib/evolution';
import {
  applyTavernCard,
  exportTavernCard,
  getPersonalityCardFields,
  parseTavernCardFile,
  personalityCardForModel,
  updatePersonalityCardFields,
  PERSONA_NOTES_LIMIT,
} from '$lib/tavern-card';
import {
  acceptEvolutionProposal,
  getEvolutionProposals,
  rejectEvolutionProposal,
  setMemoryPermanent,
  getMemories,
  type EvolutionProposal,
  type RustMemory,
} from '$lib/commands/memory';
import type { Persona, TraitName, TraitConfig } from '$types';
import './PersonalitySections.css';
import './PersonalityReviewActions.css';

type PersonaImportPreview = { kind: 'profile' | 'card'; fileName: string; profile: Partial<Persona> };

const personalityTabs = [
  { id: 'daily', label: '基础人格' },
  { id: 'card', label: '人物卡' },
  { id: 'learning', label: '自主学习' },
] as const;
type PersonalityTab = typeof personalityTabs[number]['id'];

function PersonalityTabPanel({ id, tab, active, children }: {
  id: string;
  tab: PersonalityTab;
  active: boolean;
  children: ReactNode;
}) {
  return <section className="personality-tab-panel" data-tab={tab} role="tabpanel" id={`${id}-${tab}-panel`}
    aria-labelledby={`${id}-${tab}`} tabIndex={0} hidden={!active}>
    {children}
  </section>;
}

const DownloadIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

const UploadIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="17 8 12 3 7 8" />
    <line x1="12" y1="3" x2="12" y2="15" />
  </svg>
);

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

export function PersonalitySettings({ renderFrame }: {
  renderFrame?: (contents: ReactNode, navigation: ReactNode) => ReactNode;
} = {}) {
  const tabId = useId();
  const [tab, setTab] = useState<PersonalityTab>('daily');
  const contentsRef = useRef<HTMLDivElement>(null);
  const profile = useSettingsStore((s) => s.profile);
  const activeProfile = useSettingsStore((s) => s.activeProfile);
  const updateProfile = useSettingsStore((s) => s.updateProfile);
  const currentCard = getPersonalityCardFields(profile);
  const savedCard = getPersonalityCardFields(activeProfile);
  const cardDraftChanged = profile.name !== activeProfile.name
    || profile.avatar !== activeProfile.avatar
    || profile.greeting !== activeProfile.greeting
    || profile.personaNotes !== activeProfile.personaNotes
    || profile.traits !== activeProfile.traits
    || profile.characterCard !== activeProfile.characterCard
    || personalityCardFields.some(({ key }) => currentCard[key] !== savedCard[key]);
  const applyCardChanges = (changes: PersonalityCardText) => updateProfile(
    updatePersonalityCardFields(useSettingsStore.getState().profile, changes),
  );

  const activateTab = (next: PersonalityTab) => {
    setTab(next);
    document.getElementById(`${tabId}-${next}`)?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    const body = contentsRef.current?.closest<HTMLElement>('.settings-page-body');
    if (body) body.scrollTop = 0;
  }, [tab]);

  const preferences = usePreferencesStore((s) => s.preferences);
  const memoryEnabled = preferences.habits.useLongTermMemory ?? true;
  const learningActive = preferences.evolutionEnabled && memoryEnabled;
  const learningHint = !preferences.evolutionEnabled
    ? '偏好学习已关闭。回复时不会再参考自动学到的习惯，已有记录仍可查看和清理。'
    : !memoryEnabled
      ? '长期记忆已关闭，偏好学习暂停。可在「默认工作方式」重新开启长期记忆。'
      : '会不时从对话中整理新的交流偏好，使用当前模型额度。';
  const setMemoryControls = usePreferencesStore((s) => s.setMemoryControls);
  const memoryControlsBusy = usePreferencesStore((s) => s.memoryControlsBusy);
  const memoryControlsError = usePreferencesStore((s) => s.memoryControlsError);
  const addInterest = usePreferencesStore((s) => s.addInterest);
  const removeInterest = usePreferencesStore((s) => s.removeInterest);
  const addAvoidTopic = usePreferencesStore((s) => s.addAvoidTopic);
  const removeAvoidTopic = usePreferencesStore((s) => s.removeAvoidTopic);

  const traits: TraitConfig = {
    ...defaultTraits,
    ...profile.traits,
    // Preserve the legacy language-style setting as a fallback for profiles
    // created before fine-grained traits were introduced.
    formality: profile.traits?.formality
      ?? (profile.languageStyle === 'formal' ? 3 : profile.languageStyle === 'concise' ? 2 : 0),
  };

  const [newInterest, setNewInterest] = useState('');
  const [newAvoidTopic, setNewAvoidTopic] = useState('');
  const [permanentMemories, setPermanentMemories] = useState<Set<string>>(new Set());
  const [loadingPermanent, setLoadingPermanent] = useState(false);
  const [evolutionProposals, setEvolutionProposals] = useState<EvolutionProposal[]>([]);
  const [proposalDrafts, setProposalDrafts] = useState<Record<string, { content: string; importance: number; permanent: boolean }>>({});
  const [loadingProposals, setLoadingProposals] = useState(false);
  const [pendingProposal, setPendingProposal] = useState<string>();
  const [proposalError, setProposalError] = useState<string | null>(null);
  const [cardDialog, setCardDialog] = useState<'import' | 'chat' | null>(null);
  const [cardStatus, setCardStatus] = useState('');
  const [cardImportMessage, setCardImportMessage] = useState<string | null>(null);
  const [importPreview, setImportPreview] = useState<PersonaImportPreview | null>(null);
  const importVersion = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const cardReview = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const review = cardReview.current;
    if (review?.closest('[role="dialog"]')?.contains(document.activeElement)) {
      review.focus();
    }
  }, [importPreview?.fileName]);
  useEffect(() => setCardStatus(''), [activeProfile]);
  useEffect(() => () => {
    importVersion.current += 1;
  }, []);
  // 加载永久记忆列表
  const loadPermanentMemories = useCallback(async () => {
    setLoadingPermanent(true);
    try {
      const memories: RustMemory[] = await getMemories();
      const permanent = new Set(
        memories.filter((m) => m.is_permanent).map((m) => m.content)
      );
      setPermanentMemories(permanent);
    } catch {
      // ignore
    } finally {
      setLoadingPermanent(false);
    }
  }, []);

  const loadEvolutionProposals = useCallback(async () => {
    setLoadingProposals(true);
    setProposalError(null);
    try {
      const proposals = await getEvolutionProposals('pending');
      setEvolutionProposals(proposals);
      setProposalDrafts((prev) => {
        const next = { ...prev };
        for (const proposal of proposals) {
          if (proposal.proposalType !== 'memory') continue;
          if (!next[proposal.id]) {
            next[proposal.id] = {
              content: proposal.content ?? '',
              importance: proposal.importance ?? 5,
              permanent: false,
            };
          }
        }
        return next;
      });
    } catch (err) {
      setProposalError(err instanceof Error ? err.message : '暂时无法读取待确认的建议，请重试。');
    } finally {
      setLoadingProposals(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'learning') {
      loadPermanentMemories();
      loadEvolutionProposals();
    }
  }, [tab, loadPermanentMemories, loadEvolutionProposals]);

  // 切换永久标记
  const togglePermanent = useCallback(async (topic: string, isInterest: boolean) => {
    try {
      const memories: RustMemory[] = await getMemories();
      const category = isInterest ? 'preference' : 'personality';
      const existing = memories.find(
        (m) => m.content === topic && m.category === category
      );
      if (existing) {
        await setMemoryPermanent(existing.id, !existing.is_permanent);
        setPermanentMemories((prev) => {
          const next = new Set(prev);
          if (existing.is_permanent) {
            next.delete(topic);
          } else {
            next.add(topic);
          }
          return next;
        });
      }
    } catch {
      // ignore
    }
  }, []);

  const handleTraitChange = useCallback((trait: TraitName, value: number) => {
    updateProfile({ traits: { ...traits, [trait]: value } });
  }, [traits, updateProfile]);

  const handleAddInterest = () => {
    if (newInterest.trim()) {
      addInterest(newInterest.trim());
      setNewInterest('');
    }
  };

  const handleAddAvoidTopic = () => {
    if (newAvoidTopic.trim()) {
      addAvoidTopic(newAvoidTopic.trim());
      setNewAvoidTopic('');
    }
  };

  const updateProposalDraft = useCallback((
    id: string,
    patch: Partial<{ content: string; importance: number; permanent: boolean }>
  ) => {
    setProposalDrafts((prev) => {
      const current = prev[id] ?? { content: '', importance: 5, permanent: false };
      return {
        ...prev,
        [id]: { ...current, ...patch },
      };
    });
  }, []);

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
      await loadPermanentMemories();
    } catch (err) {
      setProposalError(err instanceof Error ? err.message : '暂时无法采用这条建议，请重试。');
    } finally {
      setPendingProposal(undefined);
    }
  }, [loadEvolutionProposals, loadPermanentMemories, proposalDrafts]);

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

  const handleExport = useCallback(() => {
    const exportData = {
      version: 1,
      profile: {
        name: profile.name,
        avatar: profile.avatar,
        bio: profile.bio,
        interactionHabits: profile.interactionHabits,
        dialogueExamples: profile.dialogueExamples,
        greeting: profile.greeting,
        personaNotes: profile.personaNotes ?? '',
      },
      traits,
      exportedAt: new Date().toISOString(),
    };

    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `angelbot-persona-${profile.name || 'custom'}-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, [profile, traits]);

  const handleTavernExport = useCallback(() => {
    const blob = new Blob([JSON.stringify(exportTavernCard(profile), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `angelbot-character-${profile.name || 'custom'}-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, [profile]);

  const handleImport = async (file: File) => {
    const version = ++importVersion.current;
    setImportPreview(null);
    setCardImportMessage('正在读取文件…');
    setCardDialog('import');
    try {
      const png = file.name.toLowerCase().endsWith('.png') || file.type === 'image/png';
      const data = png ? null : JSON.parse(await file.text());
      let preview: PersonaImportPreview;
      if (data?.profile) {
        if (typeof data.profile !== 'object' || Array.isArray(data.profile)
          || ['name', 'avatar', 'bio', 'interactionHabits', 'dialogueExamples', 'greeting', 'personaNotes']
            .some(key => data.profile[key] !== undefined && typeof data.profile[key] !== 'string')) {
          throw new Error('配置中的人设字段必须是文字。');
        }
        if ((data.profile.personaNotes?.length ?? 0) > PERSONA_NOTES_LIMIT) throw new Error('人设补充不能超过 4096 字。');
        preview = { kind: 'profile', fileName: file.name, profile: {
          name: data.profile.name || '', avatar: data.profile.avatar || '',
          bio: data.profile.bio || '', greeting: data.profile.greeting || '',
          interactionHabits: data.profile.interactionHabits, dialogueExamples: data.profile.dialogueExamples,
          characterCard: undefined, personaNotes: data.profile.personaNotes ?? '',
          ...(data.traits ? { traits: data.traits } : {}),
        } };
      } else {
        const card = await parseTavernCardFile(file);
        preview = { kind: 'card', fileName: file.name, profile: {
          interactionHabits: undefined, dialogueExamples: undefined, ...applyTavernCard(card),
        } };
      }
      if (version !== importVersion.current) return;
      setImportPreview(preview);
      setCardImportMessage(null);
    } catch (cause) {
      if (version !== importVersion.current) return;
      setCardImportMessage(cause instanceof Error ? cause.message : '导入失败，请检查文件格式。');
    }
  };

  const expressionSettings = tab === 'card' && (
      <SettingsSection title="表达与开场">
        <PersonaWritingField variant="greeting" label="开场白" value={profile.greeting}
          placeholder="欢迎回来，今天想聊些什么？" onChange={greeting => updateProfile({ greeting })} />
        <div className="traits-grid personality-expression-grid">
          {(Object.keys(TRAIT_LABELS) as TraitName[]).map((trait) => (
            <TraitSlider
              key={trait}
              name={trait}
              value={traits[trait]}
              onChange={(v) => handleTraitChange(trait, v)}
            />
          ))}
        </div>
      </SettingsSection>
  );

  const closeCardDialog = () => {
    importVersion.current += 1;
    setImportPreview(null);
    setCardImportMessage(null);
    setCardDialog(null);
  };

  const previewFields = importPreview && getPersonalityCardFields({ ...profile, ...importPreview.profile });
  const importDialog = (
    <Dialog open={cardDialog === 'import'} title="导入人物卡" onClose={closeCardDialog} className="personality-dialog personality-review-dialog"
      initialFocusSelector=".personality-card-review">
      <div className="personality-review-body">
      {importPreview && previewFields && <section ref={cardReview} tabIndex={-1} className="personality-card-review" aria-label="导入预览">
        <header className="personality-import-heading">
          <div className="personality-file-action">
            <span>{importPreview.fileName}</span>
            <Button size="small" variant="ghost" onClick={() => fileInput.current?.click()}>重选文件</Button>
          </div>
          <h4 className="personality-import-name">{importPreview.profile.name?.trim() || '未命名角色'}</h4>
          {importPreview.profile.greeting?.trim() && <blockquote>{importPreview.profile.greeting}</blockquote>}
        </header>
        <dl className="personality-import-text">
          {[
            ...personalityCardFields.map(({ key, label }) => [label, previewFields[key]]),
            ['角色性格', importPreview.profile.characterCard?.personality],
          ].map(([label, content]) => content?.trim() && <div key={label}>
            <dt>{label}</dt><dd>{content}</dd>
          </div>)}
        </dl>
        {importPreview.kind === 'profile' && <p className="personality-note">应用配置会移除原人物卡。如果文件有滑块设置，也会一起应用。</p>}
        <PersonaNotesEditor key={importPreview.fileName} card={importPreview.profile.characterCard}
          value={importPreview.profile.personaNotes ?? ''} preview onChange={personaNotes => setImportPreview(previous => previous ? { ...previous, profile: { ...previous.profile, personaNotes } } : previous)} />
        {importPreview.profile.avatar && <p className="personality-note">预览不会加载头像。</p>}
        <p className="personality-note">应用会替换草稿中的名字、头像、开场白、卡片正文和人设补充。</p>
      </section>}
      {cardImportMessage && <div className="personality-file-action">
        <p className="personality-note" role="status">{cardImportMessage}</p>
        <Button variant="secondary" size="small" onClick={() => fileInput.current?.click()}>重选文件</Button>
      </div>}
      </div>
      <div className="personality-review-footer">
        <Button variant="ghost" onClick={closeCardDialog}>取消</Button>
        {importPreview && <Button variant="primary" onClick={() => {
          updateProfile(importPreview.profile);
          setCardStatus('已应用到草稿。保存后用于后续对话。');
          closeCardDialog();
        }}>应用到草稿</Button>}
      </div>
    </Dialog>
  );

  const cardSettings = tab === 'card' && (
    <>
      <header className="personality-editor-identity">
        <AssistantAvatar draftAvatar={profile.avatar ?? ''} />
        <div className="personality-editor-intro">
          <strong title={profile.name}>{profile.name.trim() || 'AngelBot'}</strong>
          {currentCard.roleBackground.trim() && <p>{currentCard.roleBackground}</p>}
        </div>
        <div className="persona-file-actions" role="group" aria-label="人物卡文件">
          <Button variant="ghost" title="导入酒馆 JSON、PNG 人物卡或 AngelBot 配置" onClick={() => fileInput.current?.click()}><UploadIcon />导入人物卡</Button>
          <Button variant="ghost" title="保存为酒馆 JSON" onClick={handleTavernExport}><DownloadIcon />导出人物卡</Button>
          <Button variant="ghost" title="保存 AngelBot 人设和表达设置" onClick={handleExport}><DownloadIcon />导出配置</Button>
        </div>
      </header>
      <SettingsSection title="相处设定">
        <PersonalityCardFields fields={personalityCardFields.slice(1)} card={currentCard}
          onChange={(key, value) => applyCardChanges({ [key]: value })} />
        <Button className="persona-trial-link" variant="ghost" onClick={() => setCardDialog('chat')}>试写人物卡 <span aria-hidden="true">→</span></Button>
        {cardDraftChanged && cardStatus && <p className="personality-note" role="status">{cardStatus}</p>}
      </SettingsSection>
      <SettingsSection title="角色背景">
        <PersonaNotesEditor card={profile.characterCard} value={profile.personaNotes ?? ''} onChange={personaNotes => updateProfile({ personaNotes })} />
      </SettingsSection>
      {expressionSettings}
      {profile.characterCard && (
        <SettingsSection title="原卡内容" status="已导入人物卡">
          <div className="persona-source-writing">
            <PersonaWritingField label="原卡角色性格" value={profile.characterCard.personality}
              onChange={personality => updateProfile({ characterCard: { ...profile.characterCard!, personality } })} />
            <PersonaWritingField label="原卡系统提示" value={profile.characterCard.systemPrompt}
              onChange={systemPrompt => updateProfile({ characterCard: { ...profile.characterCard!, systemPrompt } })} />
            <PersonaWritingField label="后续回复指引" value={profile.characterCard.postHistoryInstructions}
              onChange={postHistoryInstructions => updateProfile({ characterCard: { ...profile.characterCard!, postHistoryInstructions } })} />
          </div>
        </SettingsSection>
      )}
    </>
  );

  const manualPreferenceSummary = describeUserPreferences(preferences);
  const learningSettings = tab === 'learning' && (
    <SettingsSection title="偏好学习">
      <div className="personality-learning-toggle">
        <div className="personality-learning-controls">
          <label className="toggle-label">
            <input
              type="checkbox"
              checked={preferences.evolutionEnabled}
              disabled={memoryControlsBusy}
              onChange={(e) => void setMemoryControls({ evolutionEnabled: e.target.checked })}
            />
            <span>启用偏好学习</span>
          </label>
        </div>
        <p className="evolution-hint" aria-live="polite">{learningHint}</p>
        {memoryControlsError && <p role="alert">偏好学习设置暂不可用。{memoryControlsError}</p>}
      </div>

      <div className="personality-learning-details">
        <div className="personality-learning-overview">
          <LearnedHabits enabled={learningActive} />
          {manualPreferenceSummary && <div className="evolution-summary">
            <h4>当前设定的偏好</h4>
            <p className="personality-preference-lines">{manualPreferenceSummary}</p>
          </div>}
        </div>

        <div className="evolution-proposals">
          <div className="evolution-proposals-header">
            <div>
              <h4>待确认的建议</h4>
            </div>
            <button
              className="btn btn-ghost btn-sm"
              aria-label="刷新待确认的建议"
              onClick={loadEvolutionProposals}
              disabled={loadingProposals || pendingProposal !== undefined}
            >
              {loadingProposals ? '正在刷新…' : '刷新'}
            </button>
          </div>

          {proposalError && <p className="proposal-error">{proposalError}</p>}

          {!loadingProposals && evolutionProposals.length === 0 && (
            <div className="proposal-empty">没有待确认的建议。</div>
          )}

          <div className="proposal-list">
            {evolutionProposals.map((proposal) => {
              const draft = proposalDrafts[proposal.id] ?? {
                content: proposal.content ?? '',
                importance: proposal.importance ?? 5,
                permanent: false,
              };
              const isMemory = proposal.proposalType === 'memory';
              return (
                <div className="proposal-item" key={proposal.id} aria-busy={pendingProposal === proposal.id}>
                  <div className="proposal-meta">
                    <span className="proposal-type">
                      {isMemory ? '记忆建议' : '偏好建议'}
                    </span>
                    {proposal.category && (
                      <span className="proposal-category">{proposal.category}</span>
                    )}
                  </div>

                  {isMemory ? (
                    <>
                      <textarea
                        aria-label="建议记住的内容"
                        className="proposal-content-input"
                        value={draft.content}
                        rows={2}
                        onChange={(e) => updateProposalDraft(proposal.id, { content: e.target.value })}
                      />
                      <div className="proposal-controls">
                        <label>
                          重要性
                          <input
                            type="number"
                            min={1}
                            max={10}
                            value={draft.importance}
                            onChange={(e) => updateProposalDraft(proposal.id, { importance: Number(e.target.value) })}
                          />
                        </label>
                        <label className="proposal-permanent">
                          <input
                            type="checkbox"
                            checked={draft.permanent}
                            onChange={(e) => updateProposalDraft(proposal.id, { permanent: e.target.checked })}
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
                    <button className="btn btn-ghost btn-sm" disabled={loadingProposals || pendingProposal !== undefined} onClick={() => handleRejectProposal(proposal.id)}>
                      忽略
                    </button>
                    <button className="btn btn-secondary btn-sm" disabled={loadingProposals || pendingProposal !== undefined || (isMemory && !draft.content.trim())} onClick={() => handleAcceptProposal(proposal)}>
                      {isMemory ? '加入长期记忆' : '更新偏好'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="personality-learning-topics">
          <div className="topic-group">
            <span className="field-label">
              感兴趣的话题
              {loadingPermanent && <span className="loading-dots">...</span>}
            </span>
            <div className="topic-tags">
              {preferences.topics.interests.map((t) => {
                const isPermanent = permanentMemories.has(t);
                return (
                  <span key={t} className={`tag interest${isPermanent ? ' permanent' : ''}`}>
                    {isPermanent && <ShieldIcon />}
                    <span className="tag-text">{t}</span>
                    <button
                      className="tag-pin"
                      onClick={() => togglePermanent(t, true)}
                      title={isPermanent ? '取消永久保留' : '永久保留'}
                    >
                      <PinIcon permanent={isPermanent} />
                    </button>
                    <button className="tag-remove" aria-label={`移除感兴趣的话题：${t}`} onClick={() => removeInterest(t)}>×</button>
                  </span>
                );
              })}
            </div>
            <div className="topic-input-row">
              <input
                type="text"
                aria-label="感兴趣的话题"
                value={newInterest}
                onChange={(e) => setNewInterest(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleAddInterest()}
                placeholder="添加话题..."
              />
              <button type="button" aria-label="添加感兴趣的话题" disabled={!newInterest.trim()} onClick={handleAddInterest}>添加</button>
            </div>
          </div>

          <div className="topic-group">
            <span className="field-label">想避免的话题</span>
            <div className="topic-tags">
              {preferences.topics.avoidTopics.map((t) => {
                const isPermanent = permanentMemories.has(t);
                return (
                  <span key={t} className={`tag avoid${isPermanent ? ' permanent' : ''}`}>
                    {isPermanent && <ShieldIcon />}
                    <span className="tag-text">{t}</span>
                    <button
                      className="tag-pin"
                      onClick={() => togglePermanent(t, false)}
                      title={isPermanent ? '取消永久保留' : '永久保留'}
                    >
                      <PinIcon permanent={isPermanent} />
                    </button>
                    <button className="tag-remove" aria-label={`移除想避免的话题：${t}`} onClick={() => removeAvoidTopic(t)}>×</button>
                  </span>
                );
              })}
            </div>
            <div className="topic-input-row">
              <input
                type="text"
                aria-label="想避免的话题"
                value={newAvoidTopic}
                onChange={(e) => setNewAvoidTopic(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleAddAvoidTopic()}
                placeholder="添加话题..."
              />
              <button type="button" aria-label="添加想避免的话题" disabled={!newAvoidTopic.trim()} onClick={handleAddAvoidTopic}>添加</button>
            </div>
          </div>
        </div>
      </div>
    </SettingsSection>
  );

  const navigation = (
    <div className="personality-tabs" role="tablist" aria-label="性格设置分类" aria-orientation="horizontal">
      {personalityTabs.map(({ id, label }, index) => <button key={id} type="button" role="tab"
        id={`${tabId}-${id}`} tabIndex={tab === id ? 0 : -1} aria-selected={tab === id} aria-controls={`${tabId}-${id}-panel`}
        onClick={() => activateTab(id)} onKeyDown={(event) => {
          const count = personalityTabs.length;
          const next = event.key === 'ArrowRight' ? (index + 1) % count
            : event.key === 'ArrowLeft' ? (index + count - 1) % count
            : event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : null;
          if (next === null) return;
          event.preventDefault();
          activateTab(personalityTabs[next].id);
        }}>{label}</button>)}
    </div>
  );

  const contents = (
    <div ref={contentsRef} className="settings-page-content personality-settings">
      {!renderFrame && navigation}
      <PersonalityTabPanel id={tabId} tab="daily" active={tab === 'daily'}>
        <SettingsSection title="当前人物卡" className="personality-current-card"
          status={cardDraftChanged ? '未保存' : '已保存'}>
          <div className="personality-card-cover">
            <AssistantAvatar draftAvatar={profile.avatar ?? ''} />
            <div className="personality-card-body">
              <label className="personality-name">
                <span>名字</span>
                <input value={profile.name} placeholder="AngelBot" onChange={(event) => updateProfile({ name: event.target.value })} />
              </label>
              <PersonalityCardFields fields={personalityCardFields.slice(0, 1)} card={currentCard} onChange={(key, value) => applyCardChanges({ [key]: value })} />
            </div>
          </div>
          {tab === 'daily' && cardDraftChanged && cardStatus && <p className="personality-note" role="status">{cardStatus}</p>}
        </SettingsSection>
        <button type="button" className="persona-learning-row" aria-labelledby={`${tabId}-learning-link`}
          aria-describedby={`${tabId}-learning-state`} onClick={() => activateTab('learning')}>
          <span id={`${tabId}-learning-link`}>管理学习偏好</span>
          <span id={`${tabId}-learning-state`}>{learningActive ? '已开启' : preferences.evolutionEnabled ? '已暂停' : '已关闭'}</span>
          <span aria-hidden="true">›</span>
        </button>
      </PersonalityTabPanel>

      <PersonalityTabPanel id={tabId} tab="card" active={tab === 'card'}>
        {cardSettings}
      </PersonalityTabPanel>

      <PersonalityTabPanel id={tabId} tab="learning" active={tab === 'learning'}>
        {learningSettings}
      </PersonalityTabPanel>
      <input hidden type="file" ref={fileInput} accept=".json,.png,application/json,image/png" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void handleImport(file);
      }} />
      {importDialog}
      {cardDialog === 'chat' && <PersonalityChatDialog card={currentCard} name={profile.name}
        makeModelCard={changes => personalityCardForModel({ ...profile, ...updatePersonalityCardFields(profile, changes) })}
        onClose={closeCardDialog} onAdopt={(changes) => {
          applyCardChanges(changes);
          setCardStatus('已采纳到草稿。保存后用于后续对话。');
          closeCardDialog();
        }} />}
    </div>
  );
  return renderFrame ? renderFrame(contents, navigation) : contents;
}
