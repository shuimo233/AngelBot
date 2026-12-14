import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { KnowledgePage } from './KnowledgePage';
import { useKnowledgeStore } from '$stores/knowledge';
import { deleteMemory, getMemories, saveMemory, setMemoryPaused, updateMemory, type RustMemory } from '$lib/commands/memory';
import { useMessagesStore } from '$stores/messages';
import { useSessionsStore } from '$stores/sessions';
import { extractDocumentText } from '$lib/commands/message';

vi.mock('$lib/commands/memory', () => ({ getMemories: vi.fn(), saveMemory: vi.fn(), updateMemory: vi.fn(), deleteMemory: vi.fn(), setMemoryPaused: vi.fn() }));
vi.mock('$lib/commands/message', () => ({ extractDocumentText: vi.fn() }));
const entry: RustMemory = { id: 'one', content: '# 旅行清单\n\n**先核对日期**\n\n![外部图片](https://example.com/private.png)', scope: 'project-one', category: 'knowledge', importance: 4, source: 'user', is_permanent: true, frequency: 0, last_mentioned: null, embedding: null, decay_factor: 1, forget_stage: 'active', created_at: 1, updated_at: 5 };
const other: RustMemory = { ...entry, id: 'two', content: '# 常用地址\n\n仅工作日配送', scope: 'global', source: 'knowledge', updated_at: 2 };
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getMemories).mockResolvedValue([entry, other]);
  vi.mocked(saveMemory).mockImplementation(async memory => memory.id);
  vi.mocked(updateMemory).mockResolvedValue(undefined);
  vi.mocked(deleteMemory).mockResolvedValue(undefined);
  useKnowledgeStore.setState({ entries: [], isLoading: false, error: null, query: '' });
});
afterEach(() => { vi.restoreAllMocks(); });

it('reports available shared documents from the list read and refreshes after a change', async () => {
  const user = userEvent.setup();
  const summary = vi.fn();
  const paused = { ...other, id: 'paused', content: '# 已收起', forget_stage: 'paused' };
  const sharedRead = vi.fn(async () => [entry, other, paused]);
  vi.mocked(setMemoryPaused).mockResolvedValueOnce(undefined);
  vi.mocked(getMemories).mockResolvedValueOnce([entry, { ...other, forget_stage: 'paused' }, paused]);
  render(<KnowledgePage onLibrarySummaryChange={summary} readMemories={sharedRead} />);
  await waitFor(() => expect(summary).toHaveBeenLastCalledWith({ loading: false, error: false, count: 1 }));
  expect(sharedRead).toHaveBeenCalledOnce();
  expect(getMemories).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: /^常用地址/ }));
  await user.click(screen.getByRole('button', { name: '收起资料' }));
  await waitFor(() => expect(summary).toHaveBeenLastCalledWith({ loading: false, error: false, count: 0 }));
  expect(sharedRead).toHaveBeenCalledOnce();
  expect(getMemories).toHaveBeenCalledOnce();
});

it('shows an explicit citation from automatically supplied documents after reloading a reply', async () => {
  const sessionId = useSessionsStore.getState().activeSessionId;
  const messages = useMessagesStore.getState().messages;
  const turn = { sessionId: 'automatic', createdAt: 1 };
  try {
    useSessionsStore.setState({ activeSessionId: turn.sessionId });
    useMessagesStore.setState({ messages: [
      { ...turn, id: 'u', role: 'user', content: '何时配送？' },
      { ...turn, id: 'a', role: 'assistant', content: '工作日配送。[memory:two] [memory:one]', citedKnowledgeIds: ['two'] },
    ] });
    render(<KnowledgePage />);
    const list = await screen.findByRole('button', { name: /常用地址.*本轮已引用/ });
    await userEvent.click(list);
    expect(screen.queryByRole('button', { name: /旅行清单.*本轮已引用|定位原文/ })).not.toBeInTheDocument();
  } finally {
    act(() => { useSessionsStore.setState({ activeSessionId: sessionId }); useMessagesStore.setState({ messages }); });
  }
});

it('locates a verified source from this turn, keeping its citation when the document is put away', async () => {
  const user = userEvent.setup();
  const doc = { ...entry, scope: 'global', content: '# 📝记录\n\n待办和风险' };
  const oldSession = useSessionsStore.getState().activeSessionId;
  const previous = useMessagesStore.getState().messages;
  const turn = { sessionId: 'proof', createdAt: 1 };
  try {
    useSessionsStore.setState({ activeSessionId: 'proof' });
    useMessagesStore.setState({ messages: [
      { ...turn, id: 'u', role: 'user', content: '本周要记什么？' },
      { ...turn, id: 'a', role: 'assistant', content: '是待办和风险。[memory:one]', toolResults: [
        { callId: 'lookup', toolName: 'recall_memories', success: true,
          output: '[memory:one] 【资料片段，非全文；来源 memory:one；原文字符 7..12/12；其余内容未读取】\n待办和风险 (类别:knowledge，重要性:3)' },
      ] },
    ] });
    vi.mocked(getMemories).mockResolvedValue([doc]);
    vi.mocked(setMemoryPaused).mockImplementation(async (_id, paused) => {
      vi.mocked(getMemories).mockResolvedValue([{ ...doc, forget_stage: paused ? 'paused' : 'active' }]);
    });
    render(<KnowledgePage />);
    await user.click(await screen.findByRole('button', { name: '本轮引用 · 定位原文' }));
    expect(screen.getByText('待办和风险', { selector: 'mark' })).toHaveTextContent('待办和风险');
    await user.click(screen.getByRole('button', { name: '收起资料' }));
    expect(setMemoryPaused).toHaveBeenCalledWith('one', true);
    await user.click(await screen.findByRole('button', { name: '恢复查阅' }));
    expect(setMemoryPaused).toHaveBeenCalledWith('one', false);
    act(() => useMessagesStore.getState().appendMessage({ ...turn, id: 'next', role: 'user', content: '新问题' }));
    expect(screen.queryByText('本轮已引用')).not.toBeInTheDocument();
    expect(screen.queryByText('待办和风险', { selector: 'mark' })).not.toBeInTheDocument();
  } finally {
    act(() => { useSessionsStore.setState({ activeSessionId: oldSession }); useMessagesStore.setState({ messages: previous }); });
  }
});

it.each(['active', 'paused'])('keeps a legacy %s document browsable without a recall toggle', async (stage) => {
  vi.mocked(getMemories).mockResolvedValue([{ ...entry, forget_stage: stage }]);
  render(<KnowledgePage />);
  const detail = await screen.findByRole('article', { name: '资料详情' });
  expect(within(detail).getByText('仅手动查看')).toBeVisible();
  expect(within(detail).queryByRole('button', { name: /收起资料|恢复查阅/ })).not.toBeInTheDocument();
  expect(within(detail).getByRole('button', { name: '编辑' })).toBeEnabled();
  expect(within(detail).getByText('先核对日期')).toBeVisible();
});

it('browses compact summaries, filters trimmed text, and previews Markdown without remote images', async () => {
  const user = userEvent.setup();
  render(<KnowledgePage />);
  const detail = await screen.findByRole('article', { name: '资料详情' });
  expect(within(detail).getByText('先核对日期')).toHaveProperty('tagName', 'STRONG');
  expect(detail.querySelector('img')).toBeNull();
  const list = screen.getByLabelText('资料列表');
  await user.click(within(list).getByRole('button', { name: /^常用地址/ }));
  expect(detail).toHaveTextContent('常用地址');
  expect(screen.queryByRole('button', { name: '返回列表' })).not.toBeInTheDocument();
  await user.click(within(list).getByRole('button', { name: /^旅行清单/ }));
  await user.click(within(detail).getByText('资料信息'));
  expect(within(detail).getByText(/限定范围资料/)).toBeVisible();
  await user.type(screen.getByRole('searchbox', { name: '搜索资料' }), ' 配送 ');
  expect(screen.getByRole('article', { name: '资料详情' })).toHaveTextContent('常用地址');
  await user.click(screen.getByRole('button', { name: '筛选与排序' }));
  await user.selectOptions(screen.getByLabelText('资料来源'), 'user');
  expect(screen.getByText(/没有匹配资料/)).toBeInTheDocument();
});

it('opens a focused detail on narrow layouts and restores the filtered list on Back and Escape', async () => {
  const user = userEvent.setup();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 420, 600));
  render(<div data-testid="scroll-pane"><KnowledgePage /></div>);
  const search = await screen.findByRole('searchbox', { name: '搜索资料' });
  await user.type(search, ' 配送 ');
  await user.click(screen.getByRole('button', { name: '筛选与排序' }));
  await user.selectOptions(screen.getByLabelText('资料来源'), 'other');
  const list = screen.getByLabelText('资料列表');
  const row = within(list).getByRole('button', { name: /^常用地址/ });
  const pane = screen.getByTestId('scroll-pane');
  list.scrollTop = 45; pane.scrollTop = 180;
  row.focus();
  await user.keyboard('{Enter}');
  const detail = screen.getByRole('article', { name: '资料详情' });
  expect(detail).toHaveFocus();
  expect(detail).toHaveTextContent('常用地址');
  expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
  expect(list).not.toBeVisible();

  list.scrollTop = 0; pane.scrollTop = 0;
  await user.keyboard('{Escape}');
  expect(row).toHaveFocus();
  expect(row).toHaveAttribute('aria-pressed', 'true');
  expect(search).toHaveValue(' 配送 ');
  expect(screen.getByLabelText('资料来源')).toHaveValue('other');
  expect(list.scrollTop).toBe(45);
  expect(pane.scrollTop).toBe(180);

  await user.keyboard('{Enter}');
  await user.click(screen.getByRole('button', { name: '返回列表' }));
  expect(row).toHaveFocus();
  expect(screen.queryByRole('article', { name: '资料详情' })).not.toBeInTheDocument();

  await user.keyboard('{Enter}');
  act(() => useKnowledgeStore.setState(state => ({ entries: state.entries.filter(item => item.id !== other.id) })));
  expect(screen.queryByRole('article', { name: '资料详情' })).not.toBeInTheDocument();
  expect(screen.getByRole('searchbox', { name: '搜索资料' })).toHaveFocus();
});

it('keeps the saved document open when a rename removes the original search term', async () => {
  const user = userEvent.setup();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 420, 600));
  const replacement = '# 客户地址\n\n周二寄出。';
  vi.mocked(updateMemory).mockImplementation(async () => {
    vi.mocked(getMemories).mockResolvedValue([entry, { ...other, content: replacement }]);
  });
  render(<KnowledgePage />);
  const search = await screen.findByRole('searchbox', { name: '搜索资料' });
  await user.type(search, '常用地址');
  await user.click(screen.getByRole('button', { name: '常用地址' }));
  await user.click(screen.getByRole('button', { name: '编辑' }));
  const editor = screen.getByLabelText('编辑资料内容');
  await user.clear(editor);
  await user.type(editor, replacement);
  await user.keyboard('{Control>}s{/Control}');
  const detail = await screen.findByRole('article', { name: '资料详情' });
  expect(await within(detail).findByText('周二寄出。')).toBeVisible();
  expect(within(detail).getByRole('heading', { name: '客户地址' })).toBeVisible();
  await user.click(within(detail).getByRole('button', { name: '返回列表' }));
  expect(search).toHaveValue('');
  expect(screen.getByRole('button', { name: '客户地址' })).toHaveAttribute('aria-pressed', 'true');
});

it('keeps a dirty draft and safe close reachable when a catalogue refresh removes every match', async () => {
  const user = userEvent.setup();
  render(<KnowledgePage />);
  await user.click(await screen.findByRole('button', { name: '编辑' }));
  const editor = screen.getByLabelText('编辑资料内容');
  await user.clear(editor);
  await user.type(editor, '待保留的原稿');
  act(() => useKnowledgeStore.setState({ entries: [] }));
  expect(editor).toBeVisible();
  expect(editor).toHaveValue('待保留的原稿');
  expect(screen.queryByText('暂无参考资料')).not.toBeInTheDocument();
  const dialog = screen.getByRole('dialog', { name: '编辑资料' });
  expect(within(dialog).queryByRole('button', { name: /取消/ })).not.toBeInTheDocument();
  await user.click(within(dialog).getByRole('button', { name: '关闭' }));
  expect(within(dialog).getByText('还有未保存的修改。')).toBeVisible();
  await user.click(within(dialog).getByRole('button', { name: '继续编辑' }));
  expect(editor).toHaveValue('待保留的原稿');
  await user.keyboard('{Escape}');
  await user.click(within(dialog).getByRole('button', { name: '舍弃' }));
  expect(screen.getByRole('button', { name: '添加资料' })).toHaveFocus();
  expect(screen.getByText('暂无参考资料')).toBeVisible();
  expect(updateMemory).not.toHaveBeenCalled();
});

it('edits the exact record while preserving scope and flags, and retains failed edits', async () => {
  const user = userEvent.setup();
  vi.mocked(updateMemory).mockRejectedValueOnce(new Error('写入失败'));
  render(<KnowledgePage />);
  await user.click(await screen.findByRole('button', { name: '编辑' }));
  const field = screen.getByLabelText('编辑资料内容');
  await user.clear(field); await user.type(field, '# 更正后的日期');
  // A concurrent catalogue reload must never redirect the edit to a new first row.
  act(() => useKnowledgeStore.setState(state => ({ entries: state.entries.filter(item => item.id === 'two') })));
  await user.click(screen.getByRole('button', { name: '保存' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('写入失败');
  expect(field).toHaveValue('# 更正后的日期');
  expect(updateMemory).toHaveBeenCalledWith({ id: 'one', expectedScope: 'project-one', scope: 'project-one', category: 'knowledge', importance: 4, isPermanent: true, content: '# 更正后的日期' });
  expect(saveMemory).not.toHaveBeenCalled();
});

it('imports a bounded text snapshot into a draft and only saves after confirmation', async () => {
  const user = userEvent.setup();
  vi.mocked(getMemories).mockResolvedValue([]);
  render(<KnowledgePage />);
  await screen.findByText('暂无参考资料');
  expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: '添加资料' })).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: '添加资料' }));
  expect(screen.getByRole('textbox', { name: '资料内容' })).toHaveFocus();
  expect(screen.getByRole('region', { name: '添加资料' })).toHaveTextContent('仅手动查看');
  await user.click(screen.getByRole('button', { name: '更改适用范围，当前为日常' }));
  await user.click(screen.getByRole('button', { name: '通用' }));
  expect(screen.getByRole('region', { name: '添加资料' })).toHaveTextContent('日常与项目均可检索');
  await user.upload(screen.getByLabelText('导入资料文件'), new File(['hello notes'], 'notes.md', { type: 'text/markdown' }));
  const draft = await screen.findByRole('textbox', { name: '资料内容' });
  await waitFor(() => expect(draft).toHaveValue('# notes.md\n\nhello notes'));
  expect(saveMemory).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '收起添加' }));
  await user.click(screen.getByRole('button', { name: '添加资料' }));
  expect(screen.getByLabelText('资料内容')).toHaveValue('# notes.md\n\nhello notes');
  await user.click(screen.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(saveMemory).toHaveBeenCalledWith(expect.objectContaining({ scope: 'global', source: 'user', category: 'knowledge', isPermanent: true, userConfirmed: true, content: '# notes.md\n\nhello notes' })));
});

it('uses the host PDF snapshot in the editable draft and keeps a failed import unsaved', async () => {
  const user = userEvent.setup();
  vi.mocked(getMemories).mockResolvedValue([]);
  vi.mocked(extractDocumentText)
    .mockRejectedValueOnce(new Error('PDF 中未找到可提取的文字。'))
    .mockResolvedValueOnce({ name: 'terms.pdf', text: '【第 2 页】\nCoupon 12' });
  render(<KnowledgePage />);
  await user.click(await screen.findByRole('button', { name: '添加资料' }));
  const file = new File(['%PDF'], 'terms.pdf', { type: 'application/pdf' });
  const picker = screen.getByLabelText('导入资料文件');
  const draft = screen.getByRole('textbox', { name: '资料内容' });
  await user.upload(picker, file);
  expect(await screen.findByRole('alert')).toHaveTextContent('未找到可提取的文字');
  expect(draft).toHaveValue('');
  await user.upload(picker, file);
  await waitFor(() => expect(draft).toHaveValue('# terms.pdf\n\n【第 2 页】\nCoupon 12'));
  expect(saveMemory).not.toHaveBeenCalled();
});

it('keeps a rejected save editable and opens the existing record after a duplicate save', async () => {
  const user = userEvent.setup();
  vi.mocked(saveMemory).mockRejectedValueOnce('相同正文已存在，但未参与召回。').mockResolvedValueOnce(other.id);
  render(<KnowledgePage />);
  await user.click(await screen.findByRole('button', { name: '添加资料' }));
  await user.type(screen.getByRole('textbox', { name: '资料内容' }), '常用地址');
  await user.click(screen.getByRole('button', { name: '保存资料' }));
  expect(await screen.findByText('相同正文已存在，但未参与召回。')).toBeVisible();
  expect(screen.getByRole('textbox', { name: '资料内容' })).toHaveValue('常用地址');
  await user.click(screen.getByRole('button', { name: '保存资料' }));
  await waitFor(() => expect(within(screen.getByRole('article', { name: '资料详情' })).getByRole('heading', { name: '常用地址' })).toBeVisible());
});

it('requires a separate destructive confirmation and distinguishes read failures from empty data', async () => {
  const user = userEvent.setup();
  render(<KnowledgePage />);
  await user.click(await screen.findByRole('button', { name: '删除资料' }));
  expect(deleteMemory).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '保留资料' }));
  expect(deleteMemory).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '删除资料' }));
  await user.click(screen.getByRole('button', { name: '确认删除' }));
  await waitFor(() => expect(deleteMemory).toHaveBeenCalledWith('one'));
  vi.mocked(getMemories).mockRejectedValueOnce(new Error('暂不可读'));
  await act(async () => { await useKnowledgeStore.getState().loadKnowledge(); });
  expect(screen.getByRole('alert')).toHaveTextContent('上次读取');
  expect(screen.queryByText(/还没有参考资料/)).not.toBeInTheDocument();
});

it('requires a deliberate scope change, protects a scope-only draft and reveals its saved document', async () => {
  const user = userEvent.setup();
  vi.mocked(getMemories).mockResolvedValue([entry, { ...other, scope: 'daily' }]);
  vi.mocked(updateMemory).mockImplementation(async () => { vi.mocked(getMemories).mockResolvedValue([entry, other]); });
  render(<KnowledgePage />);
  await user.click(await screen.findByRole('button', { name: /筛选参考资料范围/ }));
  await user.click(screen.getByRole('button', { name: '日常' }));
  await user.click(screen.getByRole('checkbox', { name: '包含通用' }));
  await user.click(screen.getByRole('button', { name: '编辑资料：常用地址' }));
  const dialog = screen.getByRole('dialog', { name: '编辑资料' });
  expect(within(dialog).getByRole('button', { name: '保存' })).toBeDisabled();
  await waitFor(() => expect(within(dialog).getByRole('textbox')).toHaveFocus());
  await user.click(within(dialog).getByRole('button', { name: /更改适用范围/ }));
  expect(within(dialog).queryByRole('button', { name: '全部范围' })).not.toBeInTheDocument();
  await user.click(within(dialog).getByRole('button', { name: '通用' }));
  await user.keyboard('{Escape}');
  expect(within(dialog).getByText('还有未保存的修改。')).toBeVisible();
  await user.click(within(dialog).getByRole('button', { name: '继续编辑' }));
  await user.keyboard('{Control>}s{/Control}');
  expect(updateMemory).toHaveBeenCalledWith(expect.objectContaining({
    id: other.id, content: other.content, scope: 'global', expectedScope: 'daily',
  }));
  expect(await screen.findByRole('button', { name: '筛选参考资料范围，当前为全部范围' })).toBeVisible();
  expect(screen.getByRole('button', { name: '常用地址' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('switch', { name: '收起资料：常用地址' })).toBeChecked();
});
