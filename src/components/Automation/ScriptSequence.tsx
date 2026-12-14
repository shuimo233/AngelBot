import { useRef } from 'react';
import { Button, IconButton } from '../../ui';
import './ScriptSequence.css';

export type ScriptDraft = { key: string; path: string; directory: string; args: string };
export const newScript = (): ScriptDraft => ({ key: crypto.randomUUID(), path: '', directory: '', args: '' });
export const toScriptStep = (step: ScriptDraft) => ({
  scriptPath: step.path.trim(),
  scriptArgs: step.args.split(/\r\n|\r|\n/).filter(arg => arg.length > 0),
  workingDir: step.directory.trim() || undefined,
});

type Props = {
  steps: ScriptDraft[];
  onChange: (steps: ScriptDraft[]) => void;
  onChoose: (index: number) => void;
  onOptions: (index: number) => void;
  onHelp: () => void;
  timeout: string;
  instruction?: string;
  onInstruction: (value: string) => void;
};

export function ScriptSequence({ steps, onChange, onChoose, onOptions, onHelp, timeout, instruction, onInstruction }: Props) {
  const list = useRef<HTMLOListElement>(null);
  const multiple = steps.length > 1;
  const relay = instruction !== undefined;
  const flags = (step: ScriptDraft) => [step.args.trim() && '已填参数', step.directory.trim() && '自定义目录'].filter(Boolean).join(' · ');
  const updateOrder = (next: ScriptDraft[], index: number) => {
    onChange(next);
    requestAnimationFrame(() => list.current?.querySelectorAll('input')[index]?.focus());
  };
  const move = (index: number, delta: number) => {
    const next = [...steps];
    const target = index + delta;
    [next[index], next[target]] = [next[target], next[index]];
    updateOrder(next, target);
  };
  return <section className="automation-config-section script-sequence" aria-labelledby="automation-script-title">
    <h2 id="automation-script-title">脚本</h2>
    <div className="script-sequence-body">
      <ol className="script-sequence-list" ref={list} aria-label="执行顺序">
        {steps.map((step, index) => {
          const label = multiple ? '第 ' + (index + 1) + ' 步' : '';
          return <li key={step.key}>
            <div className="script-step">
              <div className="script-step-head">
                <label htmlFor={'script-' + step.key}>{multiple && step.path.trim() ? step.path.trim().split(/[\\/]/).pop() : '脚本路径'}</label>
                {multiple && <div className="script-order">
                  <IconButton size="small" label={'上移' + label} disabled={!index} onClick={() => move(index, -1)}>↑</IconButton>
                  <IconButton size="small" label={'下移' + label} disabled={index === steps.length - 1} onClick={() => move(index, 1)}>↓</IconButton>
                  <IconButton size="small" label={'移除' + label} onClick={() =>
                    updateOrder(steps.filter(s => s.key !== step.key), Math.min(index, steps.length - 2))}>×</IconButton>
                </div>}
              </div>
              <div className="automation-path-input">
                <input id={'script-' + step.key} aria-label={label + '脚本路径'} value={step.path} placeholder="输入完整路径" spellCheck={false}
                  onChange={event => onChange(steps.map(s => s.key === step.key ? { ...s, path: event.target.value } : s))} />
                <Button size="small" aria-label={label + '选择脚本'} onClick={() => onChoose(index)}>选择脚本</Button>
                <Button variant="ghost" size="small" aria-label={label + '运行选项'} aria-haspopup="dialog"
                  onClick={() => onOptions(index)}>运行选项</Button>
              </div>
              {multiple && flags(step) && <small>{flags(step)}</small>}
            </div>
          </li>;
        })}
        {relay && <li>
          <div className="script-step script-model">
            <label htmlFor="automation-script-instruction">AngelBot 整理输出</label>
            <small id="automation-script-route">{multiple ? '按顺序执行，全部成功后传入各步标准输出。' : '成功后传入脚本的标准输出。'}只生成文字，结果保存在运行记录。</small>
            <textarea id="automation-script-instruction" rows={3} maxLength={4096} aria-describedby="automation-script-route"
              placeholder="按项目整理今天的进展，列出未解决的问题。" value={instruction} onChange={e => onInstruction(e.target.value)} />
          </div>
        </li>}
      </ol>
      <div className="script-sequence-toolbar">
        <Button size="small" disabled={steps.length >= 8} onClick={() => updateOrder([...steps, newScript()], steps.length)}>＋ 添加脚本</Button>
        <small>{steps.length >= 8 && '最多 8 个脚本 · '}{multiple ? '失败即停 · ' : flags(steps[0]) && flags(steps[0]) + ' · '}超时 {timeout || '—'} 秒</small>
        <Button size="small" variant="ghost" aria-haspopup="dialog" onClick={onHelp}>脚本说明</Button>
      </div>
    </div>
  </section>;
}
