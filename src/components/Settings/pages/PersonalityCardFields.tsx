import type { PersonalityCardModelDraft } from '$lib/commands/settings';
import { useId } from 'react';
import './PersonaWriting.css';

export const personalityCardFields = [
  { key: 'roleBackground', label: '角色底色', placeholder: '像一个说话从容、爱听故事的朋友。' },
  { key: 'interactionHabits', label: '相处习惯', placeholder: '我说累了的时候，先听我说一会儿。' },
  { key: 'dialogueExamples', label: '对话示例', placeholder: '我：今天有点累。\n你：那就先歇一会儿，我在呢。' },
] as const;

export type PersonalityCardField = typeof personalityCardFields[number]['key'];
export type PersonalityCardText = Pick<PersonalityCardModelDraft, PersonalityCardField>;

export function PersonaWritingField({ label, value, placeholder, variant = 'source', maxLength, onChange }: {
  label: string;
  value: string;
  placeholder?: string;
  variant?: PersonalityCardField | 'notes' | 'source' | 'greeting';
  maxLength?: number;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return <div className={`persona-writing persona-writing--${variant}`}>
    <label htmlFor={id}>{label}</label>
    <textarea id={id} rows={variant === 'dialogueExamples' ? 2 : 1} value={value}
      placeholder={placeholder} maxLength={maxLength} onChange={event => onChange(event.target.value)} />
  </div>;
}

export function PersonalityCardFields({ fields, card, onChange }: {
  fields: ReadonlyArray<typeof personalityCardFields[number]>;
  card: PersonalityCardText;
  onChange: (key: PersonalityCardField, text: string) => void;
}) {
  return <div className="persona-writing-group">
    {fields.map(({ key, label, placeholder }) => (
      <PersonaWritingField key={key} variant={key} label={label} value={card[key] ?? ''} placeholder={placeholder}
        onChange={value => onChange(key, value)} />
    ))}
  </div>;
}
