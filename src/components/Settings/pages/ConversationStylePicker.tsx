import { useId, useState } from 'react';
import { Button } from '../../../ui';
import { AssistantAvatar } from '../../AssistantAvatar';

const scenarios = [
  '我今天有点累。',
  '手头事情太多，我不知道先做哪件。',
];

const examples = [
  {
    label: '简洁协作',
    text: '先说结论和下一步，关键取舍再展开。遇到不确定的地方，直接告诉我。',
    replies: [
      ['先歇一会儿。', '今天只留一件必须做的事。', '把清单给我，我陪你挑。'],
      ['先看看今天有哪些事到期。', '挑出最急的一件先做。', '剩下的按截止时间排就好。'],
    ],
  },
  {
    label: '耐心陪伴',
    text: '聊天时自然、温和。我倾诉时先听我说，需要建议时再一起想办法。',
    replies: [
      ['辛苦了。', '想说的话，我听着。', '今天有没有哪一刻特别难熬？'],
      ['慢慢来。', '可以先说说哪件事最让你挂心。', '不必一次把所有事都理清楚。'],
    ],
  },
  {
    label: '一起推敲',
    text: '和我一起检查假设，给出具体例子。意见不同时直说原因，留出讨论的空间。',
    replies: [
      ['有什么事特别耗力吗？', '我们可以先看看它能不能往后放。', '如果是好几件事挤在一起，我们也可以一起拆开。'],
      ['哪件事一耽搁，其他事也得等？', '我们可以从那里开始排。', '再看截止时间，决定今天做到哪一步。'],
    ],
  },
];

export function ConversationStylePicker({ value, verbosity, onChange }: {
  value: string;
  verbosity: number;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const [scenario, setScenario] = useState(0);
  const lines = value.split('\n');
  const sentenceCount = verbosity <= -2 ? 1 : verbosity >= 2 ? 3 : 2;

  return <section className="personality-style-picker" aria-labelledby={`${id}-heading`}>
    <header className="personality-picker-heading">
      <AssistantAvatar />
      <div>
        <h3 id={`${id}-heading`}>同一句话，你喜欢怎样的回应？</h3>
        <p className="personality-note">本地示例，可多选。</p>
      </div>
    </header>
    <div className="personality-style-scenario">
      <div className="personality-scenario-line">
        <span>你说</span>
        <blockquote className="personality-style-prompt" id={`${id}-scenario`} aria-live="polite">{scenarios[scenario]}</blockquote>
      </div>
      <Button size="small" variant="ghost" aria-controls={`${id}-scenario`}
        onClick={() => setScenario((current) => (current + 1) % scenarios.length)}>换个场景</Button>
    </div>
    <div className="personality-style-options" role="group" aria-label="相处方式范例">
      {examples.map(({ label, text, replies }, index) => {
        const selected = lines.some((line) => line.trim() === text);
        const labelId = `${id}-label-${index}`;
        const replyId = `${id}-reply-${index}`;
        return <button type="button" className="personality-style-option" key={label}
          aria-labelledby={labelId} aria-describedby={replyId} aria-pressed={selected}
          onClick={() => onChange(selected
            ? lines.filter((line) => line.trim() !== text).join('\n')
            : [value, text].filter(Boolean).join('\n'))}>
          <span className="personality-style-option-label" id={labelId}>{label}</span>
          <span className="personality-style-option-reply" id={replyId}>{replies[scenario].slice(0, sentenceCount).join('')}</span>
        </button>;
      })}
    </div>
  </section>;
}
