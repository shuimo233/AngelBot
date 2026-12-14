import { useState } from 'react';
import { SettingsRow, SettingsSection } from '../components/SettingsSection';
import { InlineNotice, RadioChoices } from '../../../ui';
import { usePreferencesStore } from '$stores/preferences';

const responseLengthOptions = [
  { value: 'short', label: '简洁' },
  { value: 'medium', label: '适中' },
  { value: 'long', label: '详细' },
] as const;

const responseLanguageOptions = [
  { value: 'auto', label: '跟随用户语言' },
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en-US', label: 'English' },
] as const;

const runningEnterOptions = [
  { value: 'queue', label: '排队' },
  { value: 'steer', label: '引导' },
] as const;

export function DefaultWorkModeSettings() {
  const preferences = usePreferencesStore((state) => state.preferences);
  const updatePreferences = usePreferencesStore((state) => state.updatePreferences);
  const persistPreferences = usePreferencesStore((state) => state.persistPreferences);
  const runningEnterAction = usePreferencesStore((state) => state.runningEnterAction);
  const setRunningEnterAction = usePreferencesStore((state) => state.setRunningEnterAction);
  const [enterSaveFailed, setEnterSaveFailed] = useState(false);
  const updateHabits = (partial: Partial<typeof preferences.habits>) => {
    updatePreferences({ habits: { ...preferences.habits, ...partial } });
    persistPreferences();
  };

  return (
    <div className="settings-page-content default-work-mode-settings">
      <SettingsSection title="对话默认值">
        <div className="settings-rows">
          <SettingsRow title="默认回复长度">
            <RadioChoices label="默认回复长度" value={preferences.habits.responseLength} options={responseLengthOptions}
              onChange={responseLength => updateHabits({ responseLength })} />
          </SettingsRow>
          <SettingsRow title="默认回复语言">
            <RadioChoices label="默认回复语言" value={preferences.habits.responseLanguage} options={responseLanguageOptions}
              onChange={responseLanguage => updateHabits({ responseLanguage })} />
          </SettingsRow>
          <SettingsRow title="运行中按 Enter">
            <RadioChoices label="运行中按 Enter" value={runningEnterAction} options={runningEnterOptions}
              onChange={action => setEnterSaveFailed(!setRunningEnterAction(action))} />
            {enterSaveFailed && <InlineNotice tone="danger">未能保存按键设置，请重试。</InlineNotice>}
          </SettingsRow>
        </div>
      </SettingsSection>
    </div>
  );
}
