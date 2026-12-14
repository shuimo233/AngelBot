import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAutostart, getNotificationSettings, setAutostart } from '$lib/commands/settings';
import { isTauriRuntime } from '$lib/invoke';
import { GeneralSettings } from './GeneralSettings';

vi.mock('$lib/invoke', () => ({ isTauriRuntime: vi.fn() }));
vi.mock('$lib/commands/settings', () => ({
  getAutostart: vi.fn(), setAutostart: vi.fn(),
  getNotificationSettings: vi.fn(), saveNotificationSettings: vi.fn(),
}));

describe('GeneralSettings', () => {
  const label = '登录 Windows 时启动 AngelBot';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    vi.mocked(getNotificationSettings).mockResolvedValue({
      chat_reply: true, reminder: true, task_complete: false, file_change: false, system: true,
    });
    vi.mocked(getAutostart).mockResolvedValue(false);
    vi.mocked(setAutostart).mockResolvedValue(undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('reads startup separately from notifications and verifies a keyboard change', async () => {
    const user = userEvent.setup();
    render(<GeneralSettings />);
    const startup = await screen.findByLabelText(label);
    expect(startup).not.toBeChecked();
    expect(setAutostart).not.toHaveBeenCalled();
    expect(within(screen.getByRole('region', { name: '通知' })).getAllByRole('checkbox')).toHaveLength(5);
    expect(screen.getByLabelText('任务结果')).not.toBeChecked();
    const shortcuts = within(screen.getByRole('region', { name: '常用快捷键' }));
    expect(shortcuts.getByText('Ctrl+K')).toBeInTheDocument();
    expect(shortcuts.getByText('Ctrl+,')).toBeInTheDocument();
    vi.mocked(getAutostart).mockResolvedValueOnce(true);
    startup.focus();
    await user.keyboard(' ');
    expect(setAutostart).toHaveBeenCalledWith(true);
    expect(getAutostart).toHaveBeenCalledTimes(2);
    expect(startup).toBeChecked();
  });

  it('offers a read-only retry after uncertain registration without replaying the change', async () => {
    const user = userEvent.setup();
    render(<GeneralSettings />);
    await user.click(await screen.findByLabelText(label));
    expect(await screen.findByRole('alert')).toHaveTextContent('未能确认开机启动设置');
    expect(screen.getByLabelText('任务结果')).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '重新读取开机启动设置' }));
    expect(await screen.findByLabelText(label)).not.toBeChecked();
    expect(setAutostart).toHaveBeenCalledTimes(1);
  });

  it.each(['desktop-trial', 'browser'])('never accesses Windows startup in %s', async mode => {
    if (mode === 'desktop-trial') vi.stubEnv('MODE', mode);
    else vi.mocked(isTauriRuntime).mockReturnValue(false);
    render(<GeneralSettings />);
    await waitFor(() => expect(screen.getByLabelText('任务结果')).toBeEnabled());
    expect(screen.getByText(mode === 'desktop-trial' ? '试用版仅支持手动启动' : '请在桌面应用中设置')).toBeInTheDocument();
    expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
    expect(getAutostart).not.toHaveBeenCalled();
    expect(setAutostart).not.toHaveBeenCalled();
  });
});
