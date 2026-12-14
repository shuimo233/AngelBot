import { useRef, useState } from 'react';
import type { Persona } from '$types';
import { useSettingsStore, type LibraryPersonaEdits } from '$stores/settings';
import { previewPersonalityCard } from '$lib/commands/settings';
import { applyTavernCard, getPersonalityCardFields, parseTavernCardFile, personalityCardForModel } from '$lib/tavern-card';
import { Button, Dialog, TextField } from '../../ui';
import { PersonaLibraryBook } from './PersonaLibraryBook';
import './PersonaLibraryPanel.css';

const trialScenarios = [
  { label: '日常', question: '今天有点累。还有三件事没做，能帮我理一理吗？' },
  { label: '讨论', question: '我有两个想法，还没决定往哪个方向走。你会怎么和我讨论？' },
  { label: '任务', question: '首页原型做完了，搜索还在等接口。周报怎么开头？' },
] as const;
const maxTrialLength = 4096;
const nameOf = (persona: Persona) => persona.name.trim() || 'AngelBot';
const errorText = (error: unknown) => String(error instanceof Error ? error.message : error);

type Trial = { question: string; pending?: boolean; reply?: string; error?: string };

function PersonaChoice({ profile, equipped, onPreview, onEquip, trial, question, onTry }: {
  profile: Persona; equipped: boolean; onPreview: () => void; onEquip: () => void;
  trial?: Trial; question: string; onTry: () => void;
}) {
  const response = trial?.question === question ? trial : undefined;
  return <article className="loadout-persona-card" data-equipped={equipped} aria-label={nameOf(profile)}>
    <header><h3>{nameOf(profile)}</h3>{equipped && <span className="loadout-persona-state">使用中</span>}</header>
    {response?.reply && <blockquote>{response.reply}</blockquote>}
    {response?.error && <p role="alert">{response.error}</p>}
    <footer>
      <Button size="small" variant="ghost" onClick={onPreview}>预览</Button>
      <Button size="small" variant="ghost" busy={trial?.pending} disabled={!question} onClick={onTry}
        title="使用当前模型回答上方的问题">{trial?.pending ? '试答中' : response?.reply ? '重新试答' : '试答'}</Button>
      {!equipped && <Button size="small" onClick={onEquip}>换用</Button>}
    </footer>
  </article>;
}

function PersonaForm({ profile, onSave, onCancel }: {
  profile?: Persona; onSave: (edits: LibraryPersonaEdits) => void; onCancel: () => void;
}) {
  const [name, setName] = useState(profile ? nameOf(profile) : '');
  const [role, setRole] = useState(profile ? getPersonalityCardFields(profile).roleBackground : '');
  const [habits, setHabits] = useState(profile ? getPersonalityCardFields(profile).interactionHabits : '');
  return <form className="loadout-persona-form" onSubmit={event => {
    event.preventDefault();
    if (name.trim()) onSave({ name: name.trim(), roleBackground: role.trim(), interactionHabits: habits.trim() });
  }}>
    <label>名字<input required value={name} onChange={event => setName(event.target.value)} /></label>
    <label>角色底色<textarea rows={2} value={role} onChange={event => setRole(event.target.value)} /></label>
    <label>相处方式<textarea rows={4} value={habits} onChange={event => setHabits(event.target.value)} /></label>
    <footer><Button variant="ghost" onClick={onCancel}>取消</Button><Button type="submit" disabled={!name.trim()}>保存</Button></footer>
  </form>;
}

type Detail = { id: string; view: 'preview' | 'edit' | 'book' };

export function PersonaLibraryPanel() {
  const active = useSettingsStore(s => s.activeProfile);
  const alternatives = useSettingsStore(s => s.personaAlternatives);
  const [detail, setDetail] = useState<Detail>();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const [importing, setImporting] = useState(false);
  const [question, setQuestion] = useState<string>(trialScenarios[2].question);
  const [trials, setTrials] = useState(() => new Map<Persona, Trial>());
  const fileInput = useRef<HTMLInputElement>(null);
  const cards = [{ id: 'active', profile: active }, ...alternatives];
  const card = cards.find(entry => entry.id === detail?.id)?.profile;
  const fields = card && getPersonalityCardFields(card);
  const close = () => { setDetail(undefined); setAdding(false); setError(''); };
  const manage = () => { close(); window.dispatchEvent(new CustomEvent('open-settings', { detail: 'personality' })); };
  const save = (operation: () => void, after: () => void) => {
    try { operation(); setError(''); after(); } catch (cause) { setError(errorText(cause)); }
  };
  const equip = (id: string) => save(() => useSettingsStore.getState().equipLibraryPersona(id), close);
  const tryReply = async (profile: Persona) => {
    const asked = question.trim();
    if (!asked || trials.get(profile)?.pending) return;
    const update = (trial: Omit<Trial, 'question'>) => setTrials(previous => new Map(previous).set(profile, { question: asked, ...trial }));
    update({ pending: true });
    try {
      const { reply } = await previewPersonalityCard({ currentCard: personalityCardForModel(profile), message: asked });
      update({ reply });
    } catch (cause) { update({ error: errorText(cause) }); }
  };
  const importFile = async (file: File) => {
    setImporting(true); setError('');
    try {
      const imported = applyTavernCard(await parseTavernCardFile(file));
      useSettingsStore.getState().addLibraryPersona(imported);
    } catch (cause) { setError(errorText(cause)); }
    finally { setImporting(false); }
  };
  return <section className="loadout-personas" aria-label="性格设置">
    <header className="library-section-heading">
      <h2>回应方式</h2><div className="loadout-persona-tools">
        <Button size="small" variant="ghost" busy={importing} onClick={() => fileInput.current?.click()}>导入人物卡</Button>
        <input ref={fileInput} type="file" hidden accept=".json,.png" aria-label="导入人物卡文件" onChange={event => {
          const file = event.target.files?.[0]; event.target.value = ''; if (file) void importFile(file);
        }} />
        <Button size="small" onClick={() => { setError(''); setAdding(true); }}>添加性格</Button>
      </div>
    </header>
    <div className="loadout-persona-trial">
      <TextField multiline label="同题试答" wrapperClassName="loadout-persona-question" rows={2}
        value={question} maxLength={maxTrialLength} onChange={event => setQuestion(event.target.value)} />
      <div className="loadout-persona-scenarios" role="group" aria-label="示例问题">
        {trialScenarios.map(({ label, question: example }) => <Button key={label} size="small" variant="ghost"
          aria-pressed={question === example} onClick={() => setQuestion(example)}>{label}</Button>)}
      </div>
    </div>
    {error && !adding && !detail && <p role="alert">{error}</p>}
    <div className="loadout-persona-grid">{cards.map(({ id, profile }) => <PersonaChoice key={id} profile={profile}
      equipped={id === 'active'} trial={trials.get(profile)} question={question.trim()} onTry={() => void tryReply(profile)}
      onPreview={() => { setError(''); setDetail({ id, view: 'preview' }); }} onEquip={() => equip(id)} />)}</div>
    {(adding || (detail && card)) && <Dialog open title={adding ? '添加性格' : (detail?.view === 'edit' ? '编辑 · ' : detail?.view === 'book' ? '人设补充 · ' : '预览 · ') + nameOf(card!)}
      onClose={close} initialFocusSelector={adding || detail?.view === 'edit' ? 'input' : undefined} className="loadout-persona-dialog">
      {adding || detail?.view === 'edit'
        ? <PersonaForm profile={adding ? undefined : card} onCancel={close} onSave={edits => save(() => {
          const store = useSettingsStore.getState();
          if (adding) store.addLibraryPersona({ name: edits.name, bio: edits.roleBackground, interactionHabits: edits.interactionHabits });
          else store.saveLibraryPersona(detail!.id, edits);
        }, close)} />
        : detail?.view === 'book' ? <PersonaLibraryBook onManage={manage} /> : <>
          <p className="loadout-persona-origin">{card?.characterCard ? '导入人物卡' : '本机人设'}{detail?.id === 'active' ? ' · 使用中' : ' · 备选'}</p>
          <dl className="library-persona-facts">{[
            ['角色底色', fields?.roleBackground], ['相处习惯', fields?.interactionHabits],
            ['角色性格', card?.characterCard?.personality], ['开场风格', card?.greeting],
            ['对话示例', fields?.dialogueExamples], ['人设补充', card?.personaNotes],
          ].filter(([, value]) => value?.trim()).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
          <div className="loadout-persona-tools">
            <Button size="small" onClick={() => setDetail({ ...detail!, view: 'edit' })}>编辑设定</Button>
            {detail?.id === 'active'
              ? <><Button size="small" variant="ghost" onClick={() => setDetail({ ...detail, view: 'book' })}>人设补充与世界书</Button>
                <Button size="small" variant="ghost" onClick={manage}>性格设置</Button></>
              : <Button size="small" onClick={() => equip(detail!.id)}>换用</Button>}
          </div>
        </>}
      {error && <p role="alert">{error}</p>}
      {!adding && detail?.view !== 'edit' && <footer><Button variant="ghost" onClick={close}>关闭</Button></footer>}
    </Dialog>}
  </section>;
}
