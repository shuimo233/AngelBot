import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Button, IconButton } from '../../ui';
import { allScopes, useMemoryScopes, type MemoryScopes, type ScopeOption } from '../Memory/memoryScopes';
import './LibraryScope.css';

export function useLibraryScopeFilter() {
  const scopes = useMemoryScopes();
  const [value, setValue] = useState('all');
  const [includeGlobal, setIncludeGlobal] = useState(true);
  return {
    scopes, value, setValue, includeGlobal, setIncludeGlobal,
    reset() { setValue('all'); setIncludeGlobal(true); },
    matches: (scope: string) => value === 'all' || value === scope || (includeGlobal && scope === 'global'),
    forNew: scopes.has(value) ? value : scopes.current,
  };
}

type PickerProps = {
  scopes: MemoryScopes;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  filter?: '记忆' | '参考资料';
};

function ScopePicker({ scopes, value, onChange, disabled, filter }: PickerProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const needle = query.trim().toLocaleLowerCase();
  const fixed = filter ? [allScopes, ...scopes.common] : scopes.common;
  const matches = scopes.projects.filter(p => !needle || [p.name, p.detail, p.path]
    .some(text => text?.toLocaleLowerCase().includes(needle)));
  const label = filter && value === 'all' ? allScopes.name : scopes.label(value);

  useLayoutEffect(() => {
    const picker = panel.current;
    const anchor = trigger.current;
    if (!open || !picker || !anchor) return;
    function dismiss(event: Event) {
      if (event.target instanceof Node && !picker?.contains(event.target) && !anchor?.contains(event.target)) setOpen(false);
    }
    function position() {
      if (!anchor || !picker) return;
      const rect = anchor.getBoundingClientRect();
      const roomBelow = window.innerHeight - rect.bottom - 14;
      const roomAbove = rect.top - 14;
      const above = roomBelow < 310 && roomAbove > roomBelow;
      picker.style.maxHeight = Math.min(390, above ? roomAbove : roomBelow) + 'px';
      picker.style.top = above ? 'auto' : rect.bottom + 6 + 'px';
      picker.style.bottom = above ? window.innerHeight - rect.top + 6 + 'px' : 'auto';
      picker.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - picker.offsetWidth - 8)) + 'px';
    }
    // The top layer keeps the menu inside the editor's focus trap without clipping it.
    picker.setAttribute('popover', 'manual');
    picker.showPopover?.();
    position();
    field.current?.focus({ preventScroll: true });
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss, true);
    window.addEventListener('resize', position);
    document.addEventListener('scroll', position, true);
    return () => {
      if (picker.isConnected) picker.hidePopover?.();
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss, true);
      window.removeEventListener('resize', position);
      document.removeEventListener('scroll', position, true);
    };
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-scope-option]'));
    const index = rows.findIndex(row => row === event.target);
    if (index < 0 && event.target !== field.current) return;
    if (index < 0 && event.key === 'Enter') {
      event.preventDefault();
      (needle ? rows[fixed.length] : rows.find(row => row.dataset.scopeOption === value))?.click();
      return;
    }
    let next;
    if (event.key === 'ArrowDown') next = index < 0 && needle ? fixed.length : (index + 1) % rows.length;
    else if (event.key === 'ArrowUp') next = index <= 0 ? rows.length - 1 : index - 1;
    else if (index >= 0 && event.key === 'Home') next = 0;
    else if (index >= 0 && event.key === 'End') next = rows.length - 1;
    else return;
    event.preventDefault();
    rows[next]?.focus();
  }

  function option(item: ScopeOption) {
    return <Button key={item.id} size="small" variant="ghost" data-scope-option={item.id}
      aria-pressed={value === item.id} title={item.path} onClick={() => { onChange(item.id); close(); }}>
      <span>{item.name}</span>
      {item.detail && <small>{item.detail}</small>}
      {value === item.id && <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m5 12 4 4L19 6" /></svg>}
    </Button>;
  }

  return <>
    <Button ref={trigger} size="small" variant="ghost" disabled={disabled} className="library-scope-trigger"
      aria-label={(filter ? '筛选' + filter + '范围' : '更改适用范围') + '，当前为' + label}
      aria-haspopup="dialog" aria-controls={open ? id : undefined} aria-expanded={open} title={label}
      onClick={() => { setQuery(''); setOpen(!open); }}>
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 6h18M6 12h12m-9 6h6" /></svg>
      <span>{label}</span>
    </Button>
    {open && <div ref={panel} id={id} role="dialog" aria-label="选择范围"
      className="library-scope-picker ui-morning" onKeyDown={navigate}>
      <input className="ui-input" ref={field} aria-label="搜索项目" placeholder="搜索项目" type="search"
        value={query} onChange={event => setQuery(event.target.value)} autoComplete="off" spellCheck={false} />
      <div role="group" aria-label="常用范围">{fixed.map(option)}</div>
      <div role="group" aria-label="项目">{matches.map(option)}
        {!matches.length && <p role="status">{needle ? '没有匹配的项目' : '暂无项目'}</p>}
      </div>
    </div>}
  </>;
}

export function LibraryScopeFilter({ filter, name, disabled }: {
  filter: ReturnType<typeof useLibraryScopeFilter>;
  name: PickerProps['filter'];
  disabled?: boolean;
}) {
  return <div className="library-scope-control">
    <ScopePicker scopes={filter.scopes} value={filter.value} filter={name} disabled={disabled} onChange={filter.setValue} />
    {filter.value !== 'all' && <IconButton label="清除范围筛选" size="small" disabled={disabled} onClick={filter.reset}>
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 6 12 12M6 18 18 6" /></svg>
    </IconButton>}
    {!['all', 'global'].includes(filter.value) && <label>
      <input type="checkbox" checked={filter.includeGlobal} disabled={disabled}
        onChange={event => filter.setIncludeGlobal(event.target.checked)} />包含通用
    </label>}
  </div>;
}

export function LibraryScopeEditor({ scopes, value, onChange, disabled, original }: PickerProps & { original?: string }) {
  const known = original === undefined || scopes.has(original);
  return <div className="library-scope-control library-scope-editor">
    <span>适用范围</span>
    {known ? <ScopePicker scopes={scopes} value={value} onChange={onChange} disabled={disabled} />
      : <strong>{scopes.label(value)}</strong>}
    <small>{value === 'global' ? '日常与项目均可检索' : '仅手动查看，不会自动用于对话'}</small>
    {original !== undefined && value !== original && <small>原范围为{scopes.label(original)}</small>}
  </div>;
}
