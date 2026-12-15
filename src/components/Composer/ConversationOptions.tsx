import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useSettingsStore } from '$stores/settings';
import { getModelDisplayName } from '$lib/providers';
import { openCurrentModelConnection, openModelSettings } from '$lib/model-config';
import { useThinkingEffortStore, type ThinkingEffort } from '$stores/thinkingEffort';
import { resolveConversationModelOptions, useConversationModelOptionsStore, type ConversationModelChoice } from '$stores/conversationModelOptions';
import { getThinkingChoices, modelConnectionIdentity, THINKING_LABELS } from '$lib/modelCapabilities';
import { chatgptPlanModels, type AgentExecutionPermission } from '$lib/commands/settings';
import { EXECUTION_PERMISSION_OPTIONS } from '$lib/execution-permission-copy';
import { useExecutionPermissionStore } from '$stores/executionPermission';
import { IconButton, Select, Switch } from '../../ui';
import './ConversationOptions.css';

const strokes = {
  sliders: 'M3 7h5m4 0h9M3 17h9m4 0h5M12 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm4 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
  settings: 'M9 4.5 10 2h4l1 2.5 2.4 1.4 2.7-.3 2 3.5-1.7 2v2l1.7 2-2 3.5-2.7-.4-2.4 1.3-1 2.5h-4l-1-2.5-2.4-1.3-2.7.4-2-3.5 1.7-2v-2l-1.7-2 2-3.5 2.7.3L9 4.5Zm6.5 7.5a3.5 3.5 0 1 0-7 0 3.5 3.5 0 0 0 7 0Z',
  layers: 'm3 7 9-4.5L21 7l-9 4.5L3 7Zm0 5 9 4.5 9-4.5M3 17l9 4.5 9-4.5',
  shield: 'M12 2.5C9 5 6 5.5 4 6v5c0 4.5 3 8 8 10.5 5-2.5 8-6 8-10.5V6c-2-.5-5-1-8-3.5Zm-3.5 9.4 2.4 2.5 4.8-5',
  back: 'M20 12H4m6.5-6.5L4 12l6.5 6.5',
  check: 'm4.5 12 5 5 10-10',
};
function SymbolIcon({ name }: { name: keyof typeof strokes }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={strokes[name]} />
  </svg>;
}

function EffortControl({ choices, value, disabled, onSelect }: {
  choices: ReturnType<typeof getThinkingChoices>;
  value: ThinkingEffort;
  disabled?: boolean;
  onSelect: (effort: ThinkingEffort) => void;
}) {
  const current = choices.findIndex(choice => choice.value === value);
  const slider = choices.length > 3 && current >= 0;
  return <div className={slider ? 'effort-scale' : 'effort-segments'}
    style={{ '--steps': choices.length } as CSSProperties}>
    {slider && <input type="range" min={0} max={choices.length - 1} value={current}
      aria-label="思考强度" aria-valuetext={THINKING_LABELS[value]} disabled={disabled}
      onChange={event => onSelect(choices[event.currentTarget.valueAsNumber].value)} />}
    {choices.map(choice => <button key={choice.value} type="button" disabled={disabled}
      tabIndex={slider ? -1 : undefined}
      aria-pressed={choice.value === value} onClick={() => onSelect(choice.value)}>
      {choice.label}
    </button>)}
  </div>;
}

type Pane = 'main' | 'permissions';

export function ConversationOptions({ sessionId, scopeKey, isStreaming, disabled }: {
  sessionId?: string;
  scopeKey: string;
  isStreaming: boolean;
  disabled?: boolean;
}) {
  const { effort, legacyEffort } = useThinkingEffortStore();
  const apiConfig = useSettingsStore((state) => state.activeApiConfig);
  const defaultFastMode = useConversationModelOptionsStore((state) => state.defaultFastMode);
  const sessionOptions = useConversationModelOptionsStore((state) => sessionId ? state.conversations[sessionId] : undefined);
  const setConversationOptions = useConversationModelOptionsStore((state) => state.setConversationOptions);
  const connectionIdentity = modelConnectionIdentity(apiConfig);
  const modelOptions = resolveConversationModelOptions(apiConfig, sessionOptions, { effort, legacyEffort, fastMode: defaultFastMode });
  const defaultModelOptions = resolveConversationModelOptions(modelOptions.effectiveConfig, undefined, { effort, legacyEffort, fastMode: defaultFastMode });
  const canChooseModel = Boolean(sessionId && apiConfig.authMode === 'chatgpt_plan' && apiConfig.planEnabled && apiConfig.credentialRef);
  const [catalog, setCatalog] = useState<{ connection: string; models: ConversationModelChoice[]; failed: boolean } | null>(null);
  const currentCatalog = catalog?.connection === connectionIdentity ? catalog : null;
  const { permission: defaultPermission, loading: loadingDefault, saving: savingDefault,
    error: defaultError, load, loadSession, saveSession } = useExecutionPermissionStore();
  const session = useExecutionPermissionStore(state => sessionId ? state.sessions[sessionId] : undefined);
  const inherits = session?.override === null;
  const permission = inherits || !sessionId ? defaultPermission : session?.override;
  const loading = loadingDefault || session?.status === 'loading';
  const saving = savingDefault || session?.status === 'saving';
  const error = session?.status === 'error' || (!defaultPermission && defaultError);
  const defaultLabel = EXECUTION_PERMISSION_OPTIONS.find(item => item.value === defaultPermission)?.label;
  const currentPermission = EXECUTION_PERMISSION_OPTIONS.find(item => item.value === permission);
  const [pane, setPane] = useState<Pane | null>(null);
  const environmentOpen = !!pane;
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const permissionButton = useRef<HTMLButtonElement>(null);
  const activeChoice = useRef<HTMLButtonElement>(null);
  const resetFocus = useRef<'effort' | 'speed' | null>(null);
  const previousPane = useRef<Pane | null>(null);

  useEffect(() => {
    if (import.meta.env.MODE === 'test') return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const loadWithRetry = async (attempt: number) => {
      const [hasDefault, hasSession] = await Promise.all([load(), sessionId ? loadSession(sessionId) : true]);
      const loaded = hasDefault && hasSession;
      if (!loaded && !cancelled && attempt < 4) {
        retryTimer = setTimeout(() => void loadWithRetry(attempt + 1), 250 * (attempt + 1));
      }
    };

    void loadWithRetry(0);
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [load, loadSession, sessionId]);

  useEffect(() => {
    if (!environmentOpen || !canChooseModel || currentCatalog) return;
    let active = true;
    void chatgptPlanModels().then((models) => {
      if (active) setCatalog({ connection: connectionIdentity, failed: false, models: models.map(model => ({
        id: model.id, name: model.name, reasoning: model.reasoning, fastModeSupported: model.fast_mode_supported,
      })) });
    }).catch(() => { if (active) setCatalog({ connection: connectionIdentity, failed: true, models: [] }); });
    return () => { active = false; };
  }, [canChooseModel, connectionIdentity, currentCatalog, environmentOpen]);

  // Old installations can still have a time-limited default grant.
  useEffect(() => {
    if (environmentOpen && import.meta.env.MODE !== 'test') void load(true);
  }, [environmentOpen, load]);

  useEffect(() => { setPane(null); }, [scopeKey, sessionId, isStreaming]);

  useEffect(() => {
    if (!environmentOpen) return;
    function outside(event: MouseEvent) {
      if (!root.current?.contains(event.target as Node)) setPane(null);
    }
    // Read containment before a click replaces its target with a different pane.
    document.addEventListener('click', outside, true);
    return () => document.removeEventListener('click', outside, true);
  }, [environmentOpen]);

  useLayoutEffect(() => {
    if (pane === 'permissions') activeChoice.current?.focus();
    if (previousPane.current === 'permissions' && pane === 'main') permissionButton.current?.focus();
    previousPane.current = pane;
  }, [pane]);

  useLayoutEffect(() => {
    if (!resetFocus.current) return;
    const selector = resetFocus.current === 'speed'
      ? '.environment-speed input'
      : '.effort-scale input, .effort-segments [aria-pressed="true"]';
    root.current?.querySelector<HTMLElement>(selector)?.focus();
    resetFocus.current = null;
  }, [modelOptions.effortOverride, modelOptions.fastOverride]);

  if (isStreaming) return null;
  const { effectiveConfig, model, thinkingEffort, effortOverride, fastOverride, fastMode } = modelOptions;
  const defaultName = currentCatalog?.models.find(item => item.id === apiConfig.model)?.name
    || getModelDisplayName(apiConfig.provider, apiConfig.model);
  const modelName = model?.name || model?.id || defaultName || '配置模型';
  const modelId = effectiveConfig.model;
  const shownPermission = permission !== 'ask' ? currentPermission : undefined;
  const choices = getThinkingChoices(effectiveConfig);
  const inherited = defaultModelOptions.thinkingEffort;
  const disabledPermission = disabled || !sessionId || loading || saving || !currentPermission;
  const close = () => { setPane(null); trigger.current?.focus(); };
  const selectPermission = async (value: AgentExecutionPermission | null) => {
    if (!sessionId || disabledPermission) return;
    if (await saveSession(sessionId, value)) setPane(active => active === 'permissions' ? 'main' : active);
  };
  const modelInfo = <>
    <span className="environment-model-symbol"><SymbolIcon name="layers" /></span>
    <span className="environment-model-copy">
      <strong>{modelName}</strong>
      {modelId && modelName !== modelId && <small>{modelId}</small>}
    </span>
  </>;

  return <div className="environment-disclosure" ref={root}
    onBlur={event => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setPane(null);
    }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !pane) return;
      event.preventDefault();
      event.stopPropagation();
      if (pane === 'permissions') setPane('main');
      else close();
    }}>
    <button type="button" ref={trigger} className="environment-disclosure-trigger"
      title={'对话选项 · ' + modelName} aria-label={['对话选项', modelName, shownPermission?.label].filter(Boolean).join(' ')}
      aria-expanded={environmentOpen} aria-controls="composer-environment-panel"
      onClick={() => setPane(pane ? null : 'main')}>
      <SymbolIcon name="sliders" />
      <span className="environment-trigger-model">{modelName}</span>
      {shownPermission && <span className="composer-permission-mode">{shownPermission.label}</span>}
    </button>
    {pane && <div id="composer-environment-panel" className="environment-panel">
      {pane === 'main' ? <>
        <div className="environment-model">
          {canChooseModel ? <label className="environment-model-main" title={modelId}>
            {modelInfo}
            <Select aria-label="会话模型" value={model?.id ?? ''}
              disabled={disabled || (!model && !currentCatalog?.models.length)}
              onChange={event => sessionId && setConversationOptions(sessionId, connectionIdentity, {
                model: currentCatalog?.models.find(item => item.id === event.target.value),
              })}>
              <option value="">沿用默认 · {defaultName}</option>
              {model && !currentCatalog?.models.some(item => item.id === model.id)
                && <option value={model.id}>{model.name}</option>}
              {currentCatalog?.models.filter(item => item.id !== apiConfig.model).map(item => (
                <option value={item.id} key={item.id}>{item.name}</option>
              ))}
            </Select>
          </label> : <button className="environment-model-main" type="button"
            aria-label={'更改模型 ' + modelName} title={'更改模型 · ' + modelId}
            onClick={() => { close(); openCurrentModelConnection(); }}>{modelInfo}</button>}
          <IconButton size="small" label="模型设置" onClick={() => { close(); openModelSettings(); }}>
            <SymbolIcon name="settings" />
          </IconButton>
        </div>
        {canChooseModel && !currentCatalog && <small className="environment-panel-status" role="status">正在读取账号模型…</small>}
        {canChooseModel && currentCatalog && !currentCatalog.failed && !currentCatalog.models.length &&
          <small className="environment-panel-status" role="status">账号暂无其他可选模型。</small>}
        {canChooseModel && currentCatalog?.failed && <div className="environment-panel-status" role="alert">
          无法读取账号模型。 <button type="button" onClick={() => setCatalog(null)}>重试</button>
        </div>}
        {sessionId && thinkingEffort && choices.length > 0
          ? <div className="environment-effort" role="group" aria-label="思考强度">
            <div className="environment-option-row">
              <span>思考强度</span>
              {effortOverride ? <button type="button" className="environment-reset" disabled={disabled}
                aria-label="恢复默认思考强度" title={inherited && '默认 · ' + THINKING_LABELS[inherited]}
                onClick={() => {
                  resetFocus.current = 'effort';
                  setConversationOptions(sessionId, connectionIdentity, { thinkingEffort: undefined });
                }}>恢复默认</button>
                : <small>跟随默认</small>}
            </div>
            <EffortControl choices={choices} value={thinkingEffort} disabled={disabled}
              onSelect={next => setConversationOptions(sessionId, connectionIdentity, { thinkingEffort: next })} />
          </div>
          : !effectiveConfig.reasoning?.notice && <div className="environment-panel-status">当前模型没有可调的思考强度。</div>}
        {effectiveConfig.reasoning?.notice && <div className="environment-panel-status">{effectiveConfig.reasoning.notice}</div>}
        {sessionId && effectiveConfig.fastModeSupported === true && <div className="environment-speed" role="group" aria-label="快速模式">
          <Switch label="快速模式" role="switch" checked={!!fastMode} disabled={disabled}
            onChange={event => setConversationOptions(sessionId, connectionIdentity, { fastMode: event.target.checked })} />
          {fastOverride === undefined ? <small>跟随默认</small>
            : <button type="button" aria-label="恢复默认快速模式" className="environment-reset" disabled={disabled}
              onClick={() => {
                resetFocus.current = 'speed';
                setConversationOptions(sessionId, connectionIdentity, { fastMode: undefined });
              }}>恢复默认</button>}
        </div>}
        <div className="environment-option-row environment-permission">
          <span><SymbolIcon name="shield" />执行权限 {sessionId && currentPermission && <small>{inherits ? '跟随默认' : '仅此会话'}</small>}</span>
          <button type="button" className="permission-current" ref={permissionButton}
            disabled={disabledPermission} title={sessionId ? currentPermission?.desc : '进入会话后可单独设置'}
            aria-label={'更改执行权限 · ' + (currentPermission?.label ?? '未读取')}
            onClick={() => setPane('permissions')}>{currentPermission?.label ?? '未读取'}</button>
        </div>
      </> : <div role="group" className="environment-permissions" aria-label="执行权限" aria-busy={saving}>
        <div className="environment-permissions-head">
          <IconButton size="small" label="返回对话选项" onClick={() => setPane('main')}><SymbolIcon name="back" /></IconButton>
          <span>执行权限</span><small>仅此会话</small>
        </div>
        {EXECUTION_PERMISSION_OPTIONS.map(option => <button key={option.value} type="button"
          className="environment-permission-choice" ref={permission === option.value ? activeChoice : undefined}
          aria-pressed={permission === option.value} aria-label={option.label} aria-description={option.desc}
          aria-disabled={disabledPermission} onClick={() => void selectPermission(option.value)}>
          <span>{option.label}<small>{option.desc}</small></span>
          {permission === option.value && <SymbolIcon name="check" />}
        </button>)}
        {!inherits && defaultLabel && <button type="button" className="permission-inherit"
          disabled={disabledPermission} onClick={() => void selectPermission(null)}>
          恢复默认 · {defaultLabel}
        </button>}
      </div>}
      {loading && <div className="environment-panel-status" role="status">正在读取执行权限…</div>}
      {saving && <div className="environment-panel-status" role="status">正在保存执行权限…</div>}
      {error && !loading && !saving && <div className="environment-panel-status" role="alert">
        {session?.status === 'error' && currentPermission ? '会话权限未能保存，请重试。' : <>
          {!defaultPermission ? '无法读取默认权限。' : '无法读取会话权限。'}{' '}
          <button type="button" onClick={() => {
            if (!defaultPermission) void load();
            if (sessionId && session?.override === undefined) void loadSession(sessionId);
          }}>重新读取</button>
        </>}
      </div>}
    </div>}
  </div>;
}
