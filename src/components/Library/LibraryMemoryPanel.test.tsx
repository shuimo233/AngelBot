import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkspacesStore } from '$stores/workspaces';
import * as api from '$lib/commands/memory';
import { LibraryMemoryPanel, useLibraryMemoryCollection } from './LibraryMemoryPanel';

vi.mock('$lib/commands/memory');

describe('LibraryMemoryPanel', () => {
  beforeEach(() => vi.resetAllMocks());

  it.each(['active', 'paused'])('keeps a scoped %s fact available for editing and source inspection', async (stage) => {
    const user = userEvent.setup();
    vi.mocked(api.getMemories).mockResolvedValue([{
      id:'legacy', content:'我负责访谈', scope:'project-alpha', category:'fact', source:'user',
      frequency:0, last_mentioned:null, importance:5, is_permanent:false, embedding:null,
      decay_factor:1, forget_stage:stage, created_at:1, updated_at:1,
    }]);
    vi.mocked(api.getMemoryHistory).mockResolvedValue([]);
    render(<LibraryMemoryPanel kind="facts" />);
    expect(await screen.findByText('仅手动查看')).toBeVisible();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /更正事实/ })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: /查看来源/ }));
    expect(api.getMemoryHistory).toHaveBeenCalledWith('legacy');
    expect(screen.getByRole('dialog', { name: '事实来源' })).toBeVisible();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: /更正事实/ }));
    const editor = screen.getByRole('dialog', { name: '更正事实' });
    expect(within(editor).getByText('范围未绑定 project-alpha')).toBeVisible();
    expect(within(editor).queryByRole('button', { name: /更改适用范围/ })).not.toBeInTheDocument();
    await user.type(within(editor).getByRole('textbox'), '及核对记录');
    await user.keyboard('{Control>}s{/Control}');
    expect(api.updateMemory).toHaveBeenCalledWith(expect.objectContaining({
      id: 'legacy', expectedScope: 'project-alpha', scope: 'project-alpha',
    }));
  });

  it('keeps a corrected agreement separate from its original conversation and disables it', async () => {
    const user = userEvent.setup();
    const rule: api.LibraryRule = {
      id: 'rule', enabled: true, content: '写周报时先写进展', original: '写周报时先写进展',
      conversation: '周报讨论', source: 'explicit_user_preference', sourceTime: 1700000000,
    };
    vi.mocked(api.getLibraryRules).mockImplementation(async () => [{ ...rule }]);
    vi.mocked(api.saveLibraryRule).mockImplementation(async text => { rule.content = text; });
    vi.mocked(api.setLibraryRuleEnabled).mockImplementation(async (_, enabled) => { rule.enabled = enabled; });
    render(<LibraryMemoryPanel kind="constraints" />);
    await user.click(await screen.findByRole('button', { name: /编辑约定：/ }));
    const box = screen.getByRole('textbox', { name: '约定内容' });
    await user.clear(box); await user.type(box, '给新人写周报时先交代背景');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('给新人写周报时先交代背景')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /查看来源/ }));
    const source = screen.getByRole('dialog', { name: '对话原话' });
    expect(within(source).getByText('写周报时先写进展')).toBeVisible();
    expect(within(source).getByText(/周报讨论/)).toBeVisible();
    await user.click(within(source).getByRole('button', { name: '关闭' }));
    await user.click(screen.getByRole('switch'));
    expect(screen.getByRole('switch')).not.toBeChecked();
    expect(api.setLibraryRuleEnabled).toHaveBeenCalledWith('rule', false);
  });

  it('creates an explicit fact and reads its original record from history after correction', async () => {
    const user = userEvent.setup();
    const records: api.RustMemory[] = [];
    vi.mocked(api.getMemories).mockImplementation(async () => [...records]);
    vi.mocked(api.saveMemory).mockImplementation(async m => {
      records.push({ ...m, frequency:0, last_mentioned:null, is_permanent:false, embedding:null,
        decay_factor:1, forget_stage:'active', created_at:1, updated_at:1 });
      return m.id;
    });
    vi.mocked(api.updateMemory).mockImplementation(async m => { records[0] = { ...records[0], content:m.content }; });
    vi.mocked(api.getMemoryHistory).mockResolvedValue([{ id:'h',memoryId:'m',operation:'create',
      previousContent:null,newContent:'我负责视觉设计',details:null,createdAt:1 }]);
    render(<LibraryMemoryPanel kind="facts" />);
    await user.click(screen.getByRole('button', { name: '补充事实' }));
    await user.type(screen.getByRole('textbox'), '我负责视觉设计');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(api.saveMemory).toHaveBeenCalledWith(expect.objectContaining({ category:'fact', userConfirmed:true }));
    await user.click(await screen.findByRole('button', { name: /更正事实：/ }));
    await user.clear(screen.getByRole('textbox')); await user.type(screen.getByRole('textbox'), '我负责产品设计');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('我负责产品设计')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /查看来源/ }));
    expect(within(screen.getByRole('dialog')).getByText('我负责视觉设计')).toBeVisible();
  });

  it('searches a longer list and keeps its source inspector inline in a wide panel', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(920);
    const user = userEvent.setup();
    try {
      vi.mocked(api.getLibraryRules).mockResolvedValue([
        { id: 'weekly', content: '写周报时先交代背景', original: '给新同事写周报时先说背景', enabled: true,
          conversation: '周报讨论', source: 'explicit_user_preference', sourceTime: 1700000000 },
        ...['阅读', '休息', '反馈'].map((content, index) => ({
          id: String(index), content, original: content, enabled: index === 0,
          conversation: null, source: 'library_user', sourceTime: 1700000000,
        })),
      ]);
      const { rerender } = render(<LibraryMemoryPanel kind="constraints" />);
      const search = await screen.findByRole('searchbox', { name: '搜索约定' });
      await user.type(search, '周报');
      expect(screen.getAllByRole('listitem')).toHaveLength(1);
      const trigger = screen.getByRole('button', { name: /查看来源/ });
      await user.click(trigger);

      const inspector = await screen.findByRole('complementary', { name: '对话原话' });
      expect(within(inspector).getByText('给新同事写周报时先说背景')).toBeVisible();
      expect(screen.getByRole('listitem')).toHaveAttribute('data-selected', 'true');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await user.click(within(inspector).getByRole('button', { name: '关闭详情' }));
      expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();

      await user.click(trigger);
      expect(await screen.findByRole('complementary', { name: '对话原话' })).toBeVisible();
      await user.type(search, '阅读');
      expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
      expect(search).toHaveFocus();
      await user.clear(search);
      expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
      await user.click(screen.getByRole('checkbox', { name: '仅看已启用' }));
      expect(screen.getAllByRole('listitem')).toHaveLength(2);
      await user.click(screen.getByRole('button', { name: /查看来源：写周报时先交代背景/ }));
      rerender(<LibraryMemoryPanel kind="constraints" active={false} />);
      expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
      rerender(<LibraryMemoryPanel kind="constraints" active />);
      expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    } finally {
      width.mockRestore();
    }
  });

  it('opens the full text from a narrow list and reveals the original only on request', async () => {
    const user = userEvent.setup();
    const content = '发布前先核对交付清单。'.repeat(12) + '最后通知协作者。';
    const original = '交付前检查需要发送的材料';
    vi.mocked(api.getLibraryRules).mockResolvedValue([
      { id: 'release', content, original, enabled: true, conversation: '发布讨论',
        source: 'explicit_user_preference', sourceTime: 1700000000 },
      ...Array.from({ length: 19 }, (_, index) => {
        const text = '每周整理资料 ' + (index + 1);
        return { id: String(index), content: text, original: text, enabled: true, conversation: null,
          source: 'library_user', sourceTime: 1700000000 };
      }),
    ]);
    render(<LibraryMemoryPanel kind="constraints" />);
    const search = await screen.findByRole('searchbox', { name: '搜索约定' });
    await user.type(search, '交付清单');
    const trigger = screen.getByRole('button', { name: /查看正文：/ });
    trigger.focus();
    await user.keyboard('{Enter}');

    const details = screen.getByRole('dialog', { name: '条目正文' });
    expect(within(details).getByText(content)).toBeVisible();
    expect(within(details).queryByText(original)).not.toBeInTheDocument();
    await user.click(within(details).getByRole('button', { name: '查看来源' }));
    const source = await screen.findByRole('dialog', { name: '对话原话' });
    expect(within(source).getByText(content)).toBeVisible();
    expect(within(source).getByText(original)).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(search).toHaveValue('交付清单');
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('keeps the editor and entered text after a write failure', async () => {
    const user = userEvent.setup();
    vi.mocked(api.getLibraryRules).mockResolvedValue([]);
    vi.mocked(api.saveLibraryRule).mockRejectedValueOnce(new Error('写入失败'));
    render(<LibraryMemoryPanel kind="constraints" />);
    await user.click(screen.getByRole('button', { name: '添加约定' }));
    const editor = screen.getByRole('dialog', { name: '添加约定' });
    await user.type(within(editor).getByRole('textbox'), '给我留一份原始记录');
    await user.click(within(editor).getByRole('button', { name: '保存' }));
    expect(await within(editor).findByRole('alert')).toHaveTextContent('写入失败');
    expect(within(editor).getByRole('textbox')).toHaveValue('给我留一份原始记录');
    expect(within(editor).getByRole('button', { name: '保存' })).toBeEnabled();
    expect(screen.queryByText('已保存')).not.toBeInTheDocument();
  });

  it('saves from the editor shortcut and refreshes the linked overview once', async () => {
    const user = userEvent.setup();
    const addedRule: api.LibraryRule = { id: 'brief', enabled: true, content: '先写摘要', original: '先写摘要',
      conversation: null, source: 'library_user', sourceTime: 1700000000 };
    vi.mocked(api.getLibraryRules).mockResolvedValueOnce([]).mockResolvedValueOnce([addedRule]);
    vi.mocked(api.saveLibraryRule).mockResolvedValue(undefined);
    function Overview() {
      const collection = useLibraryMemoryCollection('constraints');
      return <><output aria-label="已启用的约定">{collection.items.filter(item => item.enabled).length}</output>
        <LibraryMemoryPanel kind="constraints" collection={collection} /></>;
    }
    render(<Overview />);
    await screen.findByText('还没有约定');
    const add = screen.getByRole('button', { name: '添加约定' });
    await user.click(add);
    await user.type(screen.getByRole('textbox', { name: '约定内容' }), '先写摘要');
    await user.keyboard('{Control>}s{/Control}');
    expect(await screen.findByText('先写摘要')).toBeVisible();
    expect(screen.getByRole('status', { name: '已启用的约定' })).toHaveTextContent('1');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(add).toHaveFocus();
    expect(api.saveLibraryRule).toHaveBeenCalledTimes(1);
    expect(api.saveLibraryRule).toHaveBeenCalledWith('先写摘要', undefined);
    expect(api.getLibraryRules).toHaveBeenCalledTimes(2);
  });

  it('distinguishes a collection read failure from a verified empty list', async () => {
    const user = userEvent.setup();
    vi.mocked(api.getLibraryRules).mockRejectedValueOnce(new Error('读取失败')).mockResolvedValueOnce([]);
    render(<LibraryMemoryPanel kind="constraints" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('读取失败');
    expect(screen.queryByText('还没有约定')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('还没有约定')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    { corrected: '周报约定', outside: true },
    { corrected: '月报先写结论', outside: false },
  ])('keeps the filter and locates a saved correction: $corrected', async ({ corrected, outside }) => {
    const user = userEvent.setup();
    const rules: api.LibraryRule[] = ['月报约定', '回顾', '复盘', '阅读'].map((content, index) => ({
      id: String(index), content, original: content, enabled: true, conversation: null,
      source: 'library_user', sourceTime: 1700000000,
    }));
    vi.mocked(api.getLibraryRules).mockImplementation(async () => rules.map(rule => ({ ...rule })));
    vi.mocked(api.saveLibraryRule).mockImplementation(async content => { rules[0].content = content; });
    render(<LibraryMemoryPanel kind="constraints" />);
    const search = await screen.findByRole('searchbox', { name: '搜索约定' });
    await user.type(search, '月报');
    const enabled = screen.getByRole('checkbox', { name: '仅看已启用' });
    await user.click(enabled);
    await user.click(screen.getByRole('button', { name: /编辑约定：月报约定/ }));
    const box = screen.getByRole('textbox', { name: '约定内容' });
    await user.clear(box);
    await user.type(box, corrected);
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(search).toHaveValue('月报');
    expect(enabled).toBeChecked();
    if (outside) {
      expect(screen.getByText('已保存 · 不符合当前筛选')).toHaveAttribute('role', 'status');
      expect(screen.getByText('没有匹配的条目')).toBeVisible();
      expect(screen.queryByText(corrected)).not.toBeInTheDocument();
      expect(search).toHaveFocus();
      await user.click(screen.getByRole('button', { name: '定位已保存条目' }));
      expect(search).toHaveValue('');
      expect(enabled).toBeChecked();
    }
    const row = (await screen.findByText(corrected)).closest('li')!;
    expect(row).toHaveAttribute('data-selected', 'true');
    expect(within(row).getByRole('status')).toHaveTextContent('已保存');
    expect(screen.queryByText('没有匹配的条目')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(outside ? 4 : 1);
    expect(within(row).getByRole('button', { name: `编辑约定：${corrected}` })).toHaveFocus();
  });

  it('shares the one collection with the overview and refreshes it after a toggle', async () => {
    const user = userEvent.setup();
    const rule: api.LibraryRule = { id: 'r', enabled: true, content: '先说明结论', original: '先说明结论',
      conversation: null, source: 'library_user', sourceTime: 1700000000 };
    vi.mocked(api.getLibraryRules).mockImplementation(async () => [rule]);
    vi.mocked(api.setLibraryRuleEnabled).mockImplementation(async (_, enabled) => { rule.enabled = enabled; });
    function Overview() {
      const collection = useLibraryMemoryCollection('constraints');
      return <><output>{collection.items.filter(item => item.enabled).length}</output>
        <LibraryMemoryPanel kind="constraints" collection={collection} /></>;
    }
    render(<Overview />);
    const toggle = await screen.findByRole('switch');
    expect(toggle).toBeChecked();
    expect(screen.queryByText('已停用')).not.toBeInTheDocument();
    expect(screen.getByRole('status').textContent).toBe('1');
    expect(api.getLibraryRules).toHaveBeenCalledTimes(1);
    await user.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(screen.getByText('已停用')).toBeVisible();
    expect(screen.getByRole('status').textContent).toBe('0');
    expect(api.getLibraryRules).toHaveBeenCalledTimes(2);
  });
});

it('searches duplicate projects by path, includes only the chosen project and shared records, and defaults new facts to that ID', async () => {
  const user = userEvent.setup();
  const previous = useWorkspacesStore.getState();
  useWorkspacesStore.setState({ activeWorkspaceId: 'a', workspaces: ['a', 'b'].map(id => ({
    id, name: '星图', kind: 'project', rootPath: 'D:/' + id + '/map', activeSessionId: id, createdAt: 1, updatedAt: 1,
  })) });
  const items = ['global', 'daily', 'project:a', 'project:b'].map(scope => ({
    id: scope, scope, category: 'fact', content: '事实 ' + scope, source: 'user', frequency: 0,
    last_mentioned: null, importance: 5, is_permanent: false, embedding: null, decay_factor: 1,
    forget_stage: 'active', created_at: 1, updated_at: 1,
  }));
  vi.mocked(api.getMemories).mockResolvedValue(items);
  vi.mocked(api.saveMemory).mockResolvedValue('created');
  const { unmount } = render(<LibraryMemoryPanel kind="facts" />);
  try {
    const trigger = await screen.findByRole('button', { name: /筛选记忆范围/ });
    await user.click(trigger);
    await user.keyboard('星图');
    expect(screen.getByRole('button', { name: '星图 a/map' })).toBeVisible();
    expect(screen.getByRole('button', { name: '星图 b/map' })).toBeVisible();
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveTextContent('星图 · b/map');
    expect(screen.getByText('事实 global')).toBeVisible();
    expect(screen.queryByText('事实 project:a')).not.toBeInTheDocument();
    expect(screen.queryByText('事实 daily')).not.toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: '包含通用' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText('事实 project:b')).toBeVisible();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '补充事实' }));
    const dialog = screen.getByRole('dialog', { name: '补充事实' });
    await waitFor(() => expect(within(dialog).getByRole('textbox')).toHaveFocus());
    await user.click(within(dialog).getByRole('button', { name: /更改适用范围，当前为星图 · b/ }));
    await user.keyboard('{Escape}');
    expect(within(dialog).getByRole('textbox')).toBeVisible();
    await user.type(within(dialog).getByRole('textbox'), '我负责交互');
    await user.keyboard('{Control>}s{/Control}');
    expect(api.saveMemory).toHaveBeenCalledWith(expect.objectContaining({
      category: 'fact', scope: 'project:b', source: 'user', userConfirmed: true,
    }));
  } finally {
    unmount();
    useWorkspacesStore.setState(previous);
  }
});
