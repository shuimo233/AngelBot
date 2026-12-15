import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ProjectNetworkApprovalsSettings } from './pages/ProjectNetworkApprovalsSettings';
import { ExecutionPermissionSettings } from './pages/ExecutionPermissionSettings';
import { SettingsNav, SettingsSectionNav } from './components/SettingsNav';
import { getSettingsNavItems, registerSettingsPage, SettingsRouter, settingsRegistry } from './SettingsRouter';

describe('SettingsRouter project network permissions integration', () => {
  it('places personality navigation in the fixed page header and resets the body on keyboard navigation', () => {
    const { container } = render(<SettingsRouter activePage="personality" onNavigate={vi.fn()} />);
    const heading = screen.getByRole('heading', { name: '性格' });
    const header = heading.closest('.settings-page-header')!;
    const tabs = within(header as HTMLElement).getByRole('tablist', { name: '性格设置分类' });
    expect(heading.parentElement).toBe(tabs.parentElement);

    const body = container.querySelector<HTMLElement>('.settings-page-body')!;
    expect(body).toContainElement(screen.getByRole('tabpanel', { name: '基础人格' }));
    expect(body).not.toContainElement(tabs);
    body.scrollTop = 240;
    const daily = within(tabs).getByRole('tab', { name: '基础人格' });
    daily.focus();
    fireEvent.keyDown(daily, { key: 'ArrowRight' });
    expect(within(tabs).getByRole('tab', { name: '人物卡' })).toHaveFocus();
    expect(body).toContainElement(screen.getByRole('tabpanel', { name: '人物卡' }));
    expect(body.scrollTop).toBe(0);
  });

  it('uses the standard title and body if the personality route is registered with a replacement', () => {
    const originalPage = settingsRegistry.pages.personality;
    const originalNavItem = getSettingsNavItems().find((entry) => entry.id === 'personality')!;
    try {
      registerSettingsPage('personality', { label: '替换入口', icon: null }, {
        title: '替换页面',
        component: () => <p>替换内容</p>,
      });
      render(<SettingsRouter activePage="personality" onNavigate={vi.fn()} />);
      const heading = screen.getByRole('heading', { name: '替换页面' });
      expect(heading).toHaveClass('settings-page-layout');
      expect(screen.getByText('替换内容').closest('.settings-page-body')).not.toBeNull();
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: '替换' } });
      expect(screen.getByRole('button', { name: '替换入口' })).toHaveAttribute('aria-current', 'page');
      expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
      expect(getSettingsNavItems().filter((entry) => entry.id === 'personality')).toHaveLength(1);
    } finally {
      registerSettingsPage('personality', originalNavItem, originalPage);
    }
  });

  it('exposes channel settings in both navigation layouts', () => {
    expect(settingsRegistry.pages.channels.title).toBe('渠道与远程访问');
    render(<><SettingsNav activePage="channels" onNavigate={vi.fn()} />
      <SettingsSectionNav activePage="channels" onNavigate={vi.fn()} /></>);
    expect(screen.getByRole('button', { name: '工具与连接' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: '渠道与远程访问' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('combobox', { name: '设置页面' })).toHaveValue('channels');
  });

  it('registers project network permissions as a distinct settings page', () => {
    expect(settingsRegistry.pages.projectNetwork).toMatchObject({
      title: '项目联网权限',
      component: ProjectNetworkApprovalsSettings,
    });
    expect(getSettingsNavItems()).toContainEqual(expect.objectContaining({
      id: 'projectNetwork',
      label: '项目联网权限',
    }));
  });

  it('registers global execution permission as its own settings page', () => {
    expect(settingsRegistry.pages.executionPermission).toMatchObject({
      title: '执行权限',
      component: ExecutionPermissionSettings,
    });
    expect(getSettingsNavItems()).toContainEqual(expect.objectContaining({
      id: 'executionPermission',
      label: '执行权限',
    }));
    render(<SettingsNav activePage="executionPermission" onNavigate={() => undefined} />);
    expect(screen.getByRole('button', { name: '权限与安全' })).toHaveAttribute('aria-current', 'page');
    render(<SettingsSectionNav activePage="executionPermission" onNavigate={vi.fn()} />);
    expect(within(screen.getByRole('navigation', { name: '权限与安全' })).getByRole('button', { name: '执行权限' })).toHaveAttribute('aria-current', 'page');
  });

  it('keeps the same destinations available and switches directly to the requested page', () => {
    const navigate = vi.fn();
    const { rerender } = render(<SettingsNav activePage="appearance" onNavigate={navigate} />);
    expect(screen.getByRole('button', { name: '外观' })).toHaveAttribute('aria-current', 'page');
    const search = screen.getByRole('searchbox', { name: '搜索设置' });
    fireEvent.change(search, { target: { value: '文件夹' } });
    fireEvent.click(screen.getByRole('button', { name: '文件访问' }));
    expect(search).toHaveValue('');
    expect(navigate).toHaveBeenLastCalledWith('fileAccess');
    rerender(<SettingsNav activePage="projectNetwork" onNavigate={navigate} />);
    expect(screen.getByRole('button', { name: '权限与安全' })).toHaveAttribute('aria-current', 'page');
    fireEvent.change(search, { target: { value: '域名' } });
    expect(screen.getByRole('button', { name: '项目联网权限' })).toHaveAttribute('aria-current', 'page');
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(search).toHaveValue('');
    expect(screen.getByRole('button', { name: '外观' })).not.toHaveAttribute('aria-current');
    fireEvent.click(screen.getByRole('button', { name: '模型与 API' }));
    expect(navigate).toHaveBeenLastCalledWith('api');
  });
});
