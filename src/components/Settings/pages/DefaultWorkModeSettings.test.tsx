import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeMemoryControls, saveMemoryControls } from '$lib/commands/memory';
import { DefaultWorkModeSettings } from './DefaultWorkModeSettings';
import { usePreferencesStore } from '$stores/preferences';

vi.mock('$lib/commands/memory', () => ({
  initializeMemoryControls: vi.fn(),
  saveMemoryControls: vi.fn(),
}));

const preferences = {
  communication: { preferredTone: [], dislikedWords: [], petPeeves: [] },
  habits: {
    greetingStyle: '',
    responseLength: 'medium' as const,
    responseLanguage: 'auto' as const,
    useLongTermMemory: true,
  },
  topics: { interests: [], avoidTopics: [] },
  learnedAt: 0,
  evolutionEnabled: true,
};

describe('DefaultWorkModeSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    usePreferencesStore.setState({ preferences, runningEnterAction: 'queue' });
    vi.mocked(initializeMemoryControls).mockImplementation(async (legacy) => legacy);
    vi.mocked(saveMemoryControls).mockResolvedValue({ useLongTermMemory: false, evolutionEnabled: true });
  });

  it('persists reply defaults without changing long-term memory', async () => {
    const user = userEvent.setup();
    render(<DefaultWorkModeSettings />);

    await user.click(screen.getByRole('radio', { name: '简洁' }));
    await user.click(screen.getByRole('radio', { name: 'English' }));
    expect(screen.queryByLabelText('使用长期记忆')).not.toBeInTheDocument();

    await waitFor(() => expect(usePreferencesStore.getState().preferences.habits).toMatchObject({
      responseLength: 'short',
      responseLanguage: 'en-US',
      useLongTermMemory: true,
    }));
    expect(saveMemoryControls).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('angelbot_preferences') ?? '{}').habits).toMatchObject({
      responseLanguage: 'en-US',
    });
  });

  it('remembers the running Enter choice on reopen and defaults unknown stored values to queue', async () => {
    const user = userEvent.setup();
    render(<DefaultWorkModeSettings />);
    expect(screen.getByRole('radio', { name: '排队' })).toBeChecked();
    await user.click(screen.getByRole('radio', { name: '引导' }));
    expect(screen.getByRole('radio', { name: '引导' })).toBeChecked();
    expect(usePreferencesStore.getState().preferences).toEqual(preferences);
    expect(saveMemoryControls).not.toHaveBeenCalled();
    const reopen = async () => {
      vi.resetModules();
      return (await import('$stores/preferences')).usePreferencesStore.getState().runningEnterAction;
    };
    expect(await reopen()).toBe('steer');
    localStorage.setItem('angelbot.composer.runningEnterAction', 'unknown');
    expect(await reopen()).toBe('queue');
    localStorage.removeItem('angelbot.composer.runningEnterAction');
    expect(await reopen()).toBe('queue');
  });

});
