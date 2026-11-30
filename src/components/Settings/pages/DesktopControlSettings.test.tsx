import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { open } from '@tauri-apps/plugin-dialog';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isTauriRuntime } from '$lib/invoke';
import {
  confirmDesktopObservationScope,
  getDesktopTrustedAppStatuses,
  getDesktopTrustedApps,
  inspectDesktopDraftTargets,
  saveDesktopTrustedApp,
  type TrustedDesktopApp,
} from '$lib/commands/desktop';
import { DesktopControlSettings } from './DesktopControlSettings';

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('$lib/invoke', () => ({ isTauriRuntime: vi.fn() }));
vi.mock('$lib/commands/desktop', () => ({
  confirmDesktopObservationScope: vi.fn(),
  getDesktopTrustedApps: vi.fn(),
  getDesktopTrustedAppStatuses: vi.fn(),
  inspectDesktopDraftTargets: vi.fn(),
  saveDesktopTrustedApp: vi.fn(),
  deleteDesktopTrustedApp: vi.fn(),
}));

describe('DesktopControlSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(confirmDesktopObservationScope).mockReset();
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([]);
    vi.mocked(getDesktopTrustedAppStatuses).mockResolvedValue([]);
    vi.mocked(inspectDesktopDraftTargets).mockReset();
    vi.mocked(saveDesktopTrustedApp).mockReset();
    vi.mocked(saveDesktopTrustedApp).mockImplementation(async (app) => ({
      ...app, capabilities: [...app.capabilities, 'observe', 'observeImage'], createdAt: 1, updatedAt: 1,
    }));
    vi.mocked(open).mockReset();
    vi.mocked(isTauriRuntime).mockReturnValue(false);
  });

  const savedApp: TrustedDesktopApp = {
    id: 'chat',
    displayName: 'Chat',
    executablePath: 'C:\\Apps\\chat.exe',
    capabilities: ['launch', 'observe', 'observeImage'],
    draftSelector: null,
    enabled: false,
    createdAt: 1,
    updatedAt: 1,
  };

  it('uses the Windows file picker to configure a trusted application', async () => {
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    vi.mocked(open).mockResolvedValue('C:\\Program Files\\Example App\\example.exe');
    const user = userEvent.setup();

    render(<DesktopControlSettings />);
    const add = screen.getByRole('button', { name: '添加应用' });
    expect(screen.queryByLabelText('程序路径')).not.toBeInTheDocument();
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);

    expect(open).toHaveBeenCalledWith(expect.objectContaining({
      directory: false,
      multiple: false,
    }));
    expect(screen.getByLabelText('程序路径')).toHaveValue(
      'C:\\Program Files\\Example App\\example.exe',
    );
    expect(screen.getByLabelText('显示名称')).toHaveValue('example');
    expect(screen.queryByLabelText(/内部标识/)).not.toBeInTheDocument();
    expect(open).toHaveBeenCalledTimes(1);
    expect(saveDesktopTrustedApp).not.toHaveBeenCalled();
  });

  it('allows a manual path in the browser and keeps a cancelled editor unsaved', async () => {
    vi.mocked(isTauriRuntime).mockReturnValue(false);
    const user = userEvent.setup();
    render(<DesktopControlSettings />);
    const add = screen.getByRole('button', { name: '添加应用' });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    expect(screen.queryByRole('button', { name: '选择程序' })).not.toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText('程序路径'), 'C:\\Apps\\手写应用.exe');
    expect(screen.getByLabelText('显示名称')).toHaveValue('手写应用');
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByLabelText('程序路径')).not.toBeInTheDocument();
    expect(add).toHaveFocus();
    expect(saveDesktopTrustedApp).not.toHaveBeenCalled();
  });

  it('cancels the native picker without saving', async () => {
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    vi.mocked(open).mockResolvedValue(null);
    const user = userEvent.setup();
    render(<DesktopControlSettings />);
    const add = screen.getByRole('button', { name: '添加应用' });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    expect(screen.queryByLabelText('程序路径')).not.toBeInTheDocument();
    expect(add).toHaveFocus();
    expect(saveDesktopTrustedApp).not.toHaveBeenCalled();
  });

  it('uses a fresh ID for a same-named executable and preserves the old ID when editing', async () => {
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    const existing = { ...savedApp, displayName: 'chat' };
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([existing]);
    vi.mocked(open).mockResolvedValue('D:\\Other\\chat.exe');
    const user = userEvent.setup();
    render(<DesktopControlSettings />);
    const add = screen.getByRole('button', { name: '添加应用' });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    expect(screen.getByLabelText('显示名称')).toHaveValue('chat');
    await user.click(screen.getByRole('button', { name: '添加并允许查看' }));
    expect(saveDesktopTrustedApp).toHaveBeenCalledWith(expect.objectContaining({
      id: expect.stringMatching(/^app-[a-f\d-]{36}$/i),
      executablePath: 'D:\\Other\\chat.exe', displayName: 'chat', capabilities: ['launch'],
    }));
    await user.click(await screen.findByRole('button', { name: '编辑' }));
    expect(screen.getByLabelText('程序路径')).toHaveValue(existing.executablePath);
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    expect(saveDesktopTrustedApp).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'chat', executablePath: existing.executablePath }));
  });

  it('shows when a configured application must be repaired', async () => {
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([{
      id: 'chat',
      displayName: 'Chat',
      executablePath: 'C:\\Missing\\chat.exe',
      capabilities: ['launch'],
      draftSelector: null,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    }]);
    vi.mocked(getDesktopTrustedAppStatuses).mockResolvedValue([{
      id: 'chat',
      status: 'executableUnavailable',
    }]);

    render(<DesktopControlSettings />);

    expect(await screen.findByText((content, element) => (
      element?.tagName === 'SMALL'
      && content.includes('程序不可用，请重新选择')
      && content.includes('打开应用')
    ))).toBeInTheDocument();
  });

  it('allows a view-only app without a separate observation checkbox', async () => {
    const user = userEvent.setup();
    render(<DesktopControlSettings />);
    await waitFor(() => expect(screen.getByRole('button', { name: '添加应用' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: '添加应用' }));
    await user.type(screen.getByLabelText('程序路径'), 'C:\\Apps\\viewer.exe');
    await user.click(screen.getByLabelText('允许打开应用'));
    expect(screen.queryByLabelText(/允许 AngelBot 查看应用当前页面/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '添加并允许查看' }));
    await waitFor(() => expect(saveDesktopTrustedApp).toHaveBeenCalledWith(expect.objectContaining({
      displayName: 'viewer',
      capabilities: [],
      draftSelector: null,
    })));
  });

  it('keeps generic text filling off until the user grants it for an app', async () => {
    const user = userEvent.setup();
    render(<DesktopControlSettings />);
    await waitFor(() => expect(screen.getByRole('button', { name: '添加应用' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: '添加应用' }));

    expect(screen.getByLabelText('允许填写普通文本字段')).not.toBeChecked();
    await user.type(screen.getByLabelText('程序路径'), 'C:\\Apps\\editor.exe');
    await user.click(screen.getByLabelText('允许填写普通文本字段'));
    await user.click(screen.getByRole('button', { name: '添加并允许查看' }));

    await waitFor(() => expect(saveDesktopTrustedApp).toHaveBeenCalledWith(expect.objectContaining({
      displayName: 'editor',
      capabilities: ['launch', 'fill'],
      draftSelector: null,
    })));
  });

  it('keeps button interaction off for new and existing apps until explicitly granted', async () => {
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([savedApp]);
    vi.mocked(saveDesktopTrustedApp).mockResolvedValue(savedApp);
    const user = userEvent.setup();
    render(<DesktopControlSettings />);

    expect(screen.queryByLabelText('操作控件')).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: '编辑' }));
    expect(screen.getByLabelText('操作控件')).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(saveDesktopTrustedApp).toHaveBeenCalledWith(expect.objectContaining({
      id: 'chat', capabilities: ['launch'],
    })));

    await user.click(await screen.findByRole('button', { name: '编辑' }));
    await user.click(screen.getByLabelText('操作控件'));
    expect(screen.getByText(/控件操作需逐次确认/)).toHaveTextContent('最多 80 字的下拉项名称');
    expect(screen.getByText(/图像点击需确认位置/)).toHaveTextContent('操作可能触发发送或删除');
    expect(screen.getByText(/跳过编辑框值、密码、隐藏内容和后台页面/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(saveDesktopTrustedApp).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'chat', capabilities: ['launch', 'interact'],
    })));
    expect(screen.queryByLabelText('操作控件')).not.toBeInTheDocument();
  });

  it('loads an existing explicit interaction grant and labels it distinctly from observation', async () => {
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([{ ...savedApp, capabilities: ['observe', 'observeImage', 'interact'] }]);
    const user = userEvent.setup();
    render(<DesktopControlSettings />);
    expect(await screen.findByText((content, element) => element?.tagName === 'SMALL'
      && content.includes('可查看结构与图像 · 操作控件'))).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '编辑' }));
    expect(screen.getByLabelText('操作控件')).toBeChecked();
    expect(screen.getByLabelText('允许填写普通文本字段')).not.toBeChecked();
  });

  it('requires an explicit one-time confirmation for legacy app observation', async () => {
    const legacy = { ...savedApp, capabilities: ['launch'] as TrustedDesktopApp['capabilities'] };
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([legacy]);
    const user = userEvent.setup();
    render(<DesktopControlSettings />);

    expect(await screen.findByText(/旧配置需要确认/)).toBeInTheDocument();
    expect(screen.getAllByText(/尚未允许查看/).length).toBeGreaterThan(0);
    expect(confirmDesktopObservationScope).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '允许查看上述应用' }));
    await waitFor(() => expect(confirmDesktopObservationScope).toHaveBeenCalledWith([
      { id: 'chat', executablePath: 'C:\\Apps\\chat.exe' },
    ]));
    expect(saveDesktopTrustedApp).not.toHaveBeenCalled();
  });

  it('does not silently expand a structural observation grant to window images', async () => {
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([{ ...savedApp, capabilities: ['launch', 'observe'] }]);
    const user = userEvent.setup();
    render(<DesktopControlSettings />);

    expect(await screen.findByText(/确认后可把窗口图像发给模型/)).toHaveTextContent('可能含隐私');
    expect(screen.getByText(/仅结构，图像需确认/)).toBeInTheDocument();
    expect(confirmDesktopObservationScope).not.toHaveBeenCalled();
    expect(saveDesktopTrustedApp).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '编辑' }));
    expect(screen.getByText('保存即授权图像查看。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存并允许查看' })).toBeInTheDocument();
    expect(screen.getAllByRole('checkbox').every((element) => !element.parentElement?.textContent?.includes('图像'))).toBe(true);
  });

  it('keeps legacy scope unchanged and shows a nearby error when confirmation fails', async () => {
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([{ ...savedApp, capabilities: ['launch'] }]);
    vi.mocked(confirmDesktopObservationScope).mockRejectedValueOnce('Application path changed');
    const user = userEvent.setup();
    render(<DesktopControlSettings />);

    await user.click(await screen.findByRole('button', { name: '允许查看上述应用' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('确认失败：Application path changed');
    expect(screen.getByRole('button', { name: '允许查看上述应用' })).toBeEnabled();
    expect(saveDesktopTrustedApp).not.toHaveBeenCalled();
  });

  it('discovers a target for a saved disabled app without granting permission until save', async () => {
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([savedApp]);
    vi.mocked(getDesktopTrustedAppStatuses).mockResolvedValue([{ id: 'chat', status: 'disabled' }]);
    vi.mocked(inspectDesktopDraftTargets).mockResolvedValue({ appId: 'chat', candidates: [{ name: '消息输入框' }] });
    const user = userEvent.setup();

    render(<DesktopControlSettings />);
    await user.click(await screen.findByRole('button', { name: '编辑' }));
    await user.click(screen.getByLabelText('允许填写消息草稿'));
    await user.click(screen.getByRole('button', { name: '查找当前窗口的输入框' }));

    expect(inspectDesktopDraftTargets).toHaveBeenCalledWith('chat');
    expect(await screen.findByRole('button', { name: '选择“消息输入框”' })).toBeInTheDocument();
    expect(screen.getByLabelText(/草稿输入框名称/)).toHaveValue('');
    expect(saveDesktopTrustedApp).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '选择“消息输入框”' }));
    expect(screen.getByLabelText(/草稿输入框名称/)).toHaveValue('消息输入框');
    expect(saveDesktopTrustedApp).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(saveDesktopTrustedApp).toHaveBeenCalledWith(expect.objectContaining({
      id: 'chat',
      capabilities: ['launch', 'draft'],
      draftSelector: '消息输入框',
      enabled: false,
    })));
  });

  it('registers a new app before looking for a draft target and saves the draft grant separately', async () => {
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    vi.mocked(open).mockResolvedValue('C:\\Apps\\new-chat.exe');
    vi.mocked(inspectDesktopDraftTargets).mockImplementation(async (appId) => ({ appId, candidates: [{ name: '新消息' }] }));
    vi.mocked(saveDesktopTrustedApp).mockImplementation(async (app) => {
      const saved = { ...app, capabilities: [...app.capabilities, 'observe', 'observeImage'] as TrustedDesktopApp['capabilities'], createdAt: 2, updatedAt: 2 };
      vi.mocked(getDesktopTrustedApps).mockResolvedValue([saved]);
      return saved;
    });
    const user = userEvent.setup();
    render(<DesktopControlSettings />);
    const add = screen.getByRole('button', { name: '添加应用' });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    await user.click(screen.getByLabelText('允许填写消息草稿'));
    expect(screen.getByLabelText('允许填写普通文本字段')).not.toBeChecked();
    expect(screen.getByLabelText('操作控件')).not.toBeChecked();
    expect(inspectDesktopDraftTargets).not.toHaveBeenCalled();
    expect(saveDesktopTrustedApp).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '添加并查找输入框' }));

    const choice = await screen.findByRole('button', { name: '选择“新消息”' });
    const [registration] = vi.mocked(saveDesktopTrustedApp).mock.calls[0];
    expect(registration).toMatchObject({ displayName: 'new-chat', capabilities: ['launch'], draftSelector: null });
    expect(inspectDesktopDraftTargets).toHaveBeenCalledWith(registration.id);
    expect(screen.getByRole('heading', { name: '编辑应用' })).toBeVisible();
    expect(screen.getByLabelText('允许填写消息草稿')).toBeChecked();
    expect(screen.getByRole('button', { name: '保存配置' })).toBeDisabled();
    await user.click(choice);
    expect(saveDesktopTrustedApp).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: '保存配置' }));
    expect(saveDesktopTrustedApp).toHaveBeenLastCalledWith(expect.objectContaining({
      id: registration.id, capabilities: ['launch', 'draft'], draftSelector: '新消息',
    }));
  });

  it('keeps the new app editable and skips inspection when the executable is already registered', async () => {
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([savedApp]);
    vi.mocked(open).mockResolvedValue(savedApp.executablePath);
    vi.mocked(saveDesktopTrustedApp).mockRejectedValueOnce('This executable is already trusted under another application ID');
    const user = userEvent.setup();
    render(<DesktopControlSettings />);
    const add = screen.getByRole('button', { name: '添加应用' });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    await user.click(screen.getByLabelText('允许填写消息草稿'));
    await user.click(screen.getByRole('button', { name: '添加并查找输入框' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('此程序已在列表中，请从对应的一行编辑。');
    const [attempt] = vi.mocked(saveDesktopTrustedApp).mock.calls[0];
    expect(attempt.id).not.toBe(savedApp.id);
    expect(inspectDesktopDraftTargets).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: '添加应用' })).toBeVisible();
    expect(screen.getByLabelText('程序路径')).toHaveValue(savedApp.executablePath);
  });

  it('does not start a window inspection after leaving the settings page', async () => {
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    vi.mocked(open).mockResolvedValue('C:\\Apps\\new-chat.exe');
    let completeSave!: (saved: TrustedDesktopApp) => void;
    vi.mocked(saveDesktopTrustedApp).mockImplementationOnce(() => new Promise((resolve) => { completeSave = resolve; }));
    const user = userEvent.setup();
    const { unmount } = render(<DesktopControlSettings />);
    const add = screen.getByRole('button', { name: '添加应用' });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    await user.click(screen.getByLabelText('允许填写消息草稿'));
    await user.click(screen.getByRole('button', { name: '添加并查找输入框' }));
    const [registration] = vi.mocked(saveDesktopTrustedApp).mock.calls[0];
    unmount();
    await act(async () => completeSave({ ...registration, createdAt: 2, updatedAt: 2 }));
    expect(inspectDesktopDraftTargets).not.toHaveBeenCalled();
    expect(saveDesktopTrustedApp).toHaveBeenCalledTimes(1);
  });

  it('reports empty or failed scans for a saved app', async () => {
    const user = userEvent.setup();
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([savedApp]);
    vi.mocked(inspectDesktopDraftTargets).mockResolvedValueOnce({ appId: 'chat', candidates: [] });
    render(<DesktopControlSettings />);
    await user.click(await screen.findByRole('button', { name: '编辑' }));
    await user.click(screen.getByLabelText('允许填写消息草稿'));
    await user.click(screen.getByRole('button', { name: '查找当前窗口的输入框' }));
    expect(await screen.findByText(/没有可安全填写的输入框/)).toBeInTheDocument();

    vi.mocked(inspectDesktopDraftTargets).mockRejectedValueOnce('TARGET_AMBIGUOUS: The trusted application has multiple main windows');
    await user.click(screen.getByRole('button', { name: '查找当前窗口的输入框' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('请只保留需要填写的窗口后重试');
    vi.mocked(inspectDesktopDraftTargets).mockRejectedValueOnce('SCAN_LIMIT: Too many edit controls were found');
    await user.click(screen.getByRole('button', { name: '查找当前窗口的输入框' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('切换到输入框较少的页面后重试');
    expect(saveDesktopTrustedApp).not.toHaveBeenCalled();
  });

  it('flags an old selector and clears results when switching to another saved app', async () => {
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([
      { ...savedApp, capabilities: ['launch', 'observe', 'observeImage', 'draft'], draftSelector: '旧输入框' },
      { ...savedApp, id: 'editor', displayName: 'Editor', executablePath: 'C:\\Apps\\editor.exe' },
    ]);
    vi.mocked(inspectDesktopDraftTargets).mockResolvedValue({ appId: 'chat', candidates: [{ name: '新输入框' }] });
    const user = userEvent.setup();

    render(<DesktopControlSettings />);
    const editButtons = await screen.findAllByRole('button', { name: '编辑' });
    await user.click(editButtons[0]);
    await user.click(screen.getByRole('button', { name: '查找当前窗口的输入框' }));
    expect(await screen.findByText(/结果中没有此名称/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存配置' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '选择“新输入框”' }));
    expect(screen.queryByText(/当前填写的名称未出现在本次查找结果中/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存配置' })).toBeEnabled();

    await user.click(editButtons[1]);
    expect(screen.queryByRole('button', { name: '选择“新输入框”' })).not.toBeInTheDocument();
    await user.click(screen.getByLabelText('允许填写消息草稿'));
    expect(screen.getByLabelText(/草稿输入框名称/)).toHaveValue('');
  });

  it('does not carry a draft target across a changed executable path', async () => {
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([{ ...savedApp, capabilities: ['launch', 'observe', 'observeImage', 'draft'], draftSelector: '原输入框' }]);
    const user = userEvent.setup();
    render(<DesktopControlSettings />);
    await user.click(await screen.findByRole('button', { name: '编辑' }));
    await user.clear(screen.getByLabelText('程序路径'));
    await user.type(screen.getByLabelText('程序路径'), 'C:\\Apps\\replacement.exe');

    expect(screen.getByRole('button', { name: '查找当前窗口的输入框' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存配置' })).toBeDisabled();
    expect(screen.getByText(/先取消草稿权限并保存新路径/)).toBeInTheDocument();
    await user.click(screen.getByLabelText('允许填写消息草稿'));
    expect(screen.getByRole('button', { name: '保存配置' })).toBeEnabled();
  });

  it('does not carry button interaction authority to another executable', async () => {
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([{ ...savedApp, capabilities: ['launch', 'observe', 'observeImage', 'interact'] }]);
    const user = userEvent.setup();
    render(<DesktopControlSettings />);
    await user.click(await screen.findByRole('button', { name: '编辑' }));
    expect(screen.getByLabelText('操作控件')).toBeChecked();
    await user.clear(screen.getByLabelText('程序路径'));
    await user.type(screen.getByLabelText('程序路径'), 'C:\\Apps\\replacement.exe');

    expect(screen.getByRole('button', { name: '保存配置' })).toBeDisabled();
    expect(screen.getByText(/先取消操作控件权限，再保存新路径/)).toBeInTheDocument();
    await user.click(screen.getByLabelText('操作控件'));
    expect(screen.getByRole('button', { name: '保存配置' })).toBeEnabled();
  });

  it('does not carry generic text filling authority to another executable', async () => {
    vi.mocked(getDesktopTrustedApps).mockResolvedValue([{ ...savedApp, capabilities: ['launch', 'observe', 'observeImage', 'fill'] }]);
    const user = userEvent.setup();
    render(<DesktopControlSettings />);
    await user.click(await screen.findByRole('button', { name: '编辑' }));
    expect(screen.getByLabelText('允许填写普通文本字段')).toBeChecked();
    await user.clear(screen.getByLabelText('程序路径'));
    await user.type(screen.getByLabelText('程序路径'), 'C:\\Apps\\replacement.exe');

    expect(screen.getByRole('button', { name: '保存配置' })).toBeDisabled();
    expect(screen.getByText(/先取消普通文本字段填写权限/)).toBeInTheDocument();
    await user.click(screen.getByLabelText('允许填写普通文本字段'));
    expect(screen.getByRole('button', { name: '保存配置' })).toBeEnabled();
  });
});
