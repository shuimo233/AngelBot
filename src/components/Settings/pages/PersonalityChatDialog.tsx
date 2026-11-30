import { useLayoutEffect, useRef, useState } from 'react';
import type { PersonalityCardModelDraft } from '$lib/commands/settings';
import { draftPersonalityCard, previewPersonalityCard } from '$lib/commands/settings';
import { Button, Dialog, TextField } from '../../../ui';
import { personalityCardFields, type PersonalityCardField, type PersonalityCardText } from './PersonalityCardFields';

type CardMessage = Parameters<typeof draftPersonalityCard>[0]['messages'][number];
const MESSAGE_LIMIT = 4096;
const DEFAULT_TRIAL = '今天有点累，想先歇一会儿。';

export function PersonalityChatDialog({ card, name, makeModelCard, onClose, onAdopt }: {
  card: PersonalityCardText;
  name: string;
  makeModelCard: (changes: PersonalityCardText) => PersonalityCardModelDraft;
  onClose: () => void;
  onAdopt: (changes: PersonalityCardText) => void;
}) {
  const [history, setHistory] = useState<CardMessage[]>([]);
  const [message, setMessage] = useState('');
  const [proposal, setProposal] = useState<PersonalityCardText>();
  const [checked, setChecked] = useState<ReadonlySet<PersonalityCardField>>(new Set());
  const [trialMessage, setTrialMessage] = useState(DEFAULT_TRIAL);
  const [trialReply, setTrialReply] = useState('');
  const [pending, setPending] = useState<'chat' | 'trial'>();
  const [error, setError] = useState('');
  const requestInFlight = useRef(false);
  const transcript = useRef<HTMLDivElement>(null);

  const proposedFields = personalityCardFields.filter(({ key }) =>
    proposal?.[key] !== undefined && proposal[key] !== (card[key] ?? ''));
  const selectedChanges: PersonalityCardText = {};
  for (const { key } of proposedFields) {
    if (checked.has(key)) selectedChanges[key] = proposal?.[key];
  }
  const hasChanges = Object.keys(selectedChanges).length > 0;

  useLayoutEffect(() => {
    const element = transcript.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [history]);

  const request = async (kind: 'chat' | 'trial') => {
    const content = (kind === 'chat' ? message : trialMessage).trim();
    if (!content || requestInFlight.current) return;
    requestInFlight.current = true;
    setPending(kind);
    setError('');
    if (kind === 'trial') setTrialReply('');
    try {
      if (kind === 'trial') {
        const { reply } = await previewPersonalityCard({ currentCard: makeModelCard(selectedChanges), message: content });
        setTrialReply(reply);
      } else {
        const user: CardMessage = { role: 'user', content };
        const result = await draftPersonalityCard({
          currentCard: makeModelCard({}),
          ...(proposal && { pendingProposal: proposal }),
          messages: [...history, user],
        });
        setHistory(previous => [...previous, user, { role: 'assistant', content: result.reply }]);
        setMessage('');
        const nextProposal = personalityCardFields.some(({ key }) => result.proposal?.[key] !== undefined)
          ? result.proposal
          : undefined;
        setProposal(nextProposal);
        setChecked(previous => new Set([...previous].filter(key =>
          nextProposal?.[key] !== undefined && proposal?.[key] === nextProposal[key])));
        if (personalityCardFields.some(({ key }) => proposal?.[key] !== nextProposal?.[key])) {
          setTrialReply('');
        }
      }
    } catch (cause) {
      setError(typeof cause === 'string' ? cause : cause instanceof Error ? cause.message : '模型暂时无法回复，请重试。');
    } finally {
      requestInFlight.current = false;
      setPending(undefined);
    }
  };

  return <Dialog open title="试写人物卡" className="personality-dialog personality-review-dialog"
    initialFocusSelector="textarea" onClose={onClose}>
    <div className="personality-review-body">
    {history.length > 0 && <div ref={transcript} className="personality-chat-log" role="log" aria-label="相处对话" tabIndex={0}>
      {history.map(({ role, content }, index) => (
        <p key={index}><strong>{role === 'user' ? '你' : name || 'AngelBot'}</strong><span>{content}</span></p>
      ))}
    </div>}
    <form className="personality-dialog-form" onSubmit={event => { event.preventDefault(); void request('chat'); }}>
      <TextField label="想怎样调整这张卡？" placeholder="比如：我抱怨几句的时候，先陪我吐槽一下。"
        value={message} onChange={event => setMessage(event.target.value)} disabled={!!pending} maxLength={MESSAGE_LIMIT} multiline rows={2} />
      <Button type="submit" disabled={!!pending || !message.trim()}>{pending === 'chat' ? '正在回复…' : '发送'}</Button>
    </form>

    {proposedFields.length > 0 && <fieldset className="personality-proposal" disabled={!!pending}>
      <legend>拟写条目</legend>
      {proposedFields.map(({ key, label }) => (
        <label key={key} className="personality-proposal-row">
          <input type="checkbox" checked={checked.has(key)} onChange={event => {
            const select = event.target.checked;
            setChecked(previous => {
              const next = new Set(previous);
              if (select) next.add(key);
              else next.delete(key);
              return next;
            });
            setTrialReply('');
          }} />
          <span><strong>{label}</strong><span>{proposal?.[key] || '清空这一项'}</span></span>
        </label>
      ))}
      <p className="personality-note">试聊和采纳会用勾选的文字替换卡片里的对应内容。</p>
    </fieldset>}

    <form className="personality-dialog-form personality-trial-form" onSubmit={event => { event.preventDefault(); void request('trial'); }}>
      <TextField label="用一句话试聊" value={trialMessage}
        onChange={event => { setTrialMessage(event.target.value); setTrialReply(''); }} disabled={!!pending} maxLength={MESSAGE_LIMIT} />
      <Button type="submit" disabled={!!pending || !trialMessage.trim()}>{pending === 'trial' ? '正在试聊…' : '试聊'}</Button>
    </form>
    {trialReply && <div className="personality-trial-result" role="status"><strong>试聊回复</strong><p>{trialReply}</p></div>}
    {error && <p className="personality-dialog-error" role="alert">{error}</p>}
    </div>
    <div className="personality-review-footer">
      <Button variant="ghost" onClick={onClose}>关闭</Button>
      <Button variant="primary" disabled={!hasChanges || !!pending} onClick={() => onAdopt(selectedChanges)}>采纳所选</Button>
    </div>
  </Dialog>;
}
