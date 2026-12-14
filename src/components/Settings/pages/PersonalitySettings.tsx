import { useState, useCallback, useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { AssistantAvatar } from '../../AssistantAvatar';
import { PersonaWritingField, PersonalityCardFields, personalityCardFields, type PersonalityCardText } from './PersonalityCardFields';
import { PersonalityChatDialog } from './PersonalityChatDialog';
import { PersonaNotesEditor } from './PersonaNotesEditor';
import { SettingsSection } from '../components/SettingsSection';
import { Button, Dialog } from '../../../ui';
import './PersonalityReading.css';
import { TraitSlider } from '../components/TraitSlider';
import { useSettingsStore } from '$stores/settings';
import { usePreferencesStore } from '$stores/preferences';
import { TRAIT_LABELS, defaultTraits } from '$lib/presets';
import {
  applyTavernCard,
  exportTavernCard,
  getPersonalityCardFields,
  parseTavernCardFile,
  personalityCardForModel,
  updatePersonalityCardFields,
  PERSONA_NOTES_LIMIT,
} from '$lib/tavern-card';
import type { Persona, TraitName, TraitConfig } from '$types';
import './PersonalitySections.css';
import './PersonalityReviewActions.css';

type PersonaImportPreview = { kind: 'profile' | 'card'; fileName: string; profile: Partial<Persona> };

const personalityTabs = [
  { id: 'daily', label: '基础人格' },
  { id: 'card', label: '人物卡' },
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

export function PersonalitySettings({ renderFrame, onNavigateMemory }: {
  onNavigateMemory?: () => void;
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
  const traits: TraitConfig = {
    ...defaultTraits,
    ...profile.traits,
    // Preserve the legacy language-style setting as a fallback for profiles
    // created before fine-grained traits were introduced.
    formality: profile.traits?.formality
      ?? (profile.languageStyle === 'formal' ? 3 : profile.languageStyle === 'concise' ? 2 : 0),
  };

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
  const handleTraitChange = useCallback((trait: TraitName, value: number) => {
    updateProfile({ traits: { ...traits, [trait]: value } });
  }, [traits, updateProfile]);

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
        {onNavigateMemory && <button type="button" className="persona-learning-row" aria-labelledby={`${tabId}-learning-link`}
          aria-describedby={`${tabId}-learning-state`} onClick={onNavigateMemory}>
          <span id={`${tabId}-learning-link`}>记忆与学习</span>
          <span id={`${tabId}-learning-state`}>偏好学习{learningActive ? '已开启' : preferences.evolutionEnabled ? '已暂停' : '已关闭'}</span>
          <span aria-hidden="true">›</span>
        </button>}
      </PersonalityTabPanel>

      <PersonalityTabPanel id={tabId} tab="card" active={tab === 'card'}>
        {cardSettings}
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
