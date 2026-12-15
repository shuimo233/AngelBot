import { useEffect, useId, useRef, useState } from 'react';
import { Input } from '../../../ui';

interface ModelOption { value: string; label: string }

export function ApiSettingsModelInput({ value, options, onChange, label, hint, error }: {
  value: string;
  options: ModelOption[];
  onChange: (value: string) => void;
  label: string;
  hint?: string;
  error?: string;
}) {
  const id = useId();
  const [query, setQuery] = useState<string | null>(null);
  const [highlight, setHighlight] = useState(-1);
  const selectedOption = useRef<HTMLLIElement>(null);
  const search = query?.trim().toLowerCase() || '';
  const matches = options.filter(option => !search || (option.value + ' ' + option.label).toLowerCase().includes(search));
  const expanded = query !== null && matches.length > 0;
  const active = expanded ? matches[highlight] : undefined;

  useEffect(() => {
    if (active) selectedOption.current?.scrollIntoView?.({ block: 'nearest' });
  }, [active?.value]);

  function close() {
    setQuery(null);
    setHighlight(-1);
  }

  function choose(option: ModelOption) {
    onChange(option.value);
    close();
  }

  return <div className="model-field model-credential-row">
    <div className="model-field-copy"><label htmlFor={id}>{label}</label></div>
    <div className="model-picker">
      <Input id={id} role="combobox" aria-autocomplete="list"
        aria-expanded={expanded} aria-controls={expanded ? id + '-list' : undefined}
        aria-activedescendant={active ? id + '-option-' + highlight : undefined}
        aria-describedby={error || hint ? id + '-hint' : undefined} autoComplete="off" spellCheck={false}
        placeholder={label === '部署名称' ? '例如 production-gpt' : '输入模型 ID'} value={value}
        onFocus={() => setQuery('')} onClick={() => { if (!expanded) setQuery(''); }}
        onBlur={close}
        onChange={event => { const next = event.target.value; onChange(next); setQuery(next); setHighlight(-1); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape' && expanded) {
            event.preventDefault(); close();
          } else if (event.key === 'Enter' && active) {
            event.preventDefault(); choose(active);
          } else if (matches.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            if (query === null) setQuery('');
            setHighlight(event.key === 'ArrowDown' ? Math.min(highlight + 1, matches.length - 1)
              : highlight <= 0 ? matches.length - 1 : highlight - 1);
          }
        }}
      />
      {expanded && <ul className="model-picker-list" id={id + '-list'} role="listbox" aria-label="候选模型">
        {matches.map((option, i) => <li role="option" key={option.value} id={id + '-option-' + i}
          aria-selected={option.value === value} data-highlight={i === highlight}
          ref={i === highlight ? selectedOption : undefined}
          onMouseDown={event => event.preventDefault()} onClick={() => choose(option)}>
          <span>{option.label}</span>{option.label !== option.value && <small>{option.value}</small>}
        </li>)}
      </ul>}
      {(error || hint) && <small id={id + '-hint'} className={error ? 'model-inline-error' : undefined} role={error ? 'alert' : undefined}>{error || hint}</small>}
    </div>
  </div>;
}
