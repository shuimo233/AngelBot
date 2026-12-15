import { useEffect, useState, type ReactNode } from 'react';
import { initializeTheme, useThemeStore, type Theme } from '../stores/theme';
import { MessageMarkdown } from '../components/MessageMarkdown';
import { TactileControls, RadioChoices, InlineNotice, Button, IconButton, Dialog, TextField, SelectField, Switch } from './index';

function Glyph({ kind }: { kind: 'folder' | 'plus' | 'arrow' | 'close' | 'check' | 'layout' | 'control' | 'type' }) {
  const paths: Record<typeof kind, ReactNode> = {
    folder: <path d="M3 7h6l2 2h10v11H3V7Zm0 0V4h6l2 3" />,
    plus: <path d="M12 5v14M5 12h14" />,
    arrow: <path d="M5 12h14m-6-6 6 6-6 6" />,
    close: <path d="m6 6 12 12M6 18 18 6" />,
    check: <path d="m5 12 4 4L19 6" />,
    layout: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16M9 9h12" /></>,
    control: <><path d="M4 7h16M4 17h16" /><circle cx="9" cy="7" r="2" /><circle cx="15" cy="17" r="2" /></>,
    type: <path d="M4 5h16M12 5v15M8 20h8" />,
  };
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[kind]}</svg>;
}

const sections = [
  { id: 'overview', label: '整体界面', icon: 'layout' },
  { id: 'controls', label: '操作控件', icon: 'control' },
  { id: 'fields', label: '表单与反馈', icon: 'type' },
  { id: 'language', label: '基础样式', icon: 'folder' },
] as const;

function Section({ id, title, description, children }: { id: string; title: string; description: string; children: ReactNode }) {
  return <section id={id} className="gallery-section" aria-labelledby={`${id}-title`}>
    <header className="gallery-section-heading"><h2 id={`${id}-title`}>{title}</h2><p>{description}</p></header>
    {children}
  </section>;
}

export function UiLibrary() {
  const theme = useThemeStore((s) => s.theme);
  const setTheme = useThemeStore((s) => s.setTheme);
  const [reply, setReply] = useState('适中');
  const [sample, setSample] = useState('短问答');
  const [reduced, setReduced] = useState(false);
  const [active, setActive] = useState('overview');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const [notifications, setNotifications] = useState(true);
  const [project, setProject] = useState('我的资料');
  const [keyValue, setKeyValue] = useState('');
  const [checked, setChecked] = useState(false);
  const [running, setRunning] = useState(false);
  useEffect(() => initializeTheme(), []);

  useEffect(() => { document.documentElement.toggleAttribute('data-reduced-motion', reduced); return () => document.documentElement.removeAttribute('data-reduced-motion'); }, [reduced]);

  function navigate(id: string) {
    setActive(id);
    document.getElementById(id)?.scrollIntoView({ behavior: 'auto', block: 'start' });
  }

  return <div className="gallery-shell">
    <a className="gallery-skip" href="#gallery-main">跳到内容</a>
    <aside className="gallery-sidebar">
      <div className="gallery-brand"><span className="gallery-brand-mark" aria-hidden="true">A</span><div><strong>AngelBot</strong><span>界面与组件</span></div></div>
      <nav aria-label="组件分类">{sections.map((section) => <button key={section.id} className={`gallery-nav-item ${active === section.id ? 'is-current' : ''}`} aria-current={active === section.id ? 'location' : undefined} onClick={() => navigate(section.id)}><Glyph kind={section.icon} />{section.label}</button>)}</nav>
      <div className="gallery-sidebar-note"><p>本地预览 · 合成数据</p></div>
    </aside>

    <main id="gallery-main" className="gallery-main" tabIndex={-1}>
      <header className="gallery-topbar"><span>组件预览</span><SelectField label="外观" aria-label="外观" value={theme} onChange={(e) => setTheme(e.target.value as Theme)} options={[{ value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }, { value: 'system', label: '跟随系统' }]} wrapperClassName="gallery-theme" /></header>
      <div className="gallery-content">
        <div className="gallery-intro"><h1>AngelBot 组件</h1><p>阅读、编辑与反馈的交互样本。</p></div>

        <Section id="overview" title="组合预览" description="切换样例，检查阅读与操作的层次。">
          <RadioChoices label="组合样例" value={sample} onChange={setSample} options={['短问答','长文','资料库','自动化'].map(label => ({label,value:label}))} />
          <div className="gallery-sample">
            {sample === '短问答' || sample === '长文' ? <>
              <p className="gallery-user-message">{sample === '短问答' ? '访谈几点？' : '整理一下周五的复盘。'}</p>
              <div className="message-row assistant"><div className="message-prose"><MessageMarkdown content={sample === '短问答' ? '明早十点。提纲已经放进项目笔记了。' : '## 周五复盘\n\n先看本周的 **实际交付**，再讨论下一步。\n\n1. 核对进度与约定。\n   - 整理反馈和记录。\n2. 确定下次复查时间。\n\n> 把需要下一位同事接手的事情写清楚。'} /></div></div>
            </> : sample === '资料库' ? <div className="ui-stack"><h3>我的约定</h3><Switch label="给新同事写周报时，先交代项目背景" defaultChecked /></div>
              : <div className="ui-stack"><h3>周五复盘</h3><InlineNotice tone="warning">上次运行缺少会议记录</InlineNotice><Button size="small" onClick={() => setNotice('示例回执：未找到会议记录文件。')}>查看记录</Button></div>}
          </div>
        </Section>

        <Section id="controls" title="按钮" description="主要、次要、图标、禁用与执行状态。">
          <div className="gallery-control-grid">
            <div className="gallery-specimen"><h3>操作与状态</h3><div className="ui-inline"><Button variant="primary" onClick={() => setNotice('主要操作已触发（样本），没有执行实际操作。')}>开始整理</Button><Button onClick={() => setDialogOpen(true)}>查看计划</Button><Button variant="ghost" onClick={() => setNotice('暂时保留现状（样本）。')}>稍后再说</Button></div><div className="ui-inline"><Button disabled>暂不可用</Button><Button busy={running} onClick={() => setRunning(true)}>{running ? '正在处理' : '试用执行状态'}</Button>{running && <Button variant="ghost" onClick={() => setRunning(false)}>停止示例</Button>}</div></div>
            <div className="gallery-specimen"><h3>小型操作</h3><span className="ui-tag">草稿</span><div className="ui-inline"><Button size="small" onClick={() => setNotice('示例文件：整理计划.md')}>打开文件</Button><IconButton label="新增项目" onClick={() => setDialogOpen(true)}><Glyph kind="plus" /></IconButton><Button variant="danger" size="small" onClick={() => setDialogOpen(true)}>删除示例</Button></div><p className="gallery-caption">Tab 查看键盘焦点，按住按钮查看下沉反馈。</p></div>
          </div>
        </Section>

        <Section id="fields" title="表单与反馈" description="文本输入、选择、开关、校验与状态提示。">
          <TactileControls.Provider value>
            <div className="gallery-form-grid">
              <div className="gallery-specimen"><h3>项目设置</h3><TextField label="项目名称" value={project} onChange={(e) => setProject(e.target.value)} hint="项目名称用于侧栏显示。" /><SelectField label="操作权限" defaultValue="confirm" options={[{ value: 'confirm', label: '重要操作前确认' }, { value: 'readonly', label: '仅查看与分析' }]} hint="此处只展示权限选择控件。" /><RadioChoices label="默认回复长度" value={reply} onChange={setReply} options={['简洁','适中','详细'].map(label => ({ label, value: label }))} /><Switch label="任务完成时提醒我" hint="开关样本，不会发送通知。" checked={notifications} onChange={(e) => setNotifications(e.target.checked)} /></div>
              <div className="gallery-specimen"><h3>连接与反馈</h3><TextField label="API Key（仅示例）" type="password" value={keyValue} onChange={(e) => { setKeyValue(e.target.value); setChecked(false); }} error={checked && !keyValue ? '请先填写 Key，再测试连接。' : undefined} hint="样本不会保存或发送这里的内容。" /><Button onClick={() => { setChecked(true); if (keyValue) setNotice('已填写示例 Key；未发起真实连接。'); }}>测试示例校验</Button><div className="ui-notice ui-notice--success"><Glyph kind="check" /><span>成功提示示例：设置已保存。</span></div><div className="ui-notice ui-notice--warning">风险提示示例：操作将移动文件，执行前需确认。</div></div>
            </div>
          </TactileControls.Provider>
        </Section>

        <Section id="language" title="基础样式" description="颜色、字号、间距与圆角。">
          <div className="gallery-language"><div><h3>颜色</h3><div className="gallery-swatches">{[['canvas', '画布'], ['surface', '内容'], ['subtle', '辅助'], ['accent', '操作'], ['morning-ornament', '品牌'], ['danger', '错误']].map(([token, name]) => <div key={token}><span style={{ background: `var(--ui-${token})` }} /><span>{name}</span></div>)}</div></div><div><h3>文字</h3><p className="gallery-type-title">标题示例</p><p>界面 14 · 对话默认 15 · 标题 20</p><p className="gallery-caption">Windows 本地字体，无需联网加载。</p></div><div><h3>空间与动效</h3><p>基础间距 4 / 8</p><p>输入内凹 · 按钮微凸 · 弹窗悬起</p><p className="gallery-caption">动画遵循系统减少动态效果设置。</p></div></div>
        </Section>
        <label className="ui-inline"><input type="checkbox" checked={reduced} onChange={e => setReduced(e.target.checked)} />减少动态效果</label>
        <footer className="gallery-footer">AngelBot UI · 本地组件预览</footer>
      </div>
    </main>
    {notice && <div className="gallery-toast ui-notice" role="status"><span>{notice}</span><IconButton size="small" label="关闭提示" onClick={() => setNotice('')}><Glyph kind="close" /></IconButton></div>}
    <Dialog open={dialogOpen} title="执行前，先确认计划" onClose={() => setDialogOpen(false)} initialFocusSelector="[data-cancel]">
      <p className="gallery-dialog-copy">这是确认弹窗样本，不会读取文件、调用模型或执行操作。</p><div className="ui-notice ui-notice--warning">此计划仅作展示，没有实际文件变更。</div><div className="gallery-dialog-actions"><Button data-cancel onClick={() => setDialogOpen(false)}>先不执行</Button><Button variant="primary" onClick={() => { setDialogOpen(false); setNotice('示例计划已确认，没有执行实际文件操作。'); }}>确认示例计划</Button></div>
    </Dialog>
  </div>;
}
