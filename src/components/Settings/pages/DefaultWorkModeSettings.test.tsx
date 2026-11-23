import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeMemoryControls, saveMemoryControls } from '$lib/commands/memory';
import { DefaultWorkModeSettings } from './DefaultWorkModeSettings';
import { usePreferencesStore } from '$stores/preferences';
import { useThinkingEffortStore } from '$stores/thinkingEffort';
import { useSettingsStore } from '$stores/settings';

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
    localStorage.clear();
    usePreferencesStore.setState({ preferences });
    useThinkingEffortStore.setState({ effort: 'medium', legacyEffort: false });
    useSettingsStore.setState({ activeApiConfig: {
      ...useSettingsStore.getInitialState().activeApiConfig,
      provider: 'openai', model: 'gpt-6-luna', protocol: 'openai_responses',
      reasoning: { options: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'medium' },
    } });
    vi.mocked(initializeMemoryControls).mockImplementation(async (legacy) => legacy);
    vi.mocked(saveMemoryControls).mockResolvedValue({ useLongTermMemory: false, evolutionEnabled: true });
  });

  it('persists response defaults and changes the thinking default', async () => {
    const user = userEvent.setup();
    render(<DefaultWorkModeSettings />);

    await user.click(screen.getByRole('radio', { name: '简洁' }));
    await user.click(screen.getByRole('radio', { name: 'English' }));
    await user.click(screen.getByRole('radio', { name: '最高' }));
    await user.click(screen.getByLabelText('使用长期记忆'));

    await waitFor(() => expect(usePreferencesStore.getState().preferences.habits).toMatchObject({
      responseLength: 'short',
      responseLanguage: 'en-US',
      useLongTermMemory: false,
    }));
    expect(saveMemoryControls).toHaveBeenCalledWith({ useLongTermMemory: false });
    expect(useThinkingEffortStore.getState().effort).toBe('max');
    expect(JSON.parse(localStorage.getItem('angelbot_preferences') ?? '{}').habits).toMatchObject({
      responseLanguage: 'en-US',
    });
  });

  it('preserves a saved DeepSeek strength before selecting a native level', async () => {
    useSettingsStore.setState({ activeApiConfig: {
      ...useSettingsStore.getInitialState().activeApiConfig,
      provider: 'deepseek', model: 'deepseek-v4-pro',
      reasoning: { options: ['none', 'low', 'high', 'max'], default_effort: 'high' },
    } });
    localStorage.setItem('angelbot-thinking-effort', JSON.stringify({ state: { effort: 'high' }, version: 0 }));
    await useThinkingEffortStore.persist.rehydrate();
    const user = userEvent.setup();
    render(<DefaultWorkModeSettings />);
    expect(screen.getByRole('radio', { name: '最高' })).toBeChecked();
    expect(screen.queryByRole('radio', { name: '平衡' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: '深入' }));
    expect(useThinkingEffortStore.getState()).toMatchObject({ effort: 'high', legacyEffort: false });
    expect(screen.getByRole('radio', { name: '深入' })).toBeChecked();
  });
});
