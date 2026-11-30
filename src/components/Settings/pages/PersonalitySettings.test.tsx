import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PersonalitySettings } from './PersonalitySettings';
import { usePreferencesStore } from '$stores/preferences';
import { useSettingsStore } from '$stores/settings';
import { defaultTraits } from '$lib/presets';
import { exportTavernCard } from '$lib/tavern-card';
import { draftPersonalityCard, previewPersonalityCard } from '$lib/commands/settings';
import {
  acceptEvolutionProposal,
  dismissLearnedPreference,
  getEvolutionProposals,
  getMemories,
  getLearnedPreferences,
  initializeMemoryControls,
  rejectEvolutionProposal,
  saveMemoryControls,
} from '$lib/commands/memory';

vi.mock('$lib/commands/memory', () => ({
  acceptEvolutionProposal: vi.fn(),
  getEvolutionProposals: vi.fn(),
  getMemories: vi.fn(),
  getLearnedPreferences: vi.fn(),
  dismissLearnedPreference: vi.fn(),
  initializeMemoryControls: vi.fn(),
  rejectEvolutionProposal: vi.fn(),
  saveMemoryControls: vi.fn(),
  setMemoryPermanent: vi.fn(),
}));

vi.mock('$lib/commands/settings', async importOriginal => ({
  ...await importOriginal<typeof import('$lib/commands/settings')>(),
  draftPersonalityCard: vi.fn(),
  previewPersonalityCard: vi.fn(),
}));

const defaultPreferences = {
  communication: {
    preferredTone: [],
    dislikedWords: [],
    petPeeves: [],
  },
  habits: {
    greetingStyle: '',
    responseLength: 'medium' as const,
    responseLanguage: 'auto' as const,
  },
  topics: {
    interests: [],
    avoidTopics: [],
  },
  learnedAt: 1,
  evolutionEnabled: true,
};
const characterCard = {
  specVersion: '2.0', personality: '耐心', mesExample: '',
  systemPrompt: '已有的角色设定', postHistoryInstructions: '',
  alternateGreetings: [], creatorNotes: '', creator: '', tags: [],
  rawData: { character_book: { name: '随卡参考', entries: [{ keys: ['书店'], content: '角色经常去的书店。', enabled: true }] } },
};

describe('PersonalitySettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(draftPersonalityCard).mockReset();
    vi.mocked(previewPersonalityCard).mockReset();
    localStorage.clear();
    useSettingsStore.getState().loadProfile();
    usePreferencesStore.setState({ preferences: defaultPreferences });
    vi.mocked(initializeMemoryControls).mockImplementation(async (legacy) => legacy);
    vi.mocked(saveMemoryControls).mockImplementation(async (update) => {
      const { habits, evolutionEnabled } = usePreferencesStore.getState().preferences;
      return { useLongTermMemory: habits.useLongTermMemory ?? true, evolutionEnabled, ...update };
    });
    useSettingsStore.setState({
      profile: {
        name: 'AngelBot',
        avatar: '',
        bio: '',
        languageStyle: 'casual',
        tone: 'friendly',
        responseFormats: ['text'],
        keywords: [],
        greeting: '',
        personality: 'balanced',
        speechBubble: 'default',
      },
    });
    vi.mocked(getMemories).mockResolvedValue([]);
    vi.mocked(getLearnedPreferences).mockResolvedValue([]);
    vi.mocked(dismissLearnedPreference).mockResolvedValue(undefined);
    vi.mocked(getEvolutionProposals).mockResolvedValue([
      {
        id: 'proposal-1',
        proposalType: 'memory',
        sessionId: null,
        category: 'preference',
        content: '用户喜欢 Rust',
        importance: 8,
        preferencesJson: null,
        summary: '学到用户喜欢 Rust',
        source: 'manual_evolution_review',
        status: 'pending',
        createdAt: 1,
        reviewedAt: null,
      },
    ]);
    vi.mocked(acceptEvolutionProposal).mockResolvedValue({
      id: 'proposal-1',
      proposalType: 'memory',
      sessionId: null,
      category: 'preference',
      content: '用户喜欢 Rust',
      importance: 8,
      preferencesJson: null,
      summary: '学到用户喜欢 Rust',
      source: 'manual_evolution_review',
      status: 'accepted',
      createdAt: 1,
      reviewedAt: 2,
    });
    vi.mocked(rejectEvolutionProposal).mockResolvedValue({
      id: 'proposal-1',
      proposalType: 'memory',
      sessionId: null,
      category: 'preference',
      content: '用户喜欢 Rust',
      importance: 8,
      preferencesJson: null,
      summary: '学到用户喜欢 Rust',
      source: 'manual_evolution_review',
      status: 'rejected',
      createdAt: 1,
      reviewedAt: 2,
    });
  });

  it('opens the current card first and preserves edits from all tabs across saving and reopening', async () => {
    const user = userEvent.setup();
    useSettingsStore.getState().updateProfile({
      bio: '原有的相处方式', greeting: '欢迎回来',
      traits: { ...defaultTraits, humor: 4 }, characterCard,
    });
    usePreferencesStore.setState({ preferences: { ...defaultPreferences, habits: { ...defaultPreferences.habits, useLongTermMemory: false } } });
    const { unmount } = render(<PersonalitySettings />);

    const everyday = screen.getByRole('tabpanel', { name: '基础人格' });
    expect(within(everyday).getByRole('heading', { name: '当前人物卡' })).toBeVisible();
    expect(within(everyday).getByLabelText('名字')).toBeVisible();
    expect(within(everyday).getByLabelText('角色底色')).toHaveValue('原有的相处方式');
    expect(screen.queryByRole('checkbox', { name: '启用偏好学习' })).not.toBeInTheDocument();
    expect(within(everyday).queryByRole('button', { name: '导入人物卡' })).not.toBeInTheDocument();
    expect(screen.queryByRole('slider')).not.toBeInTheDocument();
    expect(getLearnedPreferences).not.toHaveBeenCalled();
    expect(getEvolutionProposals).not.toHaveBeenCalled();

    expect(within(everyday).queryByLabelText('相处习惯')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '试写人物卡' })).not.toBeInTheDocument();
    await user.click(within(everyday).getByRole('button', { name: '管理学习偏好' }));
    expect(screen.getByRole('tabpanel', { name: '自主学习' })).toBeVisible();
    await user.click(screen.getByRole('tab', { name: '人物卡' }));
    await user.clear(screen.getByLabelText('相处习惯'));
    await user.type(screen.getByLabelText('相处习惯'), '自然一点，先说结论');
    await user.type(screen.getByLabelText('对话示例'), '我：你好。你：你好呀。');
    const files = within(screen.getByRole('group', { name: '人物卡文件' }));
    for (const name of ['导入人物卡', '导出人物卡', '导出配置']) expect(files.getByRole('button', { name })).toBeVisible();
    expect(screen.getByLabelText('人设补充')).toHaveValue('');
    await user.type(screen.getByLabelText('人设补充'), '喜欢星空与热茶');
    expect(usePreferencesStore.getState().preferences.habits.useLongTermMemory).toBe(false);
    expect(useSettingsStore.getState().profile.characterCard?.rawData).toEqual(characterCard.rawData);
    expect(localStorage.getItem('angelbot_profile')).toBeNull();
    expect(screen.queryByLabelText(/头像/i)).not.toBeInTheDocument();
    expect(screen.getByText('已导入人物卡')).toBeVisible();
    expect(draftPersonalityCard).not.toHaveBeenCalled();
    expect(screen.getByLabelText('原卡系统提示')).toBeVisible();
    expect(screen.getByLabelText('开场白')).toHaveValue('欢迎回来');
    expect(screen.getByRole('slider', { name: '卡点解释' })).toHaveValue('5');
    const humor = screen.getByRole('slider', { name: '幽默感' });
    expect(humor).toHaveValue('4');
    fireEvent.change(humor, { target: { value: '2' } });
    await user.click(screen.getByRole('tab', { name: '自主学习' }));
    expect(screen.getByRole('checkbox', { name: '启用偏好学习' })).toBeVisible();
    await user.click(screen.getByRole('tab', { name: '人物卡' }));
    expect(screen.getByLabelText('相处习惯')).toHaveValue('自然一点，先说结论');
    expect(screen.queryByRole('button', { name: '保存所有设置' })).not.toBeInTheDocument();

    act(() => useSettingsStore.getState().persistProfile());
    unmount();
    act(() => useSettingsStore.getState().loadProfile());
    render(<PersonalitySettings />);
    await user.click(screen.getByRole('tab', { name: '人物卡' }));
    expect(screen.getByLabelText('相处习惯')).toHaveValue('自然一点，先说结论');
    expect(screen.getByLabelText('对话示例')).toHaveValue('我：你好。你：你好呀。');
    expect(useSettingsStore.getState().profile).toMatchObject({
      traits: { ...defaultTraits, humor: 2 }, greeting: '欢迎回来', personaNotes: '喜欢星空与热茶',
    });
    expect(screen.getByLabelText('人设补充')).toHaveValue('喜欢星空与热茶');
    expect(screen.getByRole('slider', { name: '幽默感' })).toHaveValue('2');
  });

  it('supports roving focus, arrow keys and Tab into the selected panel', async () => {
    const user = userEvent.setup();
    const { container } = render(<div className="settings-page-body"><PersonalitySettings /></div>);
    const settingsBody = container.firstElementChild!;
    const tabs = within(screen.getByRole('tablist', { name: '性格设置分类' }));
    const daily = tabs.getByRole('tab', { name: '基础人格' });
    const card = tabs.getByRole('tab', { name: '人物卡' });
    const learning = tabs.getByRole('tab', { name: '自主学习' });
    expect(daily).toHaveAttribute('tabindex', '0');
    expect(card).toHaveAttribute('tabindex', '-1');
    await user.tab();
    expect(daily).toHaveFocus();
    settingsBody.scrollTop = 340;
    await user.keyboard('{ArrowLeft}');
    expect(learning).toHaveFocus();
    expect(settingsBody.scrollTop).toBe(0);
    expect(learning).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Home}{ArrowRight}');
    expect(card).toHaveFocus();
    const panel = screen.getByRole('tabpanel', { name: '人物卡' });
    expect(card).toHaveAttribute('aria-controls', panel.id);
    await user.tab();
    expect(panel).toHaveFocus();
    await user.tab({ shift: true });
    await user.keyboard('{End}');
    expect(learning).toHaveFocus();
    expect(screen.queryByRole('tabpanel', { name: '基础人格' })).not.toBeInTheDocument();
  });

  it('talks to the active model, tests checked changes, and only adopts them into the draft', async () => {
    const user = userEvent.setup();
    useSettingsStore.getState().updateProfile({
      name: '星汐', bio: '喜欢先听我说。', interactionHabits: '日常聊短一点。', characterCard,
      traits: { ...defaultTraits, humor: 3 },
    });
    act(() => useSettingsStore.getState().persistProfile());
    const saved = useSettingsStore.getState().activeProfile;
    vi.mocked(draftPersonalityCard)
      .mockRejectedValueOnce('当前模型暂时不可用')
      .mockResolvedValueOnce({ reply: '我会先顺着你的话聊。', proposal: {
        roleBackground: '像老朋友一样自如。', interactionHabits: '我只随口抱怨时，先接一句。',
      } })
      .mockResolvedValueOnce({ reply: '好，留点余地给你。', proposal: {
        interactionHabits: '我只随口抱怨时，先接一句。', dialogueExamples: '我：先不想说。你：好。',
      } });
    vi.mocked(previewPersonalityCard).mockResolvedValue({ reply: '那就先歇会儿。' });
    render(<PersonalitySettings />);
    await user.click(screen.getByRole('tab', { name: '人物卡' }));
    const launch = screen.getByRole('button', { name: '试写人物卡' });
    await user.click(launch);
    const dialog = within(screen.getByRole('dialog', { name: '试写人物卡' }));
    const input = dialog.getByLabelText('想怎样调整这张卡？');
    await waitFor(() => expect(input).toHaveFocus());
    await user.type(input, '我说累了不用给建议。');
    await user.click(dialog.getByRole('button', { name: '发送' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('当前模型暂时不可用');
    expect(input).toHaveValue('我说累了不用给建议。');
    expect(useSettingsStore.getState().profile).toBe(saved);

    await user.click(dialog.getByRole('button', { name: '发送' }));
    expect(await dialog.findByRole('log')).toHaveTextContent('我会先顺着你的话聊。');
    expect(draftPersonalityCard).toHaveBeenLastCalledWith({
      currentCard: expect.objectContaining({ name: '星汐', interactionHabits: '日常聊短一点。', traits: { ...defaultTraits, humor: 3 } }),
      messages: [{ role: 'user', content: '我说累了不用给建议。' }],
    });
    expect(dialog.getByRole('button', { name: '采纳所选' })).toBeDisabled();
    await user.click(dialog.getByRole('checkbox', { name: /相处习惯/ }));
    await user.click(dialog.getByRole('button', { name: '试聊' }));
    expect(await dialog.findByRole('status')).toHaveTextContent('那就先歇会儿。');
    expect(previewPersonalityCard).toHaveBeenCalledWith({
      currentCard: expect.objectContaining({ roleBackground: expect.stringContaining('喜欢先听我说。'), interactionHabits: '我只随口抱怨时，先接一句。' }),
      message: '今天有点累，想先歇一会儿。',
    });
    await user.type(input, '也不用每次都一样。');
    await user.click(dialog.getByRole('button', { name: '发送' }));
    expect(await dialog.findByText('好，留点余地给你。')).toBeVisible();
    expect(dialog.getByRole('checkbox', { name: /相处习惯/ })).toBeChecked();
    expect(dialog.queryByRole('checkbox', { name: /角色底色/ })).not.toBeInTheDocument();
    expect(dialog.getByRole('checkbox', { name: /对话示例/ })).not.toBeChecked();
    expect(draftPersonalityCard).toHaveBeenLastCalledWith({
      currentCard: expect.objectContaining({ roleBackground: expect.stringContaining('喜欢先听我说。'), interactionHabits: '日常聊短一点。' }),
      pendingProposal: { roleBackground: '像老朋友一样自如。', interactionHabits: '我只随口抱怨时，先接一句。' },
      messages: [
        { role: 'user', content: '我说累了不用给建议。' },
        { role: 'assistant', content: '我会先顺着你的话聊。' },
        { role: 'user', content: '也不用每次都一样。' },
      ],
    });
    await user.click(dialog.getByRole('button', { name: '采纳所选' }));
    expect(launch).toHaveFocus();
    expect(screen.getByLabelText('相处习惯')).toHaveValue('我只随口抱怨时，先接一句。');
    await user.click(screen.getByRole('tab', { name: '基础人格' }));
    expect(screen.getByLabelText('角色底色')).toHaveValue('喜欢先听我说。');
    expect(screen.getByText('未保存')).toBeVisible();
    expect(useSettingsStore.getState().activeProfile).toBe(saved);
    expect(JSON.parse(localStorage.getItem('angelbot_profile')!)).toEqual(saved);
    act(() => useSettingsStore.getState().persistProfile());
    expect(screen.getByText('已保存')).toBeVisible();
  });

  it.each([undefined, {}])('clears rewritten or withdrawn suggestions and their earlier trial (%j)', async withdrawn => {
    const user = userEvent.setup();
    const original = useSettingsStore.getState().profile;
    vi.mocked(draftPersonalityCard)
      .mockResolvedValueOnce({ reply: '先试一下。', proposal: { interactionHabits: '先接一句。' } })
      .mockResolvedValueOnce({ reply: '改成短一点。', proposal: { interactionHabits: '简单问候。' } })
      .mockResolvedValueOnce({ reply: '好，先保持原样。', proposal: withdrawn });
    vi.mocked(previewPersonalityCard).mockResolvedValue({ reply: '试聊内容。' });
    render(<PersonalitySettings />);
    await user.click(screen.getByRole('tab', { name: '人物卡' }));
    await user.click(screen.getByRole('button', { name: '试写人物卡' }));
    const dialog = within(screen.getByRole('dialog', { name: '试写人物卡' }));
    const send = async (message: string) => {
      await user.type(dialog.getByLabelText('想怎样调整这张卡？'), message);
      await user.click(dialog.getByRole('button', { name: '发送' }));
    };
    const trySuggestion = async () => {
      await user.click(dialog.getByRole('checkbox', { name: /相处习惯/ }));
      await user.click(dialog.getByRole('button', { name: '试聊' }));
      expect(await dialog.findByRole('status')).toHaveTextContent('试聊内容。');
    };

    await send('试试聊得自然点。');
    expect(await dialog.findByText('先接一句。')).toBeVisible();
    await trySuggestion();
    await send('改短一点。');
    expect(await dialog.findByText('简单问候。')).toBeVisible();
    expect(dialog.getByRole('checkbox', { name: /相处习惯/ })).not.toBeChecked();
    expect(dialog.queryByRole('status')).not.toBeInTheDocument();
    await trySuggestion();
    await send('这些都先不要。');
    expect(await dialog.findByText('好，先保持原样。')).toBeVisible();
    expect(dialog.queryByRole('group', { name: '拟写条目' })).not.toBeInTheDocument();
    expect(dialog.queryByRole('status')).not.toBeInTheDocument();
    expect(dialog.getByRole('button', { name: '采纳所选' })).toBeDisabled();
    expect(useSettingsStore.getState().profile).toBe(original);
  });

  it('keeps the draft when importing fails, is retried, or is cancelled during a read', async () => {
    const user = userEvent.setup();
    const draftAvatar = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
    useSettingsStore.getState().updateProfile({ name: '星汐', avatar: draftAvatar, characterCard });
    const before = useSettingsStore.getState().profile;
    const { container } = render(<PersonalitySettings />);
    await user.click(screen.getByRole('tab', { name: '人物卡' }));
    expect(within(screen.getByRole('tabpanel', { name: '人物卡' })).getByAltText('')).toHaveAttribute('src', draftAvatar);
    const launch = screen.getByRole('button', { name: '导入人物卡' });
    await user.click(launch);
    const picker = container.querySelector('input[type="file"]')!;
    expect(screen.queryByRole('dialog')).toBeNull();
    const bad = new File([], 'broken.json');
    Object.assign(bad, { text: async () => '{' });
    fireEvent.change(picker, { target: { files: [bad] } });
    const dialog = within(await screen.findByRole('dialog', { name: '导入人物卡' }));
    await waitFor(() => expect(dialog.getByRole('status')).not.toHaveTextContent('正在读取'));
    expect(dialog.queryByRole('button', { name: '应用到草稿' })).toBeNull();
    await user.click(dialog.getByRole('button', { name: '重选文件' }));
    let finish!: (value: string) => void;
    const slow = new File([], 'slow.json');
    Object.assign(slow, { text: () => new Promise<string>(resolve => { finish = resolve; }) });
    fireEvent.change(picker, { target: { files: [slow] } });
    await user.keyboard('{Escape}');
    await act(async () => finish(JSON.stringify({ profile: { name: '旧文件' } })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(launch).toHaveFocus();
    expect(useSettingsStore.getState().profile).toBe(before);
  });

  it('ignores a model result returned after the dialog closes', async () => {
    const user = userEvent.setup();
    let finish!: (result: Awaited<ReturnType<typeof draftPersonalityCard>>) => void;
    vi.mocked(draftPersonalityCard).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const before = useSettingsStore.getState().profile;
    render(<PersonalitySettings />);
    await user.click(screen.getByRole('tab', { name: '人物卡' }));
    const launch = screen.getByRole('button', { name: '试写人物卡' });
    await user.click(launch);
    await user.type(screen.getByLabelText('想怎样调整这张卡？'), '迟到的回答。');
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(draftPersonalityCard).toHaveBeenCalledTimes(1);
    await user.keyboard('{Escape}');
    expect(launch).toHaveFocus();
    await user.click(launch);
    await act(async () => finish({ reply: '旧回复', proposal: { dialogueExamples: '旧的拟写' } }));
    expect(screen.queryByRole('log')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '采纳所选' })).toBeDisabled();
    expect(useSettingsStore.getState().profile).toBe(before);
  });

  it('imports existing profile traits into the shared draft without saving behind the user’s back', async () => {
    const user = userEvent.setup();
    let picker: HTMLInputElement | undefined;
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      picker = this;
    });
    try {
      useSettingsStore.getState().updateProfile({
        bio: '尚未保存的相处方式', interactionHabits: '旧习惯', dialogueExamples: '旧示例',
        characterCard, personaNotes: '旧卡补充',
      });
      const before = useSettingsStore.getState().profile;
      render(<PersonalitySettings />);
      await user.click(screen.getByRole('tab', { name: '人物卡' }));
      await user.click(screen.getByRole('button', { name: '导入人物卡' }));
      const imported = {
        profile: { name: '原来的助手', bio: '旧配置的相处方式', greeting: '欢迎回来' },
        traits: { ...defaultTraits, tone: -3, humor: 4 },
      };
      const file = new File([], 'angelbot-persona.json', { type: 'application/json' });
      Object.assign(file, { text: async () => JSON.stringify(imported) });
      if (!picker) throw new Error('Expected the existing file picker to open');
      fireEvent.change(picker, { target: { files: [file] } });
      const preview = await screen.findByRole('region', { name: '导入预览' });
      expect(within(preview).getByRole('heading', { name: imported.profile.name })).toBeVisible();
      expect(preview).toHaveTextContent('应用配置会移除原人物卡');
      expect(useSettingsStore.getState().profile).toBe(before);
      await user.click(screen.getByRole('button', { name: '应用到草稿' }));
      expect(screen.getByText(/已应用到草稿/)).toHaveAttribute('role', 'status');
      await user.click(screen.getByRole('tab', { name: '基础人格' }));
      expect(screen.getByLabelText('名字')).toHaveValue(imported.profile.name);
      await user.click(screen.getByRole('tab', { name: '人物卡' }));
      expect(screen.getByLabelText('相处习惯')).toHaveValue(imported.profile.bio);
      expect(screen.getByLabelText('对话示例')).toHaveValue('');
      expect(useSettingsStore.getState().profile.traits).toEqual(imported.traits);
      expect(useSettingsStore.getState().profile.characterCard).toBeUndefined();
      expect(useSettingsStore.getState().profile.personaNotes).toBe('');
      expect(localStorage.getItem('angelbot_profile')).toBeNull();
      act(() => useSettingsStore.getState().persistProfile());
      expect(JSON.parse(localStorage.getItem('angelbot_profile')!).traits).toEqual(imported.traits);
      expect(JSON.parse(localStorage.getItem('angelbot_profile')!)).not.toHaveProperty('characterCard');
      act(() => useSettingsStore.getState().loadProfile());
      expect(useSettingsStore.getState().profile).toMatchObject({ name: imported.profile.name, traits: imported.traits });
      expect(useSettingsStore.getState().profile.characterCard).toBeUndefined();
      expect(useSettingsStore.getState().profile.personaNotes).toBe('');
    } finally {
      click.mockRestore();
    }
  });

  it('previews a V3 text card, cancels without changing drafts, and explicitly applies before saving', async () => {
    const user = userEvent.setup();
    let picker: HTMLInputElement | undefined;
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) { picker = this; });
    try {
      useSettingsStore.getState().updateProfile({ bio: '已有的未保存草稿', traits: { ...defaultTraits, humor: 2 } });
      const before = useSettingsStore.getState().profile;
      render(<PersonalitySettings />);
      await user.click(screen.getByRole('tab', { name: '人物卡' }));
      const data = {
        name: '星汐', description: '自然陪伴，先听我说', personality: '安静耐心',
        scenario: '{{char}}与{{user}}在图书馆。', first_mes: '欢迎回来，{{user}}。',
        system_prompt: 'CARDSYS_ONLY_ARCHIVE', post_history_instructions: 'CARDPOST_ONLY_ARCHIVE',
        mes_example: '<START>\n{{char}}: 你好', alternate_greetings: ['你好呀'],
        character_book: { entries: [
          { keys: ['地图'], content: '世界书条目' },
          { name: '另一条', content: '未选的世界书背景' },
        ] }, extensions: { sample: '保留原文' },
      };
      const file = new File([], 'xingxi.json', { type: 'application/json' });
      Object.assign(file, { text: async () => JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data }) });
      const choose = async () => {
        await user.click(screen.getByRole('button', { name: '导入人物卡' }));
        if (!picker) throw new Error('Expected the existing file picker to open');
        fireEvent.change(picker, { target: { files: [file] } });
        return screen.findByRole('region', { name: '导入预览' });
      };
      let preview = await choose();
      expect(within(preview).getByRole('heading', { name: '星汐' })).toBeVisible();
      for (const text of [data.description, data.mes_example, data.personality]) {
        expect(within(preview).getByText(text, { selector: 'dd', normalizer: value => value })).toBeVisible();
      }
      expect(within(preview).queryByText(data.scenario)).not.toBeInTheDocument();
      expect(preview).toHaveTextContent('保存后作为对话背景，不执行世界书规则或写入个人记忆');
      expect(within(preview).getByLabelText('预览人设补充')).toHaveValue('');
      const chooser = within(preview).getByRole('button', { name: /从随卡世界书挑选内容/ });
      await waitFor(() => expect(preview).toHaveFocus());
      chooser.focus();
      await user.keyboard('{Enter}');
      let book = within(await screen.findByRole('dialog', { name: '从随卡世界书挑选内容' }));
      await waitFor(() => expect(book.getByRole('searchbox')).toHaveFocus());
      await user.keyboard('{Escape}');
      expect(chooser).toHaveFocus();
      await user.click(chooser);
      book = within(await screen.findByRole('dialog', { name: '从随卡世界书挑选内容' }));
      const original = () => book.getByRole('region', { name: '世界书原文' });
      expect(original()).toHaveTextContent('世界书条目');
      await user.click(book.getByRole('button', { name: '查看原文：另一条' }));
      expect(original()).toHaveTextContent('未选的世界书背景');
      expect(book.getByRole('checkbox', { name: '另一条' })).not.toBeChecked();
      await user.click(book.getByRole('checkbox', { name: '条目 1' }));
      await user.type(book.getByRole('searchbox'), '未选的世界书背景');
      expect(book.queryByRole('checkbox', { name: '条目 1' })).not.toBeInTheDocument();
      expect(book.getByRole('status')).toHaveTextContent('匹配 1 条 · 已选 1 条');
      await user.click(book.getByRole('button', { name: '将所选文字加入人设补充' }));
      expect(chooser).toHaveFocus();
      expect(within(preview).getByLabelText('预览人设补充')).toHaveValue('条目 1：\n世界书条目');
      expect(useSettingsStore.getState().profile).toBe(before);
      expect(localStorage.getItem('angelbot_profile')).toBeNull();
      await user.click(screen.getByRole('button', { name: '取消' }));
      expect(screen.getByRole('button', { name: '导入人物卡' })).toHaveFocus();
      expect(screen.queryByRole('region', { name: '导入预览' })).not.toBeInTheDocument();
      expect(useSettingsStore.getState().profile).toBe(before);

      preview = await choose();
      expect(within(preview).getByLabelText('预览人设补充')).toHaveValue('');
      await user.type(within(preview).getByLabelText('预览人设补充'), '只保留我编辑的角色背景');
      await user.click(screen.getByRole('button', { name: '应用到草稿' }));
      expect(localStorage.getItem('angelbot_profile')).toBeNull();
      expect(useSettingsStore.getState().profile).toMatchObject({
        name: data.name, bio: data.description, greeting: data.first_mes, traits: before.traits, personaNotes: '只保留我编辑的角色背景',
        characterCard: { specVersion: '3.0', personality: data.personality, systemPrompt: data.system_prompt, postHistoryInstructions: data.post_history_instructions, mesExample: data.mes_example, alternateGreetings: data.alternate_greetings },
      });
      act(() => useSettingsStore.getState().persistProfile());
      act(() => useSettingsStore.getState().loadProfile());
      expect(screen.queryByRole('textbox', { name: '场景' })).not.toBeInTheDocument();
      expect(localStorage.getItem('angelbot_profile')).not.toContain(data.scenario);
      expect(exportTavernCard(useSettingsStore.getState().activeProfile)).toMatchObject({ data: { scenario: '' } });
      expect(useSettingsStore.getState().profile.characterCard?.rawData).toMatchObject({ character_book: data.character_book, extensions: data.extensions });
      expect(useSettingsStore.getState().profile.characterCard?.rawData).not.toHaveProperty('personaNotes');
      expect(useSettingsStore.getState().profile.personaNotes).toBe('只保留我编辑的角色背景');
      expect(draftPersonalityCard).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
    }
  });

  it('shows pending proposals and accepts edited memory proposals', async () => {
    render(<PersonalitySettings />);

    await userEvent.click(screen.getByRole('tab', { name: '自主学习' }));

    expect(screen.getByText(/使用当前模型额度/)).toBeInTheDocument();
    expect(screen.queryByText('当前设定的偏好')).not.toBeInTheDocument();
    expect(screen.queryByText('我学到的关于你')).not.toBeInTheDocument();
    expect(await screen.findByText('待确认的建议')).toBeInTheDocument();
    const contentInput = await screen.findByDisplayValue('用户喜欢 Rust');
    await userEvent.clear(contentInput);
    expect(screen.getByRole('button', { name: '加入长期记忆' })).toBeDisabled();
    await userEvent.type(contentInput, '用户非常喜欢 Rust');
    await userEvent.click(screen.getByLabelText('永久保留'));
    await userEvent.click(screen.getByRole('button', { name: '加入长期记忆' }));

    await waitFor(() => {
      expect(acceptEvolutionProposal).toHaveBeenCalledWith({
        id: 'proposal-1',
        content: '用户非常喜欢 Rust',
        importance: 8,
        permanent: true,
      });
    });
  });

  it('keeps learning status aligned with both switches without changing the saved choice or hiding owner controls', async () => {
    const user = userEvent.setup();
    const habit = { id: 'ready-habit', content: '喜欢先说结论', ready: true, updatedAt: 1 };
    vi.mocked(getLearnedPreferences).mockResolvedValue([
      habit,
      { id: 'pending-habit', content: '喜欢简短问候', ready: false, updatedAt: 2 },
    ]);
    vi.mocked(getEvolutionProposals).mockResolvedValue([]);
    render(<PersonalitySettings />);
    await user.click(screen.getByRole('tab', { name: '自主学习' }));
    expect(await screen.findByText('可作为回应参考')).toBeInTheDocument();
    expect(screen.getByText('还在了解')).toBeInTheDocument();

    const setMemory = (enabled: boolean) => act(() => usePreferencesStore.setState((state) => ({
      preferences: { ...state.preferences, habits: { ...state.preferences.habits, useLongTermMemory: enabled } },
    })));
    const learning = screen.getByRole('checkbox', { name: '启用偏好学习' });
    setMemory(false);
    expect(learning).toBeChecked();
    expect(learning).toBeEnabled();
    expect(screen.getByText(/长期记忆已关闭，偏好学习暂停/)).toBeInTheDocument();
    expect(screen.getAllByText('已暂停沿用')).toHaveLength(2);
    expect(screen.queryByText('可作为回应参考')).not.toBeInTheDocument();

    await user.click(learning);
    await waitFor(() => expect(learning).not.toBeChecked());
    expect(saveMemoryControls).toHaveBeenLastCalledWith({ evolutionEnabled: false });
    expect(screen.getByText(/偏好学习已关闭/)).toBeInTheDocument();
    setMemory(true);
    expect(learning).not.toBeChecked();
    expect(screen.getAllByText('已暂停沿用')).toHaveLength(2);
    await user.click(learning);
    expect(await screen.findByText('可作为回应参考')).toBeInTheDocument();
    expect(saveMemoryControls).toHaveBeenLastCalledWith({ evolutionEnabled: true });
    expect(screen.getByText('还在了解')).toBeInTheDocument();
    expect(screen.getByText(/使用当前模型额度/)).toBeInTheDocument();
    expect(getLearnedPreferences).toHaveBeenCalledTimes(1);

    setMemory(false);
    await user.click(screen.getByRole('button', { name: `不再沿用：${habit.content}` }));
    await waitFor(() => expect(dismissLearnedPreference).toHaveBeenCalledWith(habit.id));
    expect(screen.queryByText(habit.content)).not.toBeInTheDocument();
    expect(screen.getByText('喜欢简短问候')).toBeInTheDocument();
    expect(screen.getByText('已暂停沿用')).toBeInTheDocument();
  });

  it('rejects pending proposals', async () => {
    render(<PersonalitySettings />);

    await userEvent.click(screen.getByRole('tab', { name: '自主学习' }));
    await screen.findByDisplayValue('用户喜欢 Rust');
    await userEvent.click(screen.getByRole('button', { name: '忽略' }));

    await waitFor(() => {
      expect(rejectEvolutionProposal).toHaveBeenCalledWith('proposal-1');
    });
  });
});
