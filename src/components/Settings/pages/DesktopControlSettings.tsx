import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { isTauriRuntime } from '$lib/invoke';
import {
  confirmDesktopObservationScope,
  deleteDesktopTrustedApp,
  getDesktopTrustedAppStatuses,
  getDesktopTrustedApps,
  inspectDesktopDraftTargets,
  saveDesktopTrustedApp,
  type DesktopCapability,
  type DesktopDraftTargetCandidate,
  type TrustedDesktopApp,
  type TrustedDesktopAppRuntimeStatus,
} from '$lib/commands/desktop';
import { Button, Input, TextField } from '../../../ui';
import { SettingsSection } from '../components/SettingsSection';
import './PermissionSettings.css';

type AppEditor = {
  id: string;
  original: TrustedDesktopApp | null;
  displayName: string | null;
  executablePath: string;
  launch: boolean;
  draft: boolean;
  fill: boolean;
  interact: boolean;
  draftSelector: string;
  enabled: boolean;
};

function nameFromExecutable(path: string) {
  const fileName = path.trim().split(/[\\/]/).pop() ?? '';
  return /\.exe$/i.test(fileName) ? Array.from(fileName.slice(0, -4).trim()).slice(0, 80).join('') : '';
}

function saveErrorLabel(reason: unknown) {
  const message = reason instanceof Error ? reason.message : String(reason);
  if (message.includes('This executable is already trusted')) return '此程序已在列表中，请从对应的一行编辑。';
  if (message.startsWith('Executable is unavailable') || message.startsWith('Executable path must point')) {
    return '找不到可用的 .exe 文件，请重新选择程序。';
  }
  return message;
}

function runtimeStatusLabel(status: TrustedDesktopAppRuntimeStatus | undefined) {
  if (status === 'available') return '可供 AngelBot 使用';
  if (status === 'disabled') return '已停用';
  if (status === 'executableUnavailable') return '程序不可用，请重新选择';
  return '状态未知';
}

function capabilityLabel(capability: DesktopCapability) {
  if (capability === 'launch') return '打开应用';
  if (capability === 'draft') return '填写消息草稿';
  if (capability === 'fill') return '填写文本字段';
  if (capability === 'interact') return '操作控件';
  return '查看页面';
}

function discoveryErrorLabel(reason: unknown) {
  const message = reason instanceof Error ? reason.message : String(reason);
  if (message.startsWith('TARGET_NOT_FOUND:')) return '未找到应用主窗口。请先打开应用并进入包含输入框的页面。';
  if (message.startsWith('TARGET_AMBIGUOUS:')) return '应用打开了多个主窗口。请只保留需要填写的窗口后重试。';
  if (message.startsWith('SCAN_LIMIT:')) return '当前页面可编辑控件过多，无法安全辨认。请切换到输入框较少的页面后重试。';
  if (message.startsWith('SCAN_TIMEOUT:')) return '查找超时。请进入目标页面并关闭不相关窗口后重试。';
  return message;
}

export function DesktopControlSettings() {
  const hasNativePicker = isTauriRuntime();
  const editorRef = useRef<HTMLDivElement>(null);
  const editorTrigger = useRef<HTMLButtonElement | null>(null);
  const [apps, setApps] = useState<TrustedDesktopApp[]>([]);
  const [statuses, setStatuses] = useState<Record<string, TrustedDesktopAppRuntimeStatus>>({});
  const [form, setForm] = useState<AppEditor | null>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [editorNotice, setEditorNotice] = useState<string | null>(null);
  const [scopeError, setScopeError] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<{ appId: string; executablePath: string; candidates: DesktopDraftTargetCandidate[] } | null>(null);
  const [discoveryBusy, setDiscoveryBusy] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const pageGeneration = useRef(0);
  const discoveryRequest = useRef(0);
  const pickerRequest = useRef(0);
  const editorId = form?.id;

  useLayoutEffect(() => {
    if (!editorId) {
      editorTrigger.current?.focus({ preventScroll: true });
      return;
    }
    editorRef.current?.focus({ preventScroll: true });
    editorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [editorId]);

  const clearDiscovery = () => {
    discoveryRequest.current += 1;
    setDiscovery(null);
    setDiscoveryBusy(false);
    setDiscoveryError(null);
  };
  const reload = async () => {
    setLoading(true);
    try {
      const [nextApps, nextStatuses] = await Promise.all([
        getDesktopTrustedApps(),
        getDesktopTrustedAppStatuses(),
      ]);
      setApps(nextApps);
      setStatuses(Object.fromEntries(nextStatuses.map((item) => [item.id, item.status])));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    reload().catch((reason) => setError(String(reason)));
    return () => {
      pageGeneration.current += 1;
      pickerRequest.current += 1;
      discoveryRequest.current += 1;
    };
  }, []);

  const closeEditor = () => {
    clearDiscovery();
    setEditorError(null);
    setEditorNotice(null);
    setForm(null);
  };

  const editingApp = form?.original ?? null;
  const programName = nameFromExecutable(form?.executablePath ?? '');
  const displayName = form?.displayName?.trim() || programName;
  const legacyApps = apps.filter((app) => !app.capabilities.includes('observeImage'));
  const editingLegacyApp = Boolean(editingApp && !editingApp.capabilities.includes('observeImage'));
  const savedPathChanged = Boolean(editingApp && editingApp.executablePath !== form?.executablePath);
  const activeDiscovery = discovery && form && discovery.appId === form.id && discovery.executablePath === form.executablePath
    ? discovery : null;
  const selectorNotDiscovered = Boolean(activeDiscovery && form?.draftSelector.trim()
    && !activeDiscovery.candidates.some((item) => item.name === form.draftSelector.trim()));
  const canSave = Boolean(form && displayName.trim() && /\.exe$/i.test(form.executablePath.trim())
    && (!savedPathChanged || (!form.draft && !form.fill && !form.interact)));
  const registerBeforeDiscovery = Boolean(form && !editingApp && form.draft && !form.draftSelector.trim());
  const valid = Boolean(canSave && (!form?.draft || form.draftSelector.trim() || registerBeforeDiscovery) && !selectorNotDiscovered);

  const refreshAfterSave = async () => {
    try { await reload(); }
    catch (reason) { setError(`应用已保存，暂时无法刷新状态。${String(reason)}`); }
  };

  const save = async () => {
    if (!form || !valid || busy || picking) return;
    const generation = pageGeneration.current;
    const saveDraft = form.draft && !registerBeforeDiscovery;
    const capabilities: DesktopCapability[] = [
      ...(form.launch ? ['launch' as const] : []),
      ...(saveDraft ? ['draft' as const] : []),
      ...(form.fill ? ['fill' as const] : []),
      ...(form.interact ? ['interact' as const] : []),
    ];
    setBusy(true); setError(null); setEditorError(null);
    try {
      const saved = await saveDesktopTrustedApp({
        id: form.id, displayName, executablePath: form.executablePath, capabilities,
        draftSelector: saveDraft ? form.draftSelector : null, enabled: form.enabled,
        createdAt: editingApp?.createdAt ?? 0, updatedAt: editingApp?.updatedAt ?? 0,
      });
      if (generation !== pageGeneration.current) return;
      setApps((current) => current.some((app) => app.id === saved.id)
        ? current.map((app) => app.id === saved.id ? saved : app) : [...current, saved]);
      if (registerBeforeDiscovery) {
        setForm({ ...form, original: saved, executablePath: saved.executablePath, displayName: saved.displayName });
        setEditorNotice('应用已添加。选好输入框后保存，即可填写草稿。');
        void discoverTargets(saved);
      } else {
        closeEditor();
      }
      await refreshAfterSave();
    } catch (reason) {
      if (generation === pageGeneration.current) setEditorError(saveErrorLabel(reason));
    } finally {
      if (generation === pageGeneration.current) setBusy(false);
    }
  };

  const pickExecutable = async (id: string, closeOnCancel = false) => {
    const request = ++pickerRequest.current;
    setEditorError(null);
    setPicking(true);
    try {
      const selected = await openDialog({
        multiple: false,
        directory: false,
        filters: [{ name: 'Windows 应用程序', extensions: ['exe'] }],
        title: '选择 Windows 应用程序',
      });
      if (request !== pickerRequest.current) return;
      if (typeof selected !== 'string') {
        if (closeOnCancel) closeEditor();
        return;
      }
      clearDiscovery();
      setForm((current) => current?.id === id ? { ...current, executablePath: selected } : current);
    } catch (reason) {
      if (request === pickerRequest.current) setEditorError(`暂时无法打开文件选择器，可以手动填写程序路径。${String(reason)}`);
    } finally {
      if (request === pickerRequest.current) setPicking(false);
    }
  };

  const add = (event: MouseEvent<HTMLButtonElement>) => {
    closeEditor();
    editorTrigger.current = event.currentTarget;
    let id: string;
    do { id = `app-${crypto.randomUUID()}`; } while (apps.some((app) => app.id === id));
    setForm({ id, original: null, displayName: null, executablePath: '', launch: true, draft: false,
      fill: false, interact: false, draftSelector: '', enabled: true });
    if (hasNativePicker) void pickExecutable(id, true);
  };

  const edit = (event: MouseEvent<HTMLButtonElement>, app: TrustedDesktopApp) => {
    if (form?.original?.id === app.id) return;
    closeEditor();
    editorTrigger.current = event.currentTarget;
    setForm({ id: app.id, original: app, displayName: app.displayName, executablePath: app.executablePath,
      launch: app.capabilities.includes('launch'), draft: app.capabilities.includes('draft'),
      fill: app.capabilities.includes('fill'), interact: app.capabilities.includes('interact'),
      draftSelector: app.draftSelector ?? '', enabled: app.enabled });
  };

  const remove = async (id: string) => {
    setBusy(true); setError(null);
    try {
      await deleteDesktopTrustedApp(id);
      if (form?.original?.id === id) closeEditor();
      await reload();
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const confirmLegacyApps = async () => {
    setBusy(true); setScopeError(null);
    try {
      await confirmDesktopObservationScope(legacyApps.map(({ id, executablePath }) => ({ id, executablePath })));
      await reload();
    } catch (reason) { setScopeError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const discoverTargets = async (app: TrustedDesktopApp) => {
    const requestId = ++discoveryRequest.current;
    setDiscovery(null); setDiscoveryError(null); setDiscoveryBusy(true);
    try {
      const result = await inspectDesktopDraftTargets(app.id);
      if (requestId !== discoveryRequest.current) return;
      if (result.appId !== app.id) throw new Error('应用已切换，请重新查找输入框。');
      setDiscovery({ appId: result.appId, executablePath: app.executablePath, candidates: result.candidates });
    } catch (reason) {
      if (requestId === discoveryRequest.current) setDiscoveryError(discoveryErrorLabel(reason));
    } finally {
      if (requestId === discoveryRequest.current) setDiscoveryBusy(false);
    }
  };

  return <div className="settings-page-content desktop-permissions">
    <SettingsSection title="受信任应用" action={<Button disabled={busy || picking || loading} onClick={add}>添加应用</Button>}>
      {loading && <p className="permission-copy" aria-live="polite">正在检查应用状态…</p>}
      {!loading && apps.length === 0 && <p className="permission-copy">尚未授权应用。</p>}
      {apps.length > 0 && <ul className="settings-rows desktop-permission-apps">{apps.map((app) => {
        const runtimeStatus = statuses[app.id];
        const actions = app.capabilities.filter((capability) => capability !== 'observe' && capability !== 'observeImage');
        const scope = app.capabilities.includes('observeImage') ? '可查看结构与图像' : app.capabilities.includes('observe') ? '仅结构，图像需确认' : '旧配置，尚未允许查看';
        return <li className="desktop-permission-app" key={app.id}>
          <div><strong>{app.displayName}</strong><code>{app.executablePath}</code><small className={runtimeStatus === 'executableUnavailable' ? 'permission-error' : undefined}>{runtimeStatusLabel(runtimeStatus)} · {scope} · {actions.length ? actions.map(capabilityLabel).join(' · ') : '仅查看'}</small></div>
          <div className="settings-form-actions">
            <Button size="small" variant="ghost" disabled={busy || picking} onClick={() => remove(app.id)}>移除</Button>
            <Button size="small" disabled={busy || picking} onClick={(event) => edit(event, app)}>编辑</Button>
          </div>
        </li>;
      })}</ul>}
      {!loading && legacyApps.length > 0 && <div className="desktop-permission-upgrade permission-related-action">
        <div className="permission-related-copy">
          <strong>旧配置需要确认</strong>
          <p>{legacyApps.map((app) => app.displayName).join('、')} · 确认后可把窗口图像发给模型，可能含隐私。</p>
        </div>
        <Button size="small" disabled={busy || picking} onClick={confirmLegacyApps}>允许查看上述应用</Button>
        {scopeError && <p className="permission-error" role="alert">确认失败：{scopeError}</p>}
      </div>}
      {error && <p className="permission-error" role="alert">{error}</p>}
    </SettingsSection>
    {form && <SettingsSection title={editingApp ? '编辑应用' : '添加应用'}>
      <div className="settings-rows desktop-permission-form" ref={editorRef} tabIndex={-1}>
        <div className="desktop-permission-field">
          <label className="ui-field-label" htmlFor="desktop-executable-path">程序路径</label>
          <div className={hasNativePicker ? 'settings-field-action' : undefined}>
            <Input id="desktop-executable-path" value={form.executablePath} disabled={busy || picking}
              onChange={(event) => { clearDiscovery(); setForm({ ...form, executablePath: event.target.value }); }}
              placeholder="填写完整的 .exe 路径" />
            {hasNativePicker && <Button disabled={busy || picking} onClick={() => void pickExecutable(form.id)}>选择程序</Button>}
          </div>
        </div>
        <TextField label="显示名称" value={form.displayName ?? programName} disabled={busy || picking}
          onChange={(event) => setForm({ ...form, displayName: event.target.value })} placeholder={programName || '选好程序后自动填写'} />
        <fieldset className="desktop-permission-options" disabled={busy || picking}>
          <legend>允许操作</legend>
          <label><input type="checkbox" checked={form.launch} onChange={(event) => setForm({ ...form, launch: event.target.checked })} />允许打开应用</label>
          <label><input type="checkbox" checked={form.draft} onChange={(event) => { clearDiscovery(); setForm({ ...form, draft: event.target.checked }); }} />允许填写消息草稿</label>
          <label><input type="checkbox" checked={form.fill} onChange={(event) => setForm({ ...form, fill: event.target.checked })} />允许填写普通文本字段</label>
          <label><input type="checkbox" checked={form.interact} onChange={(event) => setForm({ ...form, interact: event.target.checked })} />操作控件</label>
        </fieldset>
        {form.draft && <div className="desktop-permission-draft">
          <TextField label="草稿输入框名称" value={form.draftSelector} disabled={busy || picking}
            onChange={(event) => setForm({ ...form, draftSelector: event.target.value })}
            placeholder="自动查找，也可直接填名称" />
          <div className="desktop-permission-discovery permission-related-action">
            <div className="permission-related-copy">
              {!editingApp && !form.draftSelector.trim() && <small>打开要填写的窗口。查找前会先允许查看该应用，选好输入框后再授权填写。</small>}
              {savedPathChanged && <small>请先取消草稿权限并保存新路径，再查找。</small>}
              {editingApp && !savedPathChanged && <small>请先打开目标输入框所在的窗口。</small>}
            </div>
            {editingApp && <Button size="small" disabled={busy || picking || discoveryBusy || savedPathChanged}
              onClick={() => void discoverTargets(editingApp)}>{discoveryBusy ? '正在查找…' : '查找当前窗口的输入框'}</Button>}
          </div>
          {discoveryError && <p className="permission-error" role="alert">查找失败：{discoveryError}</p>}
          {activeDiscovery && <div className="desktop-permission-results" aria-live="polite">
            {activeDiscovery.candidates.length === 0 ? <p>没有可安全填写的输入框。请核对窗口后重试。</p> : <>
              <ul>{activeDiscovery.candidates.map((candidate) => <li key={candidate.name}>
                <Button size="small" disabled={busy || picking} onClick={() => setForm({ ...form, draftSelector: candidate.name })}
                  aria-pressed={form.draftSelector === candidate.name}>选择“{candidate.name}”</Button>
              </li>)}</ul>
            </>}
            {selectorNotDiscovered && <p className="permission-warning">结果中没有此名称。请核对窗口或重新选择。</p>}
          </div>}
        </div>}
        <div className="desktop-permission-copy">
          <strong>查看范围</strong>
          <p>查看图像时，窗口截图会发给模型，可能包含私人内容。截图不在本地保存。完全访问可直接截图，其余模式需确认。</p>
          <p>读取控件时最多取 80 字可见文字，跳过编辑框值、密码、隐藏内容和后台页面。</p>
          {editingLegacyApp && <p className="permission-warning">保存即授权图像查看。</p>}
          {form.fill && <p>填写需逐次确认，应用可能自动保存或同步。限普通文本字段。</p>}
          {form.interact && <>
            <p>控件操作需逐次确认，可读取最多 80 字的下拉项名称。</p>
            <p>图像点击需确认位置，窗口或画面变化时停止。操作可能触发发送或删除。</p>
          </>}
          {savedPathChanged && form.fill && <p className="permission-warning">请先取消普通文本字段填写权限，再保存新路径。</p>}
          {savedPathChanged && form.interact && <p className="permission-warning">请先取消操作控件权限，再保存新路径。</p>}
        </div>
        {editorNotice && <p className="permission-copy" role="status">{editorNotice}</p>}
        {editorError && <p className="permission-error" role="alert">{editorError}</p>}
        <div className="desktop-permission-submit">
          {editingApp && <label><input type="checkbox" checked={form.enabled} disabled={busy || picking}
            onChange={(event) => setForm({ ...form, enabled: event.target.checked })} />启用此配置</label>}
          <div className="settings-form-actions">
            <Button variant="ghost" disabled={busy || picking} onClick={closeEditor}>取消</Button>
            <Button variant="primary" disabled={busy || picking || discoveryBusy || !valid} onClick={save}>
              {registerBeforeDiscovery ? '添加并查找输入框' : editingLegacyApp ? '保存并允许查看' : editingApp ? '保存配置' : '添加并允许查看'}
            </Button>
          </div>
        </div>
      </div>
    </SettingsSection>}
  </div>;
}
