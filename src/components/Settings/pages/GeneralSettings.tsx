import { useEffect, useState } from 'react';
import { getAutostart, setAutostart } from '$lib/commands/settings';
import { isTauriRuntime } from '$lib/invoke';
import { Button, InlineNotice } from '../../../ui';
import { SettingsRow, SettingsSection } from '../components/SettingsSection';
import { ToggleField } from '../components/ToggleField';
import { NotificationsSettings } from './NotificationsSettings';
import './GeneralSettings.css';

const shortcuts = [
  ['查找与切换', 'Ctrl+K'],
  ['打开设置', 'Ctrl+,'],
  ['打开项目文件夹', 'Ctrl+N'],
  ['显示或隐藏工作台', 'Ctrl+.'],
];

function LoginStartup() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    getAutostart().then(value => {
      if (current) setEnabled(value);
    }).catch(() => {
      if (current) setError('无法读取开机启动设置。');
    });
    return () => { current = false; };
  }, [attempt]);

  async function change(next: boolean) {
    if (enabled === null || saving) return;
    setSaving(true);
    try {
      await setAutostart(next);
      const actual = await getAutostart();
      if (actual !== next) throw new Error();
      setEnabled(actual);
    } catch {
      setEnabled(null);
      setError('未能确认开机启动设置，请重新读取核对。');
    } finally {
      setSaving(false);
    }
  }

  if (error) return (
    <InlineNotice tone="danger" className="settings-action-line">
      <p>{error}</p>
      <Button size="small" onClick={() => { setError(''); setAttempt(value => value + 1); }}>
        重新读取开机启动设置
      </Button>
    </InlineNotice>
  );
  if (enabled === null) return <InlineNotice>正在读取开机启动设置…</InlineNotice>;
  return (
    <div className="settings-rows" aria-busy={saving}>
      <ToggleField label="登录 Windows 时启动 AngelBot"
        description={saving ? '正在保存…' : undefined}
        checked={enabled} disabled={saving} onChange={change} />
    </div>
  );
}

export function GeneralSettings() {
  const trial = import.meta.env.MODE === 'desktop-trial';
  return (
    <div className="settings-page-content">
      <SettingsSection title="启动">
        {trial || !isTauriRuntime() ? (
          <div className="settings-rows">
            <SettingsRow title="登录 Windows 时启动 AngelBot">
              <span className="settings-section-status">{trial ? '试用版仅支持手动启动' : '请在桌面应用中设置'}</span>
            </SettingsRow>
          </div>
        ) : <LoginStartup />}
      </SettingsSection>
      <NotificationsSettings />
      <SettingsSection title="常用快捷键">
        <dl className="general-shortcuts">
          {shortcuts.map(([action, keys]) => (
            <div key={keys}>
              <dt>{action}</dt>
              <dd><kbd>{keys}</kbd></dd>
            </div>
          ))}
        </dl>
      </SettingsSection>
    </div>
  );
}
