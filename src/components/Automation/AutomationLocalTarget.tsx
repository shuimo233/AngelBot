import { useEffect, useState } from 'react';
import { getDesktopTrustedApps, type TrustedDesktopApp } from '$lib/commands/desktop';

export function AutomationLocalTarget({ value, onChange }: {
  value: TrustedDesktopApp | null;
  onChange: (app: TrustedDesktopApp | null) => void;
}) {
  const [apps, setApps] = useState<TrustedDesktopApp[]>([]);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setFailed(false);
    void getDesktopTrustedApps().then(trusted => {
      if (active) setApps(trusted.filter(app => app.enabled && app.capabilities.includes('launch')
        && /(?:^|[\\/])maa\.exe$/i.test(app.executablePath)));
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [revision]);

  if (failed) return <div className="automation-error" role="status">
    无法读取已授权应用。 <button type="button" className="secondary" onClick={() => setRevision(v => v + 1)}>重新读取</button>
  </div>;
  if (apps.length === 0 && !value) return null;
  return <label>运行内容<select value={value?.id ?? ''} onChange={event => {
    onChange(apps.find(app => app.id === event.target.value) ?? null);
  }}>
    <option value="">本地脚本</option>
    {apps.map(app => <option key={app.id} value={app.id}>
      {app.displayName} · 当前任务队列{apps.length > 1 ? `（${app.executablePath}）` : ''}
    </option>)}
  </select></label>;
}
