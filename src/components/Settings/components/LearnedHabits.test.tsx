import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dismissLearnedPreference, getLearnedPreferences } from '$lib/commands/memory';
import { LearnedHabits } from './LearnedHabits';

vi.mock('$lib/commands/memory', () => ({
  getLearnedPreferences: vi.fn(),
  dismissLearnedPreference: vi.fn(),
}));

const habit = { id: 'habit-1', content: '喜欢先说结论，再按需展开', ready: true, updatedAt: 1 };

describe('LearnedHabits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getLearnedPreferences).mockResolvedValue([habit]);
    vi.mocked(dismissLearnedPreference).mockResolvedValue(undefined);
  });

  it('distinguishes a user-stated preference from a tentative observation', async () => {
    vi.mocked(getLearnedPreferences).mockResolvedValue([
      { ...habit, explicit: true, sourceCreatedAt: 1_700_000_000 },
      { ...habit, id: 'older', content: '先列三个可选项', explicit: true },
      { ...habit, id: 'tentative', content: '可能喜欢轻松的问候', ready: false, explicit: false },
    ]);
    render(<LearnedHabits enabled />);
    expect(await screen.findByText(`你在 ${new Date(1_700_000_000_000).toLocaleDateString()} 说过`)).toBeInTheDocument();
    expect(screen.getByText('已保存的偏好 · 原话未核实')).toBeInTheDocument();
    expect(screen.getByText('观察到的习惯')).toBeInTheDocument();
    expect(screen.getByText('还在了解')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `不再沿用：${habit.content}` })).toBeEnabled();
  });

  it('shows actual learned records, permits dismissal while paused, and reloads persisted state', async () => {
    const user = userEvent.setup();
    const view = render(<LearnedHabits enabled />);
    expect(await screen.findByText(habit.content)).toBeInTheDocument();
    expect(screen.getByText('可作为回应参考')).toBeInTheDocument();
    view.rerender(<LearnedHabits enabled={false} />);
    expect(screen.getByText('已暂停沿用')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: `不再沿用：${habit.content}` }));
    await waitFor(() => expect(dismissLearnedPreference).toHaveBeenCalledWith(habit.id));
    expect(await screen.findByRole('status')).toHaveTextContent('已停止');
    expect(screen.queryByText(habit.content)).not.toBeInTheDocument();
    vi.mocked(getLearnedPreferences).mockResolvedValue([]);
    view.unmount();
    const emptyView = render(<LearnedHabits enabled />);
    expect(await screen.findByText(/自然聊天就好/)).toBeInTheDocument();
    emptyView.rerender(<LearnedHabits enabled={false} />);
    expect(screen.getByText(/暂时没有可显示的习惯记录；偏好学习已暂停/)).toBeInTheDocument();
    expect(screen.queryByText(/自然聊天就好/)).not.toBeInTheDocument();
    expect(getLearnedPreferences).toHaveBeenCalledTimes(2);
  });

  it('preserves a habit on failed dismissal and permits explicit retry after load failure', async () => {
    const user = userEvent.setup();
    vi.mocked(getLearnedPreferences).mockRejectedValueOnce(new Error('unavailable'));
    render(<LearnedHabits enabled />);
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法读取');
    await user.click(screen.getByRole('button', { name: '刷新习惯' }));
    expect(await screen.findByText(habit.content)).toBeInTheDocument();
    vi.mocked(dismissLearnedPreference).mockRejectedValueOnce(new Error('write failed'));
    await user.click(screen.getByRole('button', { name: `不再沿用：${habit.content}` }));
    expect(await screen.findByRole('alert')).toHaveTextContent('未能停止沿用');
    expect(screen.getByText(habit.content)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: `不再沿用：${habit.content}` }));
    expect(await screen.findByRole('status')).toHaveTextContent('已停止');
  });

  it('searches beyond the recent list and dismisses only the chosen result', async () => {
    const user = userEvent.setup();
    const older = { ...habit, id: 'old', content: '露营装备用橘色便签' };
    const similar = { ...habit, id: 'other', content: '露营食材用蓝色便签' };
    vi.mocked(getLearnedPreferences).mockImplementation(async query =>
      query === '露营' ? [older, similar] : query ? [] : [habit]);
    render(<LearnedHabits enabled />);
    expect(await screen.findByText(habit.content)).toBeInTheDocument();
    const search = screen.getByRole('searchbox', { name: '搜索全部习惯' });
    await user.type(search, '露营');
    await user.click(await screen.findByRole('button', { name: `不再沿用：${older.content}` }));
    expect(dismissLearnedPreference).toHaveBeenCalledWith(older.id);
    expect(screen.queryByText(older.content)).not.toBeInTheDocument();
    expect(screen.getByText(similar.content)).toBeInTheDocument();
    await user.type(search, 'xyz');
    expect(await screen.findByText('没有找到匹配的习惯。')).toBeInTheDocument();
    await user.clear(search);
    expect(await screen.findByText(habit.content)).toBeInTheDocument();
  });
});
