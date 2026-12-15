import { useCallback, useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { getSkillSource, type SkillManifest } from '$lib/commands/skill';
import { getMcpServers, getMcpServerStatus, refreshMcpTools, startMcpServer } from '$lib/commands/mcp';
import { MCP_CONFIGURATION_CHANGED_EVENT } from '$lib/mcp-events';
import { useWorkspacesStore } from '$stores/workspaces';
import type { McpServer } from '$types';
import { Button, Dialog, Input } from '../../ui';
import { useLibrarySkills } from './useLibrarySkills';
import './ExtensionsPanel.css';

type SkillsCatalog = ReturnType<typeof useLibrarySkills>;
type ConnectionCatalog = ReturnType<typeof useLibraryConnections>;
type PanelProps =
  | { kind: 'skills'; catalog?: SkillsCatalog }
  | { kind: 'connections'; connections?: ConnectionCatalog };

export function ExtensionsPanel(props: PanelProps) {
  if (props.kind === 'connections') return props.connections
    ? <ConnectionsPanel catalog={props.connections} /> : <StandaloneConnections />;
  return props.catalog ? <SkillsPanel catalog={props.catalog} /> : <StandaloneSkills />;
}

function StandaloneSkills() {
  const catalog = useLibrarySkills();
  return <SkillsPanel catalog={catalog} />;
}

function SkillDetail({ skill, close }: { skill: SkillManifest; close: () => void }) {
  const [source, setSource] = useState<Awaited<ReturnType<typeof getSkillSource>>>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!skill.source) return;
    let current = true;
    setFailed(false); setSource(undefined);
    void getSkillSource(skill.id).then(value => { if (current) setSource(value); })
      .catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [skill.id, skill.source, attempt]);
  return <Dialog open onClose={close} title={skill.name} className="library-ext-detail">
    {skill.description && <p>{skill.description}</p>}
    {skill.source && <><h4>技能原文</h4>
      {failed ? <p role="alert">无法读取技能原文。 <button onClick={() => setAttempt(n => n + 1)}>重试</button></p>
        : source ? <><div className="library-skill-body">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
            a: ({ children }) => <span>{children}</span>,
            img: ({ alt }) => <span>{alt || '图片'}</span>,
          }}>{source.text}</ReactMarkdown>
        </div>{source.truncated && <small>显示前 32 KB</small>}</>
          : <p role="status">正在读取原文…</p>}
    </>}
    {skill.actions.map(action => <p key={action.name}><strong>{action.name}</strong> {action.description}</p>)}
    {skill.prompts?.map((prompt, i) => <section key={i}><h4>{prompt.name || '提示模板'}</h4><pre>{prompt.content}</pre></section>)}
    <dl className="library-ext-meta">
      <dt>来源</dt><dd>{skill.source || '注册清单'} · {skill.id}</dd>
      <dt>版本</dt><dd>{skill.version}{skill.author && ' · ' + skill.author}</dd>
      {skill.dependencies.length > 0 && <><dt>依赖声明</dt><dd>{skill.dependencies.join('、')}</dd></>}
      {skill.permissions.length > 0 && <><dt>权限声明</dt><dd>{skill.permissions.join('、')}（技能声明不授予权限）</dd></>}
    </dl>
    <footer><Button size="small" variant="ghost" onClick={close}>关闭</Button></footer>
  </Dialog>;
}

function SkillsPanel({ catalog }: { catalog: SkillsCatalog }) {
  const [query, setQuery] = useState('');
  const [help, setHelp] = useState(false);
  const [detail, setDetail] = useState<SkillManifest | null>(null);
  const q = query.trim().toLowerCase();
  const skills = catalog.items.filter(skill => [skill.name, skill.description, ...skill.dependencies, ...skill.actions.map(a => a.name)].join(' ').toLowerCase().includes(q));
  return <div className="library-extensions">
    <header className="library-ext-toolbar">
      <h2>技能</h2>
      <div className="library-ext-actions">
        {catalog.items.length > 0 && <Input type="search" aria-label="搜索技能" placeholder="搜索技能" value={query} onChange={e => setQuery(e.target.value)} />}
        <Button size="small" variant="ghost" disabled={catalog.loading || !!catalog.saving} onClick={() => void catalog.refresh()}>刷新列表</Button>
        <Button size="small" onClick={() => setHelp(true)}>如何添加技能</Button>
      </div>
    </header>
    {catalog.error && <p role="alert">{catalog.error} <button onClick={() => void catalog.refresh()}>重新加载</button></p>}
    {catalog.saveError && <p role="alert">{catalog.saveError}</p>}
    {catalog.loading && <p role="status">正在读取技能…</p>}
    {!catalog.loading && !catalog.error && <div className="library-ext-list">
      {skills.length===0 && <p>{q?'没有匹配的技能':'暂无技能'}</p>}
      {skills.map(skill => <article className="library-ext-item" key={skill.id}>
        <button type="button" className="library-ext-open" aria-haspopup="dialog" onClick={() => setDetail(skill)}><strong>{skill.name}</strong>{skill.description && <span>{skill.description}</span>}</button>
        <Button variant="ghost" size="small" className="library-ext-switch" role="switch" aria-checked={skill.enabled !== false} aria-label={'启用' + skill.name} disabled={!!catalog.saving} onClick={() => void catalog.toggle(skill)}><span aria-hidden="true" /></Button>
      </article>)}
    </div>}
    {detail && <SkillDetail skill={detail} close={()=>setDetail(null)} />}
    {help && <Dialog open onClose={() => setHelp(false)} title="添加技能" className="library-ext-detail"><p>在主对话发送公开仓库链接，或按名称查找（需启用联网搜索）。确认导入后刷新列表。</p><footer><Button size="small" variant="ghost" onClick={() => setHelp(false)}>关闭</Button></footer></Dialog>}
  </div>;
}

export function useLibraryConnections() {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, 'ok' | 'failed'>>({});
  const serial = useRef(0);
  const workspaces = useWorkspacesStore(state => state.workspaces);
  const activeId = useWorkspacesStore(state => state.activeWorkspaceId);
  const refresh = useCallback(async () => {
    const generation = ++serial.current;
    setLoading(true); setError(''); setChecks({}); setChecking(null);
    try { const items = await getMcpServers(); if (generation === serial.current) setServers(items); }
    catch { if (generation === serial.current) setError('无法读取应用连接，请重新加载。'); }
    finally { if (generation === serial.current) setLoading(false); }
  }, []);
  useEffect(() => {
    const onConfigurationChange = () => void refresh();
    window.addEventListener(MCP_CONFIGURATION_CHANGED_EVENT, onConfigurationChange);
    void refresh();
    return () => {
      window.removeEventListener(MCP_CONFIGURATION_CHANGED_EVENT, onConfigurationChange);
      serial.current++;
    };
  }, [refresh]);
  function inScope(server: McpServer) {
    return !!activeId && server.enabledWorkspaceIds.includes(activeId);
  }
  function canCheck(server: McpServer) {
    return server.enabled && !server.envUnavailable && inScope(server);
  }
  function stateOf(server: McpServer) {
    if (!server.enabled) return '已停用';
    if (server.envUnavailable) return '凭据待配置';
    if (!server.enabledWorkspaceIds.length) return '尚未选择使用范围';
    if (!inScope(server)) return '当前空间未启用';
    if (checking === server.id) return '正在检测';
    if (checks[server.id] === 'failed') return '检测失败';
    if (checks[server.id] === 'ok') return '检测通过';
    if (server.catalogError) return '目录需重新检测';
    return server.catalogReady ? '已设置 · 按需连接' : '待检测';
  }
  async function check(server: McpServer) {
    if (checking || !canCheck(server)) return;
    const generation = serial.current;
    setChecking(server.id);
    try {
      const status = await getMcpServerStatus(server.id);
      if (generation !== serial.current) return;
      if (status.status !== 'running') await startMcpServer(server.id);
      if (generation !== serial.current) return;
      const tools = await refreshMcpTools(server.id);
      if (generation !== serial.current) return;
      const catalogTools = tools.map(({ name, description }) => ({ name, description }));
      setServers(items => items.map(item => item.id === server.id
        ? { ...item, catalogReady: true, catalogError: null, catalogTools } : item));
      setChecks(previous => ({ ...previous, [server.id]: 'ok' }));
    } catch {
      if (generation === serial.current) setChecks(previous => ({ ...previous, [server.id]: 'failed' }));
    } finally {
      if (generation === serial.current) setChecking(null);
    }
  }
  const configured = servers.filter(inScope);
  return { servers, loading, error, checking, refresh, canCheck, stateOf, check, workspaces,
    configuredCount: configured.length, enabledCount: configured.filter(server => server.enabled).length };
}

function StandaloneConnections() {
  const catalog = useLibraryConnections();
  return <ConnectionsPanel catalog={catalog} />;
}

function ConnectionsPanel({ catalog }: { catalog: ConnectionCatalog }) {
  const [query, setQuery] = useState('');
  const [detailId, setDetailId] = useState<string | null>(null);
  const { servers, loading, error, checking, refresh, canCheck, stateOf, check, workspaces } = catalog;
  const manage = () => window.dispatchEvent(new CustomEvent('open-settings', { detail: 'mcp' }));
  const detail = servers.find(item => item.id === detailId);
  const scope = (server: McpServer) => server.enabledWorkspaceIds
    .map(id => workspaces.find(workspace => workspace.id === id)?.name || '未加载的空间').join('、') || '尚未选择';
  const search = query.trim().toLowerCase();
  const items = servers.filter(server => server.name.toLowerCase().includes(search));
  return <div className="library-extensions">
    <header className="library-ext-toolbar">
      <h2>应用连接</h2>
      <div className="library-ext-actions">
        {servers.length > 0 && <Input type="search" aria-label="搜索应用连接" placeholder="搜索应用连接" value={query} onChange={e => setQuery(e.target.value)} />}
        <Button size="small" variant="ghost" disabled={loading || !!checking} onClick={() => void refresh()}>刷新列表</Button>
        <Button size="small" onClick={manage}>管理连接</Button>
      </div>
    </header>
    {loading && <p role="status">正在读取连接配置…</p>}
    {error && <p role="alert">{error} <button onClick={()=>void refresh()}>重新加载</button></p>}
    {!loading && !error && <div className="library-ext-list">
      {!items.length && <p>{search ? '没有匹配的连接' : '暂无应用连接'}</p>}
      {items.map(server=><article className="library-ext-item" key={server.id}>
        <button type="button" className="library-ext-open" aria-haspopup="dialog" onClick={() => setDetailId(server.id)}>
          <strong>{server.name}</strong><span>{stateOf(server)} · {scope(server)}</span>
        </button>
        <div className="library-ext-actions">{canCheck(server)
          ? <Button size="small" disabled={!!checking} onClick={() => void check(server)}>连接并检测</Button>
          : <Button size="small" variant="ghost" onClick={manage}>配置</Button>}</div>
      </article>)}
    </div>}
    {detail && <Dialog open onClose={()=>setDetailId(null)} title={detail.name} className="library-ext-detail">
      <p>{stateOf(detail)} · {scope(detail)}</p>
      <p className="library-ext-meta">工具调用受会话执行权限约束。</p>
      {detail.catalogTools?.length ? <dl>{detail.catalogTools.map(tool=><div key={tool.name}><dt>{tool.name}</dt>{tool.description && <dd>{tool.description}</dd>}</div>)}</dl>
       : <p>{detail.catalogReady?'工具目录为空':'检测后可查看服务提供的工具。'}</p>}
      <footer><Button size="small" onClick={() => { setDetailId(null); manage(); }}>打开连接设置</Button><Button size="small" variant="ghost" onClick={() => setDetailId(null)}>关闭</Button></footer>
    </Dialog>}
  </div>;
}
