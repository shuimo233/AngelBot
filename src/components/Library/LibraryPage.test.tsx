import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LibraryPage } from './LibraryPage';
import { getSkills } from '$lib/commands/skill';
import { getMcpServers } from '$lib/commands/mcp';
import { getLibraryRules, getMemories, setLibraryRuleEnabled, type RustMemory } from '$lib/commands/memory';
import { useSettingsStore } from '$stores/settings';
import { useNavigationStore } from '$stores/navigation';
import { applyTavernCard, parseTavernCard } from '$lib/tavern-card';

vi.mock('../Knowledge/KnowledgePage', () => ({
  KnowledgePage: ({ readMemories, onLibrarySummaryChange }: {
    readMemories: () => Promise<RustMemory[]>;
    onLibrarySummaryChange: (summary: { loading: boolean; error: boolean; count: number }) => void;
  }) => {
    useEffect(() => {
      void readMemories().then(items => onLibrarySummaryChange({
        loading: false, error: false, count: items.filter(item => item.source === 'knowledge').length,
      }));
    }, [readMemories, onLibrarySummaryChange]);
    return <input aria-label="knowledge draft" defaultValue="" />;
  },
}));
vi.mock('$lib/commands/memory', async importOriginal => ({
  ...await importOriginal<typeof import('$lib/commands/memory')>(),
  getLibraryRules: vi.fn(),
  getMemories: vi.fn(),
  setLibraryRuleEnabled: vi.fn(),
}));
vi.mock('./ActivityPage', () => ({ ActivityPage: () => <div>activity</div> }));
vi.mock('$lib/commands/skill', () => ({ getSkills: vi.fn() }));
vi.mock('$lib/commands/mcp', () => ({ getMcpServers: vi.fn(() => Promise.resolve([])) }));

const getSkillsMock = vi.mocked(getSkills);

describe('LibraryPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useNavigationStore.getState().setPage('chat');
    getSkillsMock.mockResolvedValue([]);
    vi.mocked(getLibraryRules).mockResolvedValue([]);
    vi.mocked(getMemories).mockResolvedValue([]);
    vi.mocked(setLibraryRuleEnabled).mockResolvedValue(undefined);
  });

  it('shows installed skills without exposing a second, competing import flow', async () => {
    getSkillsMock.mockResolvedValue([
      {
        id: 'web-research',
        name: 'Web research',
        description: 'Research a topic from trusted sources.',
        version: '1.0.0',
        actions: [],
        dependencies: [],
        permissions: [],
      },
    ]);
    const user = userEvent.setup();
    render(<LibraryPage />);

    await user.click(screen.getByRole('tab', { name: '技能' }));

    await waitFor(() => expect(within(screen.getByRole('tabpanel')).getByText('Web research')).toBeVisible());
    expect(screen.getByRole('tab', { name: '技能' })).toHaveAccessibleDescription('复用流程 已启用 1 项');
    expect(screen.queryByRole('button', { name: '添加技能' })).not.toBeInTheDocument();
    expect(getSkillsMock).toHaveBeenCalledTimes(1);
    expect(getMcpServers).toHaveBeenCalledTimes(1);
  });

  it('supports keyboard categories and retries a failed skills read without calling it empty', async () => {
    getSkillsMock.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
    const user = userEvent.setup();
    render(<LibraryPage />);
    const first = screen.getByRole('tab', { name: '性格设置' });
    first.focus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('tab', { name: '记忆' })).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('tab', { name: '技能' })).toHaveFocus();
    expect(screen.getByRole('tab', { name: '技能' })).toHaveAccessibleDescription('复用流程 读取失败');
    expect(await screen.findByRole('alert')).toHaveTextContent('无法加载已添加的技能');
    expect(screen.queryByText('暂无技能')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '重新加载' }));
    expect(await screen.findByText('暂无技能')).toBeInTheDocument();
    expect(getSkillsMock).toHaveBeenCalledTimes(2);
  });

  it('explains the URL install path and the named-install prerequisite when none are installed', async () => {
    getSkillsMock.mockResolvedValue([]);
    const user = userEvent.setup();
    render(<LibraryPage />);

    await user.click(screen.getByRole('tab', { name: '技能' }));
    await user.click(screen.getByRole('button', { name: '如何添加技能' }));

    expect(
      await screen.findByText(/在主对话发送公开仓库链接/),
    ).toBeInTheDocument();
    expect(screen.getByText(/按名称查找.*需启用联网搜索/)).toBeInTheDocument();
  });

  it('keeps the knowledge draft when switching categories', async () => {
    getSkillsMock.mockResolvedValue([]);
    const user = userEvent.setup();
    render(<LibraryPage />);
    await user.type(screen.getByLabelText('knowledge draft'), '尚未保存的资料');
    await user.click(screen.getByRole('tab', { name: '技能' }));
    expect(screen.queryByRole('textbox', { name: 'knowledge draft' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: '参考资料' }));
    expect(screen.getByLabelText('knowledge draft')).toHaveValue('尚未保存的资料');
  });

  it('reads once on direct entry, then refreshes the requested list after another settings handoff', async () => {
    const user = userEvent.setup();
    const { openLibrary } = useNavigationStore.getState();
    openLibrary('facts');
    render(<LibraryPage />);
    expect(await screen.findByText('还没有保存的事实')).toBeVisible();
    expect(getMemories).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: '管理记忆' }));
    expect(await screen.findByText('没有符合当前筛选条件的记忆。')).toBeVisible();
    expect(getMemories).toHaveBeenLastCalledWith(true);
    vi.mocked(getMemories).mockResolvedValue([{
      id: 'accepted', scope: 'global', category: 'fact', content: '我正在学习水彩。', importance: 5,
      source: 'evolution_review', frequency: 0, last_mentioned: null, is_permanent: false,
      embedding: null, decay_factor: 1, forget_stage: 'active', created_at: 1, updated_at: 1,
    }]);
    act(() => openLibrary('facts'));
    expect(await screen.findByRole('button', { name: '查看正文：我正在学习水彩。' })).toBeVisible();
    expect(screen.getByRole('tab', { name: '记忆' })).toHaveAccessibleDescription('关于我和相处约定 已启用 1 条');
    expect(screen.queryByRole('button', { name: '返回关于我' })).not.toBeInTheDocument();
    expect(getMemories).toHaveBeenCalledTimes(3);
    expect(getLibraryRules).toHaveBeenCalledTimes(1);
    vi.mocked(getLibraryRules).mockResolvedValue([{
      id: 'rule', content: '请先讲结果', original: '请先讲结果', enabled: true,
      source: 'library_user', conversation: null, sourceTime: 1,
    }]);
    act(() => openLibrary('constraints'));
    expect(await screen.findByRole('button', { name: '查看正文：请先讲结果' })).toBeVisible();
    expect(getLibraryRules).toHaveBeenCalledTimes(2);
    expect(getMemories).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button', { name: '相处约定' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: '全部记忆' }));
    expect(screen.getByRole('button', { name: '查看正文：我正在学习水彩。' })).toBeVisible();
    expect(screen.getByRole('button', { name: '查看正文：请先讲结果' })).toBeVisible();
    await user.type(screen.getByRole('searchbox', { name: '搜索记忆' }), '水彩');
    await user.click(screen.getByRole('tab', { name: '参考资料' }));
    await user.click(screen.getByRole('tab', { name: '记忆' }));
    expect(screen.getByRole('searchbox', { name: '搜索记忆' })).toHaveValue('水彩');
    expect(screen.queryByRole('button', { name: '查看正文：请先讲结果' })).not.toBeInTheDocument();
  });

  it('shares the catalog reads and describes the five slots with actual configuration', async () => {
    getSkillsMock.mockResolvedValue([]);
    const memory: RustMemory = {
      id: 'fact', scope: 'global', category: 'fact', content: '测试事实', importance: 5,
      source: 'user', frequency: 1, last_mentioned: null, is_permanent: false,
      embedding: null, decay_factor: 1, forget_stage: 'active', created_at: 1, updated_at: 1,
    };
    vi.mocked(getMemories).mockResolvedValue([memory, {
      ...memory, id: 'document', category: 'knowledge', source: 'knowledge',
    }]);
    const savedRule = { id: 'rule', content: '有效约定', original: '有效约定', enabled: true, source: 'library_user', conversation: null, sourceTime: 1 };
    const pausedRule = { ...savedRule, id: 'paused', content: '停用约定', enabled: false };
    vi.mocked(getLibraryRules).mockResolvedValue([savedRule, pausedRule]);
    const user = userEvent.setup();
    render(<LibraryPage />);
    expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('aria-label'))).toEqual([
      '记忆', '参考资料', '技能', '应用连接', '性格设置',
    ]);
    await waitFor(() => expect(screen.getByRole('tab', { name: '参考资料' })).toHaveAccessibleDescription('可查阅 1 份'));
    expect(screen.getByRole('tab', { name: '记忆' })).toHaveAccessibleDescription('关于我和相处约定 已启用 2 条');
    expect(getMemories).toHaveBeenCalledTimes(1);
    expect(getLibraryRules).toHaveBeenCalledTimes(1);
    expect(getMcpServers).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('tab', { name: '记忆' }));
    vi.mocked(getLibraryRules).mockResolvedValue([{ ...savedRule, enabled: false }, pausedRule]);
    await user.click(screen.getByRole('switch', { name: '启用：有效约定' }));
    expect(setLibraryRuleEnabled).toHaveBeenCalledWith(savedRule.id, false);
    await waitFor(() => expect(screen.getByRole('tab', { name: '记忆' })).toHaveAccessibleDescription('关于我和相处约定 已启用 1 条'));
    expect(screen.getByRole('tab', { name: '记忆' })).not.toHaveAttribute('data-empty');
    expect(screen.getByRole('tab', { name: '技能' })).toHaveAttribute('data-empty', 'true');
    expect(getLibraryRules).toHaveBeenCalledTimes(2);
    expect(getMemories).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('tab', { name: '应用连接' }));
    await screen.findByText('暂无应用连接');
    expect(getMcpServers).toHaveBeenCalledTimes(1);
    expect(getSkills).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('heading', { name: '技能' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '使用记录' }));
    expect(screen.getByRole('dialog', { name: '使用记录' })).toHaveTextContent('activity');
  });

  it('reads the saved persona and bounded book pages, routing changes through shared settings', async () => {
    const user = userEvent.setup();
    const original = useSettingsStore.getState().profile;
    const originalActive = useSettingsStore.getState().activeProfile;
    const stored = localStorage.getItem('angelbot_profile');
    const openSettings = vi.fn();
    window.addEventListener('open-settings', openSettings);
    try {
      const entries = Array.from({ length: 25 }, (_, index) => ({ name: '条目 ' + (index + 1), keys: ['key' + index], secondary_keys: index === 2 ? ['secondary2'] : [], selective: index === 2, content: '合成条目内容 ' + (index + 1) + (index === 24 ? ' 尾部测试标记' : ''), enabled: index !== 1, constant: index === 0 }));
      const imported = applyTavernCard(parseTavernCard({ spec: 'chara_card_v2', spec_version: '2.0', data: { name: '资料页测试人设', description: '主助手设定', scenario: '书店打烊后，门外正在下雨。', character_book: { name: '合成世界书', entries: [...entries, { keys: ['/正则规则/'], content: '仅留存', use_regex: true }] } } }));
      const activeProfile = { ...original, ...imported };
      useSettingsStore.setState({ activeProfile, profile: { ...activeProfile, name: '未保存的名字' } });
      render(<LibraryPage />);
      await user.click(screen.getByRole('tab', { name: /^性格设置/ }));
      expect(screen.queryByText('未保存的名字')).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { name: '资料页测试人设' })).toBeVisible();
      expect(screen.queryByText('主助手设定')).not.toBeInTheDocument();
      await user.click(within(screen.getByRole('article', { name: '资料页测试人设' })).getByRole('button', { name: '预览' }));
      expect(screen.getByText('角色底色').nextElementSibling).toHaveTextContent('主助手设定');
      expect(screen.queryByText('书店打烊后，门外正在下雨。')).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '人设补充与世界书' }));
      expect(screen.getByText('可摘录条目中的文字，保存为对话背景。')).toBeVisible();
      const list = screen.getByLabelText('世界书条目列表');
      expect(within(list).getAllByRole('button')).toHaveLength(20);
      expect(screen.getByRole('article', { name: '世界书条目详情' })).toHaveTextContent(entries[0].content);
      await user.click(screen.getByRole('button', { name: '下一页' }));
      expect(within(list).getAllByRole('button')).toHaveLength(6);
      await user.type(screen.getByRole('searchbox', { name: '搜索世界书条目' }), '尾部测试标记');
      expect(within(list).getAllByRole('button')).toHaveLength(1);
      const entry = screen.getByRole('article', { name: '世界书条目详情' });
      expect(entry).toHaveTextContent('character_book.entries.24');
      await user.click(within(entry).getByRole('button', { name: '编辑摘录' }));
      const excerpt = within(entry).getByRole('textbox', { name: '摘录' });
      expect(excerpt).toHaveValue(entries[24].content);
      expect(excerpt).toHaveFocus();
      fireEvent.change(excerpt, { target: { value: '超'.repeat(4096) } });
      expect(within(entry).getByRole('button', { name: '加入人设草稿' })).toBeDisabled();
      expect(excerpt).toHaveAccessibleDescription(/超出人设补充上限/);
      await user.click(within(entry).getByRole('button', { name: '取消摘录' }));
      const originalText = within(entry).getByText(entries[24].content).firstChild!;
      const selectedText = '尾部测试标记';
      const range = document.createRange();
      range.setStart(originalText, entries[24].content.length - selectedText.length);
      range.setEnd(originalText, entries[24].content.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      expect(selection.toString()).toBe(selectedText);
      const editExcerpt = within(entry).getByRole('button', { name: '编辑摘录' });
      fireEvent.pointerDown(editExcerpt);
      selection.removeAllRanges();
      fireEvent.click(editExcerpt, { detail: 1 });
      expect(within(entry).getByRole('textbox', { name: '摘录' })).toHaveValue(selectedText);
      await user.click(within(entry).getByRole('button', { name: '加入人设草稿' }));
      expect(screen.getByRole('textbox', { name: '人设补充草稿' })).toHaveValue('条目 25：\n尾部测试标记');
      expect(screen.getByText(/未保存 · 剩余/)).toBeVisible();
      expect(useSettingsStore.getState().activeProfile.personaNotes).toBe('');
      expect(localStorage.getItem('angelbot_profile')).toBe(stored);
      await user.click(screen.getByRole('button', { name: '前往性格设置保存' }));
      expect(openSettings.mock.calls[0][0].detail).toBe('personality');
      expect(useSettingsStore.getState().profile.name).toBe('未保存的名字');
      act(() => { useSettingsStore.getState().persistProfile(); useSettingsStore.getState().loadProfile(); });
      await user.click(screen.getByRole('button', { name: '预览' }));
      await user.click(screen.getByRole('button', { name: '人设补充与世界书' }));
      expect(screen.getByText(/当前生效 · 剩余/)).toBeVisible();
      expect(useSettingsStore.getState().activeProfile.personaNotes).toBe('条目 25：\n尾部测试标记');
    } finally {
      window.removeEventListener('open-settings', openSettings);
      act(() => useSettingsStore.setState({ profile: original, activeProfile: originalActive }));
      if (stored === null) localStorage.removeItem('angelbot_profile'); else localStorage.setItem('angelbot_profile', stored);
    }
  });

  it.each([
    { bio: '', interactionHabits: '先听我说。' },
    { bio: '先听我说。', interactionHabits: undefined },
  ])('shows saved interaction habits in the persona summary (%j)', async fields => {
    const original = useSettingsStore.getState();
    const activeProfile = { ...original.activeProfile, characterCard: undefined, ...fields };
    useSettingsStore.setState({ activeProfile, profile: { ...activeProfile, interactionHabits: '未保存的习惯' } });
    const user = userEvent.setup();
    try {
      render(<LibraryPage />);
      await user.click(screen.getByRole('tab', { name: /^性格设置/ }));
      await user.click(screen.getByRole('button', { name: '预览' }));
      expect(screen.getByText('相处习惯').nextElementSibling).toHaveTextContent('先听我说。');
      expect(screen.queryByText('未保存的习惯')).not.toBeInTheDocument();
    } finally {
      act(() => useSettingsStore.setState({ profile: original.profile, activeProfile: original.activeProfile }));
    }
  });
});
