import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { previewPersonalityCard } from '$lib/commands/settings';
import { useSettingsStore } from '$stores/settings';
import { PersonaLibraryPanel } from './PersonaLibraryPanel';

vi.mock('$lib/commands/settings', async importActual => ({
  ...await importActual<typeof import('$lib/commands/settings')>(), previewPersonalityCard: vi.fn(),
}));
const store = useSettingsStore.getState;
const storageKey = 'angelbot_profile';
beforeEach(() => {
  localStorage.setItem(storageKey, JSON.stringify({ name: '弥生', bio: '先写出初稿。' }));
  useSettingsStore.setState({ personaAlternatives: [] });
  store().loadProfile();
});
afterEach(() => {
  localStorage.removeItem(storageKey);
  act(() => store().loadProfile());
  vi.clearAllMocks();
});

it('compares the same question with each real profile, preserving both the active role and its pending settings until switched', async () => {
  const user = userEvent.setup();
  store().updateProfile({ greeting: '尚未保存的问候' });
  vi.mocked(previewPersonalityCard).mockImplementation(async req => ({ reply: req.currentCard.name === '弥生' ? '本周完成首页原型。' : '读周报的人最关注什么？' }));
  render(<PersonaLibraryPanel />);
  await user.click(screen.getByRole('button', { name: '添加性格' }));
  await user.type(screen.getByLabelText('名字'), '南星');
  await user.type(screen.getByLabelText('相处方式'), '先问问题。');
  await user.click(screen.getByRole('button', { name: '保存' }));
  expect(store().activeProfile.name).toBe('弥生');
  const row = (name: string) => within(screen.getByRole('article', { name }));
  await user.click(row('南星').getByRole('button', { name: '预览' }));
  expect(screen.getByRole('dialog')).toHaveTextContent('先问问题。');
  await user.click(screen.getByRole('button', { name: '编辑设定' }));
  fireEvent.change(screen.getByLabelText('相处方式'), { target: { value: '先问读者想解决什么问题。' } });
  await user.click(screen.getByRole('button', { name: '保存' }));
  await user.click(screen.getByRole('button', { name: '日常' }));
  expect(screen.getByLabelText('同题试答')).toHaveValue('今天有点累。还有三件事没做，能帮我理一理吗？');
  const custom = '我今天只想先决定下一步。';
  fireEvent.change(screen.getByLabelText('同题试答'), { target: { value: custom } });
  expect(previewPersonalityCard).not.toHaveBeenCalled();
  for (const name of ['弥生', '南星']) await user.click(row(name).getByRole('button', { name: '试答' }));
  const [one, two] = vi.mocked(previewPersonalityCard).mock.calls;
  expect(one[0].message).toBe(custom);
  expect(two[0].message).toBe(custom);
  expect(one[0].currentCard.interactionHabits).toBe('先写出初稿。');
  expect(two[0].currentCard.interactionHabits).toBe('先问读者想解决什么问题。');
  expect(row('南星').getByText('读周报的人最关注什么？')).toBeVisible();
  await user.click(row('南星').getByRole('button', { name: '换用' }));
  expect(store().activeProfile.name).toBe('南星');
  expect(row('南星').getByText('使用中')).toBeVisible();
  expect(row('南星').getByText('读周报的人最关注什么？')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '讨论' }));
  expect(row('南星').queryByText('读周报的人最关注什么？')).not.toBeInTheDocument();
  expect(previewPersonalityCard).toHaveBeenCalledTimes(2);
  await user.click(row('弥生').getByRole('button', { name: '换用' }));
  expect(store().profile.greeting).toBe('尚未保存的问候');
  expect(store().activeProfile.greeting).toBe('');
  await user.click(row('南星').getByRole('button', { name: '换用' }));
  act(() => store().loadProfile());
  expect(store().activeProfile.name).toBe('南星');
  expect(store().personaAlternatives.map(p => p.profile.name)).toEqual(['弥生']);
  expect(localStorage.getItem(storageKey)).not.toContain('尚未保存的问候');
});

it('keeps the previous selection when storage is full', () => {
  store().addLibraryPersona({ name: '备选' });
  const before = store();
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  try {
    expect(() => store().equipLibraryPersona(before.personaAlternatives[0].id)).toThrow('quota');
    expect(store().activeProfile).toBe(before.activeProfile);
    expect(store().personaAlternatives).toBe(before.personaAlternatives);
  } finally { write.mockRestore(); }
});

it('imports a Tavern card as a standby and retains its original worldbook through switching and reopening', async () => {
  const user = userEvent.setup();
  render(<PersonaLibraryPanel />);
  const content = JSON.stringify({ name: '书房', description: '喜欢安静地读书。', character_book: {
    name: '随卡记录', entries: [{ keys: ['书架'], content: '书桌旁放着一本诗集。' }],
  } });
  const file = new File([content], '书房.json', { type: 'application/json' });
  Object.defineProperty(file, 'text', { value: async () => content });
  await user.upload(screen.getByLabelText('导入人物卡文件'), file);
  const imported = await screen.findByRole('article', { name: '书房' });
  expect(store().activeProfile.name).toBe('弥生');
  expect(screen.queryByText('书桌旁放着一本诗集。')).not.toBeInTheDocument();
  await user.click(within(imported).getByRole('button', { name: '换用' }));
  act(() => store().loadProfile());
  await user.click(within(screen.getByRole('article', { name: '书房' })).getByRole('button', { name: '预览' }));
  await user.click(screen.getByRole('button', { name: '人设补充与世界书' }));
  expect(screen.getByRole('article', { name: '世界书条目详情' })).toHaveTextContent('书桌旁放着一本诗集。');
  expect(previewPersonalityCard).not.toHaveBeenCalled();
});
