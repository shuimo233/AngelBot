import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { ExtensionsPanel, useLibraryConnections } from './ExtensionsPanel';
import { getSkills, getSkillSource, setSkillEnabled } from '$lib/commands/skill';
import { clearMcpEnv, deleteMcpServer, getMcpServers, getMcpServerStatus, refreshMcpTools, saveMcpServer, startMcpServer } from '$lib/commands/mcp';
import { invoke } from '$lib/invoke';
import { useWorkspacesStore } from '$stores/workspaces';

vi.mock('$lib/commands/skill', () => ({ getSkills: vi.fn(), getSkillSource: vi.fn(), setSkillEnabled: vi.fn() }));
vi.mock('$lib/invoke', () => ({ invoke: vi.fn() }));
vi.mock('$lib/commands/mcp', async (importOriginal) => ({
  ...await importOriginal<typeof import('$lib/commands/mcp')>(),
  getMcpServers: vi.fn(),
  startMcpServer: vi.fn(),
  refreshMcpTools: vi.fn(),
  getMcpServerStatus: vi.fn(),
}));
const browserConnection = { id: 'browser', name: '浏览器工具', enabled: true, enabledWorkspaceIds: ['daily'],
  catalogReady: true, envUnavailable: false, envKeys: ['SECRET'], command: 'npx.cmd', args: 'should-not-be-shown', env: '' };

function SharedConnections() {
  const connections = useLibraryConnections();
  return <>
    <div>当前设置 {connections.configuredCount} 项，启用 {connections.enabledCount} 项</div>
    <ExtensionsPanel kind="connections" connections={connections} />
  </>;
}

beforeEach(() => {
  vi.clearAllMocks();
  useWorkspacesStore.setState({ activeWorkspaceId: 'daily', workspaces: [{ id: 'daily', name: '日常', kind: 'personal', activeSessionId: 'main', createdAt: 1, updatedAt: 1 }] });
  vi.mocked(getSkills).mockResolvedValue([{ id: 'writer', name: '写作规范', description: '核对文档用语', version: '1.0', author: 'Example', enabled: true, source: '/local/writer/SKILL.md', dependencies: ['external-tool'], permissions: ['file-read'], actions: [], prompts: [{ name: '检查', content: '<script>不执行</script>' }] }]);
  vi.mocked(getMcpServers).mockResolvedValue([browserConnection]);
});

it('opens real skill text on demand; preserves switch state on a failed write', async () => {
  const user = userEvent.setup();
  vi.mocked(getSkillSource).mockResolvedValue({ text: '先看材料，然后确认改动。', truncated: false });
  const frame = render(<ExtensionsPanel kind="skills" />);
  await user.click(await screen.findByRole('button', { name: /写作规范/ }));
  const dialog = within(screen.getByRole('dialog'));
  expect(await dialog.findByText('先看材料，然后确认改动。')).toBeVisible();
  expect(dialog.getByText('external-tool')).toBeVisible();
  expect(dialog.getByText(/技能声明不授予权限/)).toBeVisible();
  expect(dialog.getByText('<script>不执行</script>')).toBeVisible();
  expect(frame.container.querySelector('script')).toBeNull();
  await user.keyboard('{Escape}');
  const toggle = screen.getByRole('switch', { name: '启用写作规范' });
  vi.mocked(setSkillEnabled).mockRejectedValueOnce(new Error('disk')).mockResolvedValueOnce();
  await user.click(toggle);
  expect(screen.getByRole('alert')).toHaveTextContent('未能保存技能开关');
  expect(toggle).toHaveAttribute('aria-checked', 'true');
  await user.click(toggle);
  expect(setSkillEnabled).toHaveBeenLastCalledWith('writer', false);
  expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(getMcpServers).not.toHaveBeenCalled();
});

it('keeps read failure distinct from an empty catalogue and retries', async () => {
  vi.mocked(getSkills).mockRejectedValueOnce(new Error('failed'));
  const user = userEvent.setup();
  render(<ExtensionsPanel kind="skills" />);
  expect(await screen.findByRole('alert')).toHaveTextContent('无法加载已添加的技能');
  expect(screen.queryByText('暂无技能')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '重新加载' }));
  expect(await screen.findByText('写作规范')).toBeVisible();
});

it('requires an explicit connection check, displays discovered tools, and reports a failed recheck', async () => {
  const settings = vi.fn();
  window.addEventListener('open-settings', settings);
  const user = userEvent.setup();
  try {
    const frame = render(<ExtensionsPanel kind="connections" />);
    const row = await screen.findByRole('button', { name: /浏览器工具/ });
    expect(row).toHaveTextContent('已设置 · 按需连接');
    expect(frame.container.textContent).not.toContain('should-not-be-shown');
    expect(frame.container.textContent).not.toContain('SECRET');
    expect(getSkills).not.toHaveBeenCalled();
    expect(startMcpServer).not.toHaveBeenCalled();
    expect(refreshMcpTools).not.toHaveBeenCalled();
    vi.mocked(getMcpServerStatus).mockResolvedValue({ server_id: 'browser', status: 'stopped', error: null, tools_count: null });
    vi.mocked(startMcpServer).mockResolvedValue({ server_id: 'browser', status: 'running', error: null, tools_count: 0 });
    vi.mocked(refreshMcpTools).mockResolvedValueOnce([{ name: 'read_page', description: '读取当前页面', inputSchema: {} }]);
    await user.click(screen.getByRole('button', { name: '连接并检测' }));
    expect(startMcpServer).toHaveBeenCalledWith('browser');
    expect(row).toHaveTextContent('检测通过');
    expect(row).not.toHaveTextContent('read_page');
    await user.click(row);
    expect(within(screen.getByRole('dialog')).getByText('读取当前页面')).toBeVisible();
    await user.keyboard('{Escape}');
    vi.mocked(refreshMcpTools).mockRejectedValueOnce(new Error('stdio'));
    await user.click(screen.getByRole('button', { name: '连接并检测' }));
    expect(row).toHaveTextContent('检测失败');
    await user.click(screen.getByRole('button', { name: '管理连接' }));
    expect(settings.mock.calls[0][0].detail).toBe('mcp');
  } finally { window.removeEventListener('open-settings', settings); }
});

it('shares one connection read and counts scope separately from enablement or detection', async () => {
  vi.mocked(getMcpServers).mockResolvedValue([
    { ...browserConnection, envUnavailable: true },
    { ...browserConnection, id: 'paused', name: '已停用连接', enabled: false },
    { ...browserConnection, id: 'other', name: '其他空间', enabledWorkspaceIds: ['foreign'] },
  ]);
  render(<SharedConnections />);
  expect(await screen.findByText('当前设置 2 项，启用 1 项')).toBeVisible();
  expect(screen.getByRole('button', { name: /浏览器工具/ })).toHaveTextContent('凭据待配置');
  expect(getMcpServers).toHaveBeenCalledOnce();
  expect(refreshMcpTools).not.toHaveBeenCalled();
});

it('refreshes the mounted connection list and totals after persisted configuration changes', async () => {
  render(<SharedConnections />);
  expect(await screen.findByText('当前设置 1 项，启用 1 项')).toBeVisible();

  const disabled = { ...browserConnection, enabled: false };
  vi.mocked(invoke).mockRejectedValueOnce(new Error('disk'));
  await expect(saveMcpServer(disabled)).rejects.toThrow('disk');
  expect(getMcpServers).toHaveBeenCalledOnce();
  expect(screen.getByText('当前设置 1 项，启用 1 项')).toBeVisible();

  vi.mocked(invoke).mockResolvedValue(undefined);
  vi.mocked(getMcpServers).mockResolvedValueOnce([disabled]);
  await act(() => saveMcpServer(disabled));
  expect(screen.getByText('当前设置 1 项，启用 0 项')).toBeVisible();
  expect(screen.getByRole('button', { name: /浏览器工具/ })).toHaveTextContent('已停用');

  vi.mocked(getMcpServers).mockResolvedValueOnce([{ ...disabled, enabledWorkspaceIds: [] }]);
  await act(() => clearMcpEnv(browserConnection.id));
  expect(screen.getByText('当前设置 0 项，启用 0 项')).toBeVisible();

  vi.mocked(getMcpServers).mockResolvedValueOnce([]);
  await act(() => deleteMcpServer(browserConnection.id));
  expect(screen.queryByRole('button', { name: /浏览器工具/ })).not.toBeInTheDocument();
  expect(getMcpServers).toHaveBeenCalledTimes(4);
});
