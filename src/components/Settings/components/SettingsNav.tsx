import { useEffect, useRef, useState } from 'react';
import { SettingsIcons, settingsNavItems } from './SettingsIcons';
import type { SettingsNavItem, SettingsPage } from '../types';
import { Select } from '../../../ui';

interface SettingsNavProps {
  activePage: SettingsPage;
  onNavigate: (page: SettingsPage) => void;
}

// All destinations stay addressable, including the character editor reached from the library.
const collections = [
  { title: '工具与连接', icon: SettingsIcons.mcp, pages: ['webSearch', 'mcp', 'channels'] },
  { title: '权限与安全', icon: SettingsIcons.executionPermission, pages: ['executionPermission', 'desktopControl', 'fileAccess', 'projectNetwork'] },
];

export function parentOf(id: SettingsPage) {
  return collections.find(group => group.pages.includes(id));
}

export function SettingsSectionNav({ activePage, onNavigate }: SettingsNavProps) {
  const group = parentOf(activePage);
  if (!group) return null;
  return <nav className="settings-section-nav" aria-label={group.title}>
    {settingsNavItems.filter(item => group.pages.includes(item.id)).map(({ id, label }) => (
      <button type="button" key={id} aria-current={id === activePage ? 'page' : undefined}
        onClick={() => onNavigate(id)}>{label}</button>
    ))}
  </nav>;
}

function mainEntries(): SettingsNavItem[] {
  return settingsNavItems.flatMap(item => {
    if (item.id === 'personality') return [];
    const group = parentOf(item.id);
    if (!group) return [item];
    return item.id === group.pages[0] ? [{ ...item, label: group.title, icon: group.icon }] : [];
  });
}

export function SettingsNav({ activePage, onNavigate }: SettingsNavProps) {
  const activeItem = useRef<HTMLButtonElement>(null);
  const nav = useRef<HTMLElement>(null);
  const focusResult = useRef(false);
  const [query, setQuery] = useState('');
  const search = query.trim().toLowerCase();
  const entries = search ? settingsNavItems.filter(item =>
    (item.label + ' ' + (item.keywords ?? '')).toLowerCase().includes(search)) : mainEntries();
  const parent = parentOf(activePage);
  const current = search ? activePage : activePage === 'personality' ? 'workMode' : parent?.pages[0] ?? activePage;
  const select = (id: string) => {
    focusResult.current = !!search;
    setQuery('');
    onNavigate(id);
  };

  useEffect(() => {
    if (focusResult.current) {
      focusResult.current = false;
      nav.current?.parentElement?.querySelector<HTMLElement>('.settings-page-title')?.focus();
    }
    if (activeItem.current?.getClientRects().length) {
      activeItem.current.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [activePage, search]);

  return (
    <nav ref={nav} className="settings-nav" aria-label="设置分类">
      <label className="settings-nav-compact">
        <span>设置页面</span>
        <Select value={activePage} onChange={event => select(event.target.value)}>
          {settingsNavItems.map(item => {
            const group = parentOf(item.id);
            if (!group) return <option key={item.id} value={item.id}>{item.label}</option>;
            if (group.pages[0] !== item.id) return null;
            return <optgroup key={group.title} label={group.title}>
              {settingsNavItems.filter(sub => group.pages.includes(sub.id)).map(sub =>
                <option key={sub.id} value={sub.id}>{sub.label}</option>)}
            </optgroup>;
          })}
        </Select>
      </label>
      <div className="settings-nav-list">
        <label className="settings-find">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
            <circle cx="10" cy="10" r="6.5" /><path d="m15 15 6 6" />
          </svg>
          <input type="search" aria-label="搜索设置" placeholder="搜索设置" value={query}
            onChange={e => setQuery(e.target.value)} onKeyDown={e => {
              if (e.nativeEvent.isComposing || !query) return;
              if (e.key === 'Escape') { e.preventDefault(); setQuery(''); }
              if (e.key === 'Enter' && entries.length) { e.preventDefault(); select(entries[0].id); }
            }} />
        </label>
        {!entries.length && <span role="status" className="settings-search-empty">没有匹配的设置</span>}
        {entries.map(item => {
          const active = current === item.id;
          return <button
            key={item.id} ref={active ? activeItem : undefined} type="button"
            className={`settings-nav-item${active ? ' active' : ''}`}
            onClick={() => select(item.id)}
            aria-current={active ? 'page' : undefined}
          >
            <span className="settings-nav-icon" aria-hidden="true">{item.icon}</span>
            <span className="settings-nav-label">{item.label}</span>
          </button>;
        })}
      </div>
    </nav>
  );
}
