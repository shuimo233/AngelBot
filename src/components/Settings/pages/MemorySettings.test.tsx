import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemorySettings } from './MemorySettings';
import { usePreferencesStore } from '$stores/preferences';
import {
  acceptEvolutionProposal,
  dismissLearnedPreference,
  getEvolutionProposals,
  getMemories,
  getLearnedPreferences,
  initializeMemoryControls,
  rejectEvolutionProposal,
  saveMemoryControls,
  setMemoryPermanent,
  type RustMemory,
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

describe('MemorySettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    usePreferencesStore.setState({ preferences: defaultPreferences, memoryControlsBusy: false, memoryControlsError: null });
    vi.mocked(initializeMemoryControls).mockImplementation(async (legacy) => legacy);
    vi.mocked(saveMemoryControls).mockImplementation(async (update) => {
      const { habits, evolutionEnabled } = usePreferencesStore.getState().preferences;
      return { useLongTermMemory: habits.useLongTermMemory ?? true, evolutionEnabled, ...update };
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

  it('keeps the saved learning choice while toggling or failing to sync long-term memory', async () => {
    const user = userEvent.setup();
    render(<MemorySettings onOpenLibrary={vi.fn()} />);
    const enabled = screen.getByLabelText('使用长期记忆');
    const learning = screen.getByLabelText('启用偏好学习');
    await user.click(enabled);
    await waitFor(() => expect(enabled).not.toBeChecked());
    expect(learning).toBeChecked();
    expect(saveMemoryControls).toHaveBeenLastCalledWith({ useLongTermMemory: false });
    expect(screen.getByText(/长期记忆已关闭，偏好学习暂停/)).toBeInTheDocument();

    vi.mocked(saveMemoryControls).mockRejectedValueOnce(new Error('写入失败'));
    await user.click(enabled);
    expect(await screen.findByRole('alert')).toHaveTextContent('写入失败');
    expect(enabled).not.toBeChecked();
    expect(learning).toBeChecked();
    await user.click(enabled);
    await waitFor(() => expect(enabled).toBeChecked());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText(/使用当前模型额度/)).toBeVisible();
  });

  it('links directly to each library category and loads personal records only on demand', async () => {
    const user = userEvent.setup();
    const onOpenLibrary = vi.fn();
    render(<MemorySettings onOpenLibrary={onOpenLibrary} />);
    await user.click(screen.getByRole('button', { name: '关于我' }));
    await user.click(screen.getByRole('button', { name: '约定' }));
    expect(onOpenLibrary.mock.calls).toEqual([['facts'], ['constraints']]);
    expect(getLearnedPreferences).not.toHaveBeenCalled();
    expect(getMemories).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '学习记录' }));
    await waitFor(() => expect(screen.getByRole('searchbox', { name: '搜索全部习惯' })).toHaveFocus());
    await user.click(screen.getByRole('button', { name: '关闭学习记录' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('retains manual topics without showing an unusable pin for topics with no record', async () => {
    const user = userEvent.setup();
    render(<MemorySettings onOpenLibrary={vi.fn()} />);
    await user.type(screen.getByLabelText('感兴趣的话题'), '自然摄影{Enter}');
    await user.type(screen.getByLabelText('想避免的话题'), '太空探险');
    await user.click(screen.getByLabelText('添加想避免的话题'));
    expect(usePreferencesStore.getState().preferences.topics).toEqual({ interests: ['自然摄影'], avoidTopics: ['太空探险'] });
    expect(screen.queryByRole('button', { name: '永久保留：自然摄影' })).not.toBeInTheDocument();
    await user.click(screen.getByLabelText('移除感兴趣的话题：自然摄影'));
    expect(usePreferencesStore.getState().preferences.topics.interests).toEqual([]);
  });

  it('only pins the matching category and reports a failed pin without changing state', async () => {
    const user = userEvent.setup();
    vi.mocked(getMemories).mockResolvedValue([
      { id: 'task', category: 'personality', content: '绘画', is_permanent: true },
      { id: 'interest', category: 'preference', content: '绘画', is_permanent: false },
    ] as RustMemory[]);
    vi.mocked(setMemoryPermanent).mockRejectedValueOnce(new Error('记忆被锁定'));
    render(<MemorySettings onOpenLibrary={vi.fn()} />);
    await user.type(screen.getByLabelText('感兴趣的话题'), '绘画{Enter}');
    const pin = await screen.findByRole('button', { name: '永久保留：绘画' });
    await user.click(pin);
    expect(await screen.findByRole('alert')).toHaveTextContent('未能修改保留状态');
    expect(setMemoryPermanent).toHaveBeenCalledWith('interest', true);
    expect(pin).toHaveAccessibleName('永久保留：绘画');
    await user.click(pin);
    expect(await screen.findByRole('button', { name: '取消永久保留：绘画' })).toBeEnabled();
  });

  it('shows pending proposals and accepts edited memory proposals', async () => {
    render(<MemorySettings onOpenLibrary={vi.fn()} />);

    expect(screen.getByText(/使用当前模型额度/)).toBeInTheDocument();
    expect(screen.queryByText('当前设定的偏好')).not.toBeInTheDocument();
    expect(screen.queryByText('我学到的关于你')).not.toBeInTheDocument();
    expect(await screen.findByText('待确认的建议')).toBeInTheDocument();
    const contentInput = await screen.findByDisplayValue('用户喜欢 Rust');
    expect(screen.getByText('偏好')).toBeVisible();
    expect(screen.queryByText('preference')).not.toBeInTheDocument();
    await userEvent.clear(contentInput);
    expect(screen.getByRole('button', { name: '加入长期记忆' })).toBeDisabled();
    await userEvent.type(contentInput, '用户非常喜欢 Rust');
    fireEvent.change(screen.getByLabelText('重要性'), { target: { value: '12' } });
    expect(screen.getByRole('button', { name: '加入长期记忆' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('重要性'), { target: { value: '8' } });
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
    render(<MemorySettings onOpenLibrary={vi.fn()} />);
    const history = screen.getByRole('button', { name: '学习记录' });
    expect(getLearnedPreferences).not.toHaveBeenCalled();
    await user.click(history);
    expect(screen.getByRole('dialog', { name: '学习记录' })).toBeVisible();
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

    await user.keyboard('{Escape}');
    await waitFor(() => expect(history).toHaveFocus());
    await user.click(learning);
    await user.click(history);
    await waitFor(() => expect(learning).not.toBeChecked());
    expect(saveMemoryControls).toHaveBeenLastCalledWith({ evolutionEnabled: false });
    expect(screen.getByText(/回复时停用学到的习惯。已有记录仍可查看或清理/)).toBeInTheDocument();
    setMemory(true);
    expect(learning).not.toBeChecked();
    expect(screen.getAllByText('已暂停沿用')).toHaveLength(2);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(history).toHaveFocus());
    await user.click(learning);
    await user.click(history);
    expect(await screen.findByText('可作为回应参考')).toBeInTheDocument();
    expect(saveMemoryControls).toHaveBeenLastCalledWith({ evolutionEnabled: true });
    expect(screen.getByText('还在了解')).toBeInTheDocument();
    expect(screen.getByText(/使用当前模型额度/)).toBeInTheDocument();
    expect(getLearnedPreferences).toHaveBeenCalledTimes(3);

    setMemory(false);
    await user.click(screen.getByRole('button', { name: `不再沿用：${habit.content}` }));
    await waitFor(() => expect(dismissLearnedPreference).toHaveBeenCalledWith(habit.id));
    expect(screen.queryByText(habit.content)).not.toBeInTheDocument();
    expect(screen.getByText('喜欢简短问候')).toBeInTheDocument();
    expect(screen.getByText('已暂停沿用')).toBeInTheDocument();
  });

  it('rejects pending proposals', async () => {
    render(<MemorySettings onOpenLibrary={vi.fn()} />);
    await screen.findByDisplayValue('用户喜欢 Rust');
    await userEvent.click(screen.getByRole('button', { name: '忽略' }));

    await waitFor(() => {
      expect(rejectEvolutionProposal).toHaveBeenCalledWith('proposal-1');
    });
  });
});
