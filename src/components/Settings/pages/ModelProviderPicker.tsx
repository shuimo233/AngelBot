import { useState } from 'react';
import { ALL_PROVIDERS, type ProviderMeta } from '$lib/providers';
import type { ApiProvider } from '$types';
import { Button, Input } from '../../../ui';
import { SettingsSection } from '../components/SettingsSection';
import { ProviderMark } from './ProviderMark';

const aliases: Partial<Record<ApiProvider, string>> = {
  openai: 'ChatGPT 套餐', anthropic: '克劳德', google: '谷歌',
  qwen: '通义 千问 百炼 DashScope', zhipu: '智谱清言 BigModel',
  deepseek: '深度求索', doubao: '火山引擎 Volcengine Ark',
  minimax: '海螺', custom: '兼容 自建 中转 代理 OpenAI Claude',
};

const groups = {
  direct: { title: '模型厂商', icon: 'M10 2 2 6l8 4 8-4-8-4Zm-8 8 8 4 8-4M2 14l8 4 8-4' },
  hosted: { title: '托管与聚合', icon: 'M5 14a4 4 0 0 1-.8-7.9A6 6 0 0 1 15.8 7a3.5 3.5 0 1 1-.3 7H5Z' },
  local: { title: '本地与自定义', icon: 'M3 3h14q1 0 1 1v9q0 1-1 1H3q-1 0-1-1V4q0-1 1-1ZM7 17h6m-3-3v3' },
} as const;

function groupOf(id: ApiProvider) {
  if (id === 'ollama' || id === 'custom') return 'local';
  if (['groq', 'azure', 'openrouter', 'siliconflow', 'together'].includes(id)) return 'hosted';
  return 'direct';
}

function matches(provider: ProviderMeta, query: string) {
  const names = [provider.name, provider.id, aliases[provider.id],
    ...provider.models.flatMap(model => [model.value, model.label])].join(' ').toLowerCase();
  return query.split(/\s+/).every(term => names.includes(term));
}

export function ModelProviderPicker({ active, disabled, onSelect }: {
  active: ApiProvider;
  disabled: boolean;
  onSelect: (id: ApiProvider, trigger: HTMLButtonElement) => void;
}) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const visible = ALL_PROVIDERS.filter(item => query ? matches(item, query) : item.id !== active);

  return <SettingsSection title="服务商" className="model-provider-section" action={
    <label className="model-provider-search">
      <svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden="true"
        stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
        <circle cx="8" cy="8" r="6" /><path d="m12.5 12.5 5 5" />
      </svg>
      <Input type="search" placeholder="搜索厂商或模型" aria-label="搜索厂商或模型"
        value={search} onChange={event => setSearch(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Escape' && search) {
            event.stopPropagation();
            event.preventDefault();
            setSearch('');
          }
        }} />
    </label>
  }>
    {Object.entries(groups).map(([group, { title: heading, icon }]) => {
      const members = visible.filter(item => groupOf(item.id) === group);
      if (!members.length) return null;
      return <div key={group} className="model-provider-group" data-group={group} role="group" aria-label={heading}>
        <h4>
          <svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true"
            stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d={icon} />
          </svg>
          {heading}
        </h4>
        <div className="model-provider-choices">
          {members.map(item => {
            const [title, family] = item.name.split(/ \(([^)]+)\)$/);
            return <Button key={item.id} variant="ghost" aria-haspopup="dialog" disabled={disabled}
              aria-label={item.name} data-provider={item.id}
              onClick={event => onSelect(item.id, event.currentTarget)}>
              <ProviderMark provider={item.id} />
              <span className="model-provider-label">
                <span>{title}</span>{family && <small>{family}</small>}
              </span>
            </Button>;
          })}
        </div>
      </div>;
    })}
    {!visible.length && <div className="model-provider-empty" role="status">
      没有匹配的服务商。<Button size="small" variant="ghost" onClick={() => setSearch('')}>清除搜索</Button>
    </div>}
  </SettingsSection>;
}
