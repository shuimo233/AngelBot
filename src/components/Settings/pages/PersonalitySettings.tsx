import { useState, useCallback, useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { ConversationStylePicker } from './ConversationStylePicker';
import { AssistantAvatar } from '../../AssistantAvatar';
import { PersonaNotesEditor } from './PersonaNotesEditor';
import { SettingsSection } from '../components/SettingsSection';
import { TextField } from '../components/TextField';
import { Button, TextField as PreviewField } from '../../../ui';
import { TraitSlider } from '../components/TraitSlider';
import { LearnedHabits } from '../components/LearnedHabits';
import { useSettingsStore } from '$stores/settings';
import { usePreferencesStore } from '$stores/preferences';
import { TRAIT_LABELS, defaultTraits } from '$lib/presets';
import { describeUserPreferences } from '$lib/evolution';
import { applyTavernCard, exportTavernCard, parseTavernCardFile, PERSONA_NOTES_LIMIT } from '$lib/tavern-card';
import { matchPersonalityDirection, type PersonalityMatchResult } from '$lib/commands';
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

type PersonaImportPreview = { kind: 'profile' | 'card'; fileName: string; profile: Partial<Persona> };
type PresetLookup = { status: 'idle' | 'loading' | 'unmatched' }
  | { status: 'matched'; result: PersonalityMatchResult }
  | { status: 'error'; message: string };

const personalityTabs = [
  { id: 'daily', label: '日常相处' },
  { id: 'expression', label: '表达细节' },
  { id: 'card', label: '人物卡' },
  { id: 'learning', label: '偏好学习' },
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

function CardCompatibilityNote() {
  return <p className="personality-note">对话使用名字、描述、性格和场景。开场白仅供风格参考；高级字段和扩展数据仅保留供编辑或导出。仅替换 {'{{char}}'} 和 {'{{user}}'}，人物卡不会执行脚本或授予权限。</p>;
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

function applySuggestedTraits(suggestedTraitsJson: string): TraitConfig {
  try {
    const parsed = JSON.parse(suggestedTraitsJson);
    return {
      tone: parsed.tone ?? 0,
      verbosity: parsed.verbosity ?? 0,
      formality: parsed.formality ?? 0,
      humor: parsed.humor ?? 0,
      dependence: parsed.dependence ?? 0,
      intimacy: parsed.intimacy ?? 0,
      patience: parsed.patience ?? 5,
    };
  } catch {
    return { ...defaultTraits };
  }
}

export function PersonalitySettings({ renderFrame }: {
  renderFrame?: (contents: ReactNode, navigation: ReactNode) => ReactNode;
} = {}) {
  const tabId = useId();
  const [tab, setTab] = useState<PersonalityTab>('daily');
  const contentsRef = useRef<HTMLDivElement>(null);
  const profile = useSettingsStore((s) => s.profile);
  const activeProfile = useSettingsStore((s) => s.activeProfile);
  const updateProfile = useSettingsStore((s) => s.updateProfile);
  const savedStyle = activeProfile.bio.trim();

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
    ? '偏好学习已关闭。新对话请求、任务续接和定时任务不再自动复盘或沿用推测习惯。现有记录仍可查看和清理。'
    : !memoryEnabled
      ? '长期记忆已关闭，偏好学习暂停。可在「默认工作方式」开启长期记忆；现有记录仍可查看和清理。'
      : '完成对话后按数量和频率上限复盘新增表达，会使用当前模型额度。已发送的内容仍然保留。';
  const setMemoryControls = usePreferencesStore((s) => s.setMemoryControls);
  const memoryControlsBusy = usePreferencesStore((s) => s.memoryControlsBusy);
  const memoryControlsError = usePreferencesStore((s) => s.memoryControlsError);
  const addInterest = usePreferencesStore((s) => s.addInterest);
  const removeInterest = usePreferencesStore((s) => s.removeInterest);
  const addAvoidTopic = usePreferencesStore((s) => s.addAvoidTopic);
  const removeAvoidTopic = usePreferencesStore((s) => s.removeAvoidTopic);

  const [descriptionInput, setDescriptionInput] = useState('');
  const traits: TraitConfig = {
    ...defaultTraits,
    ...profile.traits,
    // Preserve the legacy language-style setting as a fallback for profiles
    // created before fine-grained traits were introduced.
    formality: profile.traits?.formality
      ?? (profile.languageStyle === 'formal' ? 3 : profile.languageStyle === 'concise' ? 2 : 0),
  };

  const [presetLookup, setPresetLookup] = useState<PresetLookup>({ status: 'idle' });
  const presetLookupVersion = useRef(0);

  const [showEvolutionDetails, setShowEvolutionDetails] = useState(false);
  const [newInterest, setNewInterest] = useState('');
  const [newAvoidTopic, setNewAvoidTopic] = useState('');
  const [permanentMemories, setPermanentMemories] = useState<Set<string>>(new Set());
  const [loadingPermanent, setLoadingPermanent] = useState(false);
  const [evolutionProposals, setEvolutionProposals] = useState<EvolutionProposal[]>([]);
  const [proposalDrafts, setProposalDrafts] = useState<Record<string, { content: string; importance: number; permanent: boolean }>>({});
  const [loadingProposals, setLoadingProposals] = useState(false);
  const [proposalError, setProposalError] = useState<string | null>(null);
  const [cardImportMessage, setCardImportMessage] = useState<string | null>(null);
  const [importPreview, setImportPreview] = useState<PersonaImportPreview | null>(null);
  const importVersion = useRef(0);
  useEffect(() => () => {
    importVersion.current += 1;
    presetLookupVersion.current += 1;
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
      setProposalError(err instanceof Error ? err.message : '加载学习候选失败');
    } finally {
      setLoadingProposals(false);
    }
  }, []);

  // 初始化时加载
  useEffect(() => {
    if (showEvolutionDetails) {
      loadPermanentMemories();
      loadEvolutionProposals();
    }
  }, [showEvolutionDetails, loadPermanentMemories, loadEvolutionProposals]);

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

  const handleDescriptionSubmit = useCallback(async () => {
    const keywords = descriptionInput.trim();
    if (!keywords) return;
    const version = ++presetLookupVersion.current;
    setPresetLookup({ status: 'loading' });

    try {
      const result = await matchPersonalityDirection(keywords);
      if (version === presetLookupVersion.current) {
        setPresetLookup(result ? { status: 'matched', result } : { status: 'unmatched' });
      }
    } catch (err) {
      if (version === presetLookupVersion.current) {
        const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '暂时无法查找本地预设，请重试。';
        setPresetLookup({ status: 'error', message });
      }
    }
  }, [descriptionInput]);

  const handleApplyDirection = useCallback(() => {
    if (presetLookup.status !== 'matched') return;
    updateProfile({
      bio: presetLookup.result.suggested_description,
      traits: applySuggestedTraits(presetLookup.result.suggested_traits),
    });
  }, [presetLookup, updateProfile]);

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
      setProposalError(err instanceof Error ? err.message : '接受学习候选失败');
    }
  }, [loadEvolutionProposals, loadPermanentMemories, proposalDrafts]);

  const handleRejectProposal = useCallback(async (id: string) => {
    try {
      setProposalError(null);
      await rejectEvolutionProposal(id);
      await loadEvolutionProposals();
    } catch (err) {
      setProposalError(err instanceof Error ? err.message : '拒绝学习候选失败');
    }
  }, [loadEvolutionProposals]);

  const handleExport = useCallback(() => {
    const exportData = {
      version: 1,
      profile: {
        name: profile.name,
        avatar: profile.avatar,
        bio: profile.bio,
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
    const blob = new Blob([JSON.stringify(exportTavernCard(profile, profile.bio), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `angelbot-character-${profile.name || 'custom'}-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, [profile]);

  const handleImport = useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,.png,application/json,image/png';
    input.onchange = async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      const version = ++importVersion.current;
      setImportPreview(null);
      setCardImportMessage('正在读取所选文件…');
      try {
        const png = file.name.toLowerCase().endsWith('.png') || file.type === 'image/png';
        const data = png ? null : JSON.parse(await file.text());
        let preview: PersonaImportPreview;
        if (data?.profile) {
          if (typeof data.profile !== 'object' || Array.isArray(data.profile)
            || ['name', 'avatar', 'bio', 'greeting', 'personaNotes'].some(key => data.profile[key] !== undefined && typeof data.profile[key] !== 'string')) {
            throw new Error('配置中的人设字段必须是文字。');
          }
          if ((data.profile.personaNotes?.length ?? 0) > PERSONA_NOTES_LIMIT) throw new Error('人设补充不能超过 4096 字。');
          preview = { kind: 'profile', fileName: file.name, profile: {
            name: data.profile.name || '', avatar: data.profile.avatar || '',
            bio: data.profile.bio || '', greeting: data.profile.greeting || '',
            characterCard: undefined, personaNotes: data.profile.personaNotes ?? '',
            ...(data.traits ? { traits: data.traits } : {}),
          } };
        } else {
          const card = await parseTavernCardFile(file);
          preview = { kind: 'card', fileName: file.name, profile: applyTavernCard(card) };
        }
        if (version !== importVersion.current) return;
        setImportPreview(preview);
        setCardImportMessage(null);
      } catch (cause) {
        if (version !== importVersion.current) return;
        setCardImportMessage(cause instanceof Error ? cause.message : '导入失败，请检查文件格式。');
      }
    };
    input.click();
  }, []);

  const expressionSettings = tab === 'expression' && (
    <>
      <SettingsSection title="本地预设推荐" className="personality-preset-section">
        <form className="personality-preset-form" onSubmit={(event) => {
          event.preventDefault();
          void handleDescriptionSubmit();
        }}>
          <TextField
            label="相处关键词"
            value={descriptionInput}
            placeholder="例如：稳重、善于倾听"
            onChange={(value) => {
              presetLookupVersion.current += 1;
              setDescriptionInput(value);
              setPresetLookup({ status: 'idle' });
            }}
          />
          <Button
            type="submit"
            variant="secondary"
            disabled={presetLookup.status === 'loading' || !descriptionInput.trim()}
          >
            {presetLookup.status === 'loading' ? '查找中…' : '查找预设'}
          </Button>
        </form>
        {presetLookup.status === 'error' && <p className="match-error" role="alert">{presetLookup.message}</p>}
        {presetLookup.status === 'unmatched' && <p className="personality-note" role="status">
          未匹配到本地预设。可以换几个关键词，或继续手写相处方式。
        </p>}
        {presetLookup.status === 'matched' && (
          <div className="personality-preset-result">
            <div className="personality-preset-result-copy">
              <h4>{presetLookup.result.direction_name}</h4>
              <p>{presetLookup.result.suggested_description}</p>
              <p className="personality-note">应用会替换草稿中的相处方式和性格参数。</p>
            </div>
            <Button variant="secondary" size="small" onClick={handleApplyDirection}>应用到草稿</Button>
          </div>
        )}
      </SettingsSection>

      <SettingsSection title="表达与开场">
        <div className="traits-grid personality-expression-grid">
          {(Object.keys(TRAIT_LABELS) as TraitName[]).map((trait) => (
            <TraitSlider
              key={trait}
              name={trait}
              value={traits[trait]}
              onChange={(v) => handleTraitChange(trait, v)}
            />
          ))}
          <TextField
            label="开场白"
            value={profile.greeting}
            placeholder="例如：欢迎回来，今天想聊些什么？"
            multiline
            rows={2}
            onChange={(greeting) => updateProfile({ greeting })}
          />
        </div>
      </SettingsSection>
    </>
  );

  const cardSettings = tab === 'card' && (
    <>
      <SettingsSection title="人物卡与世界书" status={profile.characterCard ? '已导入角色卡' : undefined}>
        <div className="personality-card-file-grid">
          <div className="personality-card-file-group">
            <div className="personality-section-actions">
              <Button onClick={handleImport}><UploadIcon />导入人物卡或配置</Button>
            </div>
            <p className="personality-note">支持人物卡 V1–V3（JSON、含卡数据的 PNG）或 AngelBot 配置。</p>
          </div>
          <div className="personality-card-file-group">
            <div className="personality-section-actions">
              <Button variant="ghost" onClick={handleExport}><DownloadIcon />导出配置</Button>
              <Button variant="ghost" onClick={handleTavernExport}><DownloadIcon />导出角色卡</Button>
            </div>
            <p className="personality-note">角色卡导出为 JSON，V1 转为 V2。</p>
          </div>
        </div>
        {importPreview && <section className="personality-card-review" aria-label="导入预览">
          <h4>{importPreview.kind === 'card' ? '人物卡预览' : '配置预览'}：{importPreview.fileName}</h4>
          <p className="personality-note">应用将替换名字、头像、相处方式、开场白和人设补充。缺少的字段会清空。</p>
          {importPreview.kind === 'card' ? <CardCompatibilityNote /> : <p className="personality-note">导入配置会移除原角色卡，并应用文件中的性格微调参数（若有）。</p>}
          <div className="personality-card-fields">
            <PreviewField label="预览名字" value={importPreview.profile.name ?? ''} readOnly />
            <PreviewField label="预览开场白（风格参考）" value={importPreview.profile.greeting ?? ''} readOnly multiline rows={2} />
            <div className="personality-card-field-wide">
              <PreviewField label="预览相处方式" value={importPreview.profile.bio ?? ''} readOnly multiline rows={3} />
            </div>
            {importPreview.profile.characterCard && <>
              <PreviewField label="预览角色性格" value={importPreview.profile.characterCard.personality} readOnly multiline rows={2} />
              <PreviewField label="预览场景" value={importPreview.profile.characterCard.scenario} readOnly multiline rows={2} />
            </>}
          </div>
          <PersonaNotesEditor key={importPreview.fileName} card={importPreview.profile.characterCard}
            value={importPreview.profile.personaNotes ?? ''} preview onChange={personaNotes => setImportPreview(previous => previous ? { ...previous, profile: { ...previous.profile, personaNotes } } : previous)} />
          {importPreview.profile.avatar && <p className="personality-note">头像随草稿替换。预览不会加载外部图片。</p>}
          <div className="personality-section-actions">
            <button type="button" className="btn btn-primary" onClick={() => {
              importVersion.current += 1;
              updateProfile(importPreview.profile); setImportPreview(null);
              setCardImportMessage('已应用到草稿，点击右上角「保存」后保留。');
            }}>应用到草稿</button>
            <button type="button" className="btn btn-secondary" onClick={() => {
              importVersion.current += 1;
              setImportPreview(null); setCardImportMessage('已取消导入，原有草稿未改变。');
            }}>取消导入</button>
          </div>
        </section>}
        {cardImportMessage && <p className="personality-note" role="status">{cardImportMessage}</p>}

        <div className="personality-card-supplement">
          <PersonaNotesEditor card={profile.characterCard} value={profile.personaNotes ?? ''} onChange={personaNotes => updateProfile({ personaNotes })} />
        </div>
      </SettingsSection>
      {profile.characterCard && (
        <SettingsSection title="角色卡字段">
          {!importPreview && <CardCompatibilityNote />}
          <div className="personality-card-fields">
            <TextField
              label="角色性格"
              value={profile.characterCard.personality}
              multiline
              rows={3}
              onChange={(personality) => updateProfile({ characterCard: { ...profile.characterCard!, personality } })}
            />
            <TextField
              label="场景"
              value={profile.characterCard.scenario}
              multiline
              rows={3}
              onChange={(scenario) => updateProfile({ characterCard: { ...profile.characterCard!, scenario } })}
            />
            <TextField
              label="系统提示"
              value={profile.characterCard.systemPrompt}
              multiline
              rows={3}
              onChange={(systemPrompt) => updateProfile({ characterCard: { ...profile.characterCard!, systemPrompt } })}
            />
            <TextField
              label="后续回复指引"
              value={profile.characterCard.postHistoryInstructions}
              multiline
              rows={3}
              onChange={(postHistoryInstructions) => updateProfile({ characterCard: { ...profile.characterCard!, postHistoryInstructions } })}
            />
            <div className="personality-card-field-wide">
              <TextField
                label="示例对话"
                value={profile.characterCard.mesExample}
                multiline
                rows={4}
                onChange={(mesExample) => updateProfile({ characterCard: { ...profile.characterCard!, mesExample } })}
              />
            </div>
          </div>
        </SettingsSection>
      )}
    </>
  );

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
          <button type="button" className="btn btn-secondary btn-sm" aria-expanded={showEvolutionDetails}
            onClick={() => setShowEvolutionDetails(!showEvolutionDetails)}>
            {showEvolutionDetails ? '收起' : '查看详情'}
          </button>
        </div>
        <p className="evolution-hint" aria-live="polite">{learningHint}</p>
        {memoryControlsError && <p role="alert">偏好学习开关未能同步。{memoryControlsError}</p>}
      </div>

      {showEvolutionDetails && (
        <div className="personality-learning-details">
          <div className="personality-learning-overview">
            <LearnedHabits enabled={learningActive} />
            <div className="evolution-summary">
              <h4>当前设定的偏好</h4>
              <pre>{describeUserPreferences(preferences)}</pre>
            </div>
          </div>

          <div className="evolution-proposals">
            <div className="evolution-proposals-header">
              <div>
                <h4>待确认的学习项</h4>
                <p>手动复盘只产生候选，接受后才写入长期记忆。重复表达的轻微偏好可作为回应默认值，不能改变操作权限。</p>
              </div>
              <button
                className="btn btn-secondary btn-sm"
                onClick={loadEvolutionProposals}
                disabled={loadingProposals}
              >
                {loadingProposals ? '刷新中...' : '刷新'}
              </button>
            </div>

            {proposalError && <p className="proposal-error">{proposalError}</p>}

            {!loadingProposals && evolutionProposals.length === 0 && (
              <div className="proposal-empty">暂无待确认学习项</div>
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
                  <div className="proposal-item" key={proposal.id}>
                    <div className="proposal-meta">
                      <span className="proposal-type">
                        {isMemory ? '记忆候选' : '偏好候选'}
                      </span>
                      {proposal.category && (
                        <span className="proposal-category">{proposal.category}</span>
                      )}
                    </div>

                    {isMemory ? (
                      <>
                        <textarea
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
                            不遗忘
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
                      <button className="btn btn-primary btn-sm" onClick={() => handleAcceptProposal(proposal)}>
                        接受
                      </button>
                      <button className="btn btn-secondary btn-sm" onClick={() => handleRejectProposal(proposal.id)}>
                        拒绝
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
                      <button className="tag-remove" onClick={() => removeInterest(t)}>×</button>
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
                <button type="button" aria-label="添加感兴趣的话题" onClick={handleAddInterest}>添加</button>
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
                      <button className="tag-remove" onClick={() => removeAvoidTopic(t)}>×</button>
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
                <button type="button" aria-label="添加想避免的话题" onClick={handleAddAvoidTopic}>添加</button>
              </div>
            </div>
          </div>
        </div>
      )}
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
        <div className="personality-daily-editor">
          <ConversationStylePicker value={profile.bio} verbosity={traits.verbosity} onChange={(bio) => updateProfile({ bio })} />
          <div className="personality-basic-fields">
            <div className="personality-identity">
              <AssistantAvatar />
              <label className="personality-name">
                <span>名字</span>
                <input value={profile.name} placeholder="AngelBot" onChange={(event) => updateProfile({ name: event.target.value })} />
              </label>
            </div>
            <div className="personality-editor-label">
              <label htmlFor={`${tabId}-bio`}>相处方式</label>
              <Button variant="ghost" size="small" onClick={() => activateTab('expression')}>
                查找相处预设
              </Button>
            </div>
            <textarea
              className="ui-input ui-textarea"
              id={`${tabId}-bio`}
              aria-describedby={`${tabId}-bio-help`}
              value={profile.bio}
              placeholder="例如：办事先说结论，聊天时听我慢慢说。"
              rows={5}
              onChange={(event) => updateProfile({ bio: event.target.value })}
            />
            <small id={`${tabId}-bio-help`} className="personality-note">选中的风格会填在这里，也可以自己写。</small>
            {savedStyle && savedStyle !== profile.bio.trim() && <dl className="personality-saved-style">
              <dt>已保存的相处方式</dt>
              <dd>{savedStyle}</dd>
            </dl>}
          </div>
        </div>
      </PersonalityTabPanel>

      <PersonalityTabPanel id={tabId} tab="expression" active={tab === 'expression'}>
        {expressionSettings}
      </PersonalityTabPanel>

      <PersonalityTabPanel id={tabId} tab="card" active={tab === 'card'}>
        {cardSettings}
      </PersonalityTabPanel>

      <PersonalityTabPanel id={tabId} tab="learning" active={tab === 'learning'}>
        {learningSettings}
      </PersonalityTabPanel>
    </div>
  );
  return renderFrame ? renderFrame(contents, navigation) : contents;
}
