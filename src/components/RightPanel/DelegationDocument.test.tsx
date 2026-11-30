import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkspaceDelegationDetail, type WorkspaceDelegationDetail } from '$lib/commands/workspace-activity';
import { DelegationDetailPanel } from './DelegationDetailPanel';

vi.mock('$lib/commands/workspace-activity', async importOriginal => ({
  ...await importOriginal<typeof import('$lib/commands/workspace-activity')>(),
  getWorkspaceDelegationDetail: vi.fn(),
}));

function openDocument(path: string, before: string, after: string | null, applied = false) {
  const onApply = vi.fn(async () => { applied = true; });
  vi.mocked(getWorkspaceDelegationDetail).mockImplementation(async () => ({
    delegationId: 'doc', files: [path], approval: applied ? null : { messageId: 'msg', callId: 'write' },
    handoffStatus: applied ? 'materialized' : 'confirmation_pending', previews: [{ path, before, after }],
    item: { id: 'doc', goal: '整理日报', status: applied ? 'completed' : 'awaitingConfirmation', activity: null,
      reviewerStatus: 'passed', summary: null, updatedAt: 1, keyFacts: [], milestonesTotal: 0, milestonesCompleted: 0,
      verificationsTotal: 0, verificationsPassed: 0, evidenceCount: 1 },
  } satisfies WorkspaceDelegationDetail));
  render(<DelegationDetailPanel workspaceId="w" sessionId="s" delegationId="doc"
    onBack={vi.fn()} onReview={vi.fn()} onApply={onApply} />);
  return onApply;
}

describe('delegated document reading', () => {
  beforeEach(() => vi.resetAllMocks());

  it('reviews a pending Markdown diff and opens the rendered result after the write receipt', async () => {
    const user = userEvent.setup();
    const onApply = openDocument('notes/report.MARKDOWN', '# 昨日', '# 周报\n\n- 已交付');
    expect(await screen.findByLabelText('文件改动')).toHaveTextContent('+ # 周报');
    expect(screen.queryByLabelText('Markdown 阅读预览')).toBeNull();
    await user.click(screen.getByRole('button', { name: '写入项目' }));
    expect(onApply).toHaveBeenCalledWith('msg', 'write');
    const document = await screen.findByLabelText('Markdown 阅读预览');
    expect(within(document).getByRole('heading', { name: '周报' })).toBeVisible();
    expect(within(document).getByRole('listitem')).toHaveTextContent('已交付');
    await user.click(screen.getByRole('button', { name: '源码' }));
    expect(screen.getByLabelText('文件原文')).toHaveTextContent('# 周报');
    await user.click(screen.getByRole('button', { name: '改动对比' }));
    expect(screen.getByLabelText('文件改动')).toHaveTextContent('− # 昨日');
  });

  it('renders delivered HTML in the offline reader, including when full versions are required for comparison', async () => {
    const user = userEvent.setup();
    const old = '<p>旧段落</p>\n'.repeat(400);
    const html = '<article><h1>交付摘要</h1><img src="chart.png" alt="图表"><a href="more.html">更多</a></article>\n' + '<p>新段落</p>\n'.repeat(400);
    openDocument('report.HTM', old, html, true);
    const frame = await screen.findByTitle('HTML 阅读预览');
    expect(frame).toHaveAttribute('sandbox', '');
    const parsed = new DOMParser().parseFromString(frame.getAttribute('srcdoc')!, 'text/html');
    expect(parsed.querySelector('meta[http-equiv]')?.getAttribute('content')).toContain("default-src 'none'");
    expect(parsed.querySelector('article')?.textContent).toBe('交付摘要图表更多');
    expect(parsed.querySelector('img, [href], [src]')).toBeNull();
    await user.click(screen.getByRole('button', { name: '改动对比' }));
    expect(screen.getByRole('button', { name: '改动后' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: '改动前' }));
    expect(screen.getByLabelText('文件原文')).toHaveTextContent('旧段落');
    await user.click(screen.getByRole('button', { name: '阅读' }));
    expect(screen.getByTitle('HTML 阅读预览')).toBeVisible();
  });

  it('labels the previous contents of a deleted document and keeps the reader out of the delivered view', async () => {
    openDocument('retired.md', '# 已归档', null, true);
    expect(await screen.findByRole('button', { name: '删除前内容' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: '阅读' })).toBeNull();
    expect(screen.getByLabelText('文件原文')).toHaveTextContent('# 已归档');
  });
});
