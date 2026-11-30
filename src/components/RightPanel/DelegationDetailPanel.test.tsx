import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkspaceDelegationDetail, type WorkspaceDelegationDetail } from '$lib/commands/workspace-activity';
import { DelegationDetailPanel } from './DelegationDetailPanel';
import * as diffBuilder from './delegation-diff';

vi.mock('$lib/commands/workspace-activity', async importOriginal => ({
  ...await importOriginal<typeof import('$lib/commands/workspace-activity')>(),
  getWorkspaceDelegationDetail: vi.fn(),
}));

const detail: WorkspaceDelegationDetail = {
  delegationId: 'd1', files: ['src/export.ts', 'image.png'], handoffStatus: 'confirmation_pending',
  item: { id: 'd1', goal: '修复导出', status: 'awaitingConfirmation', activity: null, summary: null,
    reviewerStatus: 'passed', updatedAt: 12, keyFacts: [], evidenceCount: 1, milestonesTotal: 0,
    milestonesCompleted: 0, verificationsTotal: 0, verificationsPassed: 0 },
  approval: { messageId: 'm1', callId: 'c1' },
  previews: [{ path: 'src/export.ts', before: 'let a;\nold();', after: 'let a;\nnewCall();' }],
};
const props = () => ({ workspaceId: 'w', sessionId: 's', delegationId: 'd1',
  onBack: vi.fn(), onReview: vi.fn(), onApply: vi.fn().mockResolvedValue(undefined) });

describe('DelegationDetailPanel', () => {
  beforeEach(() => vi.resetAllMocks());

  it('lets the reader switch whole versions in one pane when comparison exceeds its budget', async () => {
    const fallback = vi.spyOn(diffBuilder, 'buildDelegationDiff').mockReturnValue(null);
    try {
      vi.mocked(getWorkspaceDelegationDetail).mockResolvedValue(detail);
      render(<DelegationDetailPanel {...props()} />);
      expect(await screen.findByRole('button', { name: '改动前' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByLabelText('文件源码')).toHaveTextContent('old');
      await userEvent.click(screen.getByRole('button', { name: '改动后' }));
      expect(screen.getByLabelText('文件源码')).toHaveTextContent('newCall');
      expect(screen.getByLabelText('文件源码')).not.toHaveTextContent('old');
    } finally { fallback.mockRestore(); }
  });

  it.each([400, 500])('opens directly at a change near the end of a %i-line file', async size => {
    const lines = Array.from({ length: size }, (_, i) => `entry_${i + 1};`);
    const after = [...lines];
    after[size - 3] = 'revised;';
    vi.mocked(getWorkspaceDelegationDetail).mockResolvedValue({
      ...detail, previews: [{ path: 'src/export.ts', before: lines.join('\n'), after: after.join('\n') }],
    });
    render(<DelegationDetailPanel {...props()} />);
    const diff = await screen.findByLabelText('文件改动');
    expect(Array.from(diff.querySelectorAll('code'), row => row.textContent?.trim())).toEqual([
      ...lines.slice(size - 6, size - 3), `− ${lines[size - 3]}`, '+ revised;', ...lines.slice(size - 2),
    ]);
    expect(screen.queryByRole('button', { name: /下一处/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '文件内容' }));
    const source = screen.getByLabelText('文件源码');
    expect(source).toHaveTextContent('entry_1;');
    expect(source).toHaveTextContent(`entry_${size};`);
    expect(source).toHaveTextContent('revised;');
  });

  it('navigates between distant changes without scrolling through the unchanged middle', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `entry_${i + 1};`);
    const after = [...lines];
    after[7] = 'first_edit;';
    after[38] = 'second_edit;';
    vi.mocked(getWorkspaceDelegationDetail).mockResolvedValue({
      ...detail, previews: [{ path: 'src/export.ts', before: lines.join('\n'), after: after.join('\n') }],
    });
    const user = userEvent.setup();
    render(<DelegationDetailPanel {...props()} />);
    const read = () => screen.getByLabelText('文件改动');
    await screen.findByLabelText('文件改动');
    const previous = screen.getByRole('button', { name: /上一处/ });
    const next = screen.getByRole('button', { name: /下一处/ });
    expect(previous).toBeDisabled();
    expect(read()).toHaveTextContent('first_edit;');
    expect(read()).not.toHaveTextContent('second_edit;');
    await user.click(next);
    expect(next).toBeDisabled();
    expect(read()).toHaveTextContent('second_edit;');
    expect(read()).not.toHaveTextContent('entry_25;');
    await user.click(previous);
    expect(previous).toBeDisabled();
    expect(read()).toHaveTextContent('first_edit;');
  });

  it('shows one line number per diff row after additions and deletions shift the file', async () => {
    vi.mocked(getWorkspaceDelegationDetail).mockResolvedValue({
      ...detail, previews: [{ path: 'src/export.ts', before: 'first\noldA\noldB\nkept\nlast\n', after: 'first\nkept\nnew\nlast\n' }],
    });
    render(<DelegationDetailPanel {...props()} />);
    const diff = await screen.findByLabelText('文件改动');
    expect(Array.from(diff.children, row => [
      ...Array.from(row.querySelectorAll('span'), number => number.textContent),
      row.querySelector('code')?.textContent?.trim(),
    ])).toEqual([
      ['1', 'first'], ['2', '− oldA'], ['3', '− oldB'], ['2', 'kept'], ['3', '+ new'], ['4', 'last'],
    ]);
  });

  it('opens scoped evidence, compares versions, and uses the exact pending call to apply', async () => {
    const user = userEvent.setup();
    const handlers = props();
    const image: WorkspaceDelegationDetail = {
      ...detail, previews: [], previewIssue: { path: 'image.png', reason: 'binary' },
    };
    vi.mocked(getWorkspaceDelegationDetail).mockResolvedValueOnce(detail).mockResolvedValueOnce(image).mockResolvedValue({
      ...image, handoffStatus: 'materialized', approval: null,
    });
    render(<DelegationDetailPanel {...handlers} />);
    expect(await screen.findByText('修复导出')).toBeVisible();
    expect(getWorkspaceDelegationDetail).toHaveBeenCalledWith('w', 's', 'd1', undefined);
    expect(screen.getByText('− old();')).toBeVisible();
    expect(screen.getByText('+ newCall();')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '文件内容' }));
    expect(screen.getByLabelText('文件源码')).toHaveTextContent('newCall');
    await user.click(screen.getByRole('button', { name: 'image.png' }));
    expect(await screen.findByText('二进制文件，无法显示文本预览。')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '在对话中查看' }));
    expect(handlers.onReview).toHaveBeenCalledWith('m1', 'c1');
    await user.click(screen.getByRole('button', { name: '写入全部 2 个文件' }));
    expect(handlers.onApply).toHaveBeenCalledWith('m1', 'c1');
    expect(await screen.findByText('已写入项目')).toBeVisible();
    expect(screen.queryByRole('button', { name: '写入全部 2 个文件' })).toBeNull();
  });

  it('reads the selected seventh file, ignores a late sixth response, and applies the whole delivery once', async () => {
    const files = Array.from({ length: 7 }, (_, i) => `src/part-${i + 1}.ts`);
    const snapshot = (path: string): WorkspaceDelegationDetail => ({
      ...detail, files, previews: [{ path, before: 'before', after: `updated ${path}` }],
    });
    let finishSixth!: (result: WorkspaceDelegationDetail) => void;
    let finishSeventh!: (result: WorkspaceDelegationDetail) => void;
    let applied = false;
    vi.mocked(getWorkspaceDelegationDetail).mockImplementation(async (_w, _s, _id, path) => {
      if (applied) return { ...snapshot(files[6]), approval: null, handoffStatus: 'materialized' };
      if (path === files[5]) return new Promise(resolve => { finishSixth = resolve; });
      if (path === files[6]) return new Promise(resolve => { finishSeventh = resolve; });
      return snapshot(files[0]);
    });
    const handlers = props();
    handlers.onApply.mockImplementation(async () => { applied = true; });
    const user = userEvent.setup();
    render(<DelegationDetailPanel {...handlers} />);
    await screen.findByText(`+ updated ${files[0]}`);
    await user.click(screen.getByRole('button', { name: files[5] }));
    await user.click(screen.getByRole('button', { name: files[6] }));
    expect(screen.getByText('正在读取文件…')).toBeVisible();
    expect(screen.queryByLabelText('文件改动')).toBeNull();
    expect(vi.mocked(getWorkspaceDelegationDetail).mock.calls.map(args => args[3])).toEqual([undefined, files[5], files[6]]);
    await act(async () => { finishSeventh(snapshot(files[6])); });
    await act(async () => { finishSixth(snapshot(files[5])); });
    expect(screen.getByLabelText('文件改动')).toHaveTextContent(`updated ${files[6]}`);
    expect(screen.getByLabelText('文件改动')).not.toHaveTextContent(files[5]);
    await user.click(screen.getByRole('button', { name: '写入全部 7 个文件' }));
    expect(handlers.onApply).toHaveBeenCalledTimes(1);
    expect(handlers.onApply).toHaveBeenCalledWith('m1', 'c1');
    expect(await screen.findByText('已写入项目')).toBeVisible();
  });

  it('explains a size limit and retries an unavailable snapshot at the selected path', async () => {
    const user = userEvent.setup();
    vi.mocked(getWorkspaceDelegationDetail).mockResolvedValueOnce({
      ...detail, previews: [], previewIssue: { path: detail.files[0], reason: 'too_large' },
    }).mockResolvedValueOnce({
      ...detail, previews: [], previewIssue: { path: 'image.png', reason: 'unavailable' },
    }).mockResolvedValueOnce({
      ...detail, previews: [], previewIssue: { path: 'image.png', reason: 'missing' },
    });
    render(<DelegationDetailPanel {...props()} />);
    expect(await screen.findByText(/文件超过 32 KiB/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'image.png' }));
    await user.click(await screen.findByRole('button', { name: '重读文件' }));
    expect(await screen.findByText('审校快照中找不到此文件。')).toBeVisible();
    expect(getWorkspaceDelegationDetail).toHaveBeenLastCalledWith('w', 's', 'd1', 'image.png');
  });

  it('drops the prior approval while opening a different task and retries failed reads', async () => {
    const user = userEvent.setup();
    vi.mocked(getWorkspaceDelegationDetail).mockResolvedValueOnce({ ...detail, files: ['src/export.ts'] }).mockRejectedValueOnce(new Error('gone'))
      .mockResolvedValueOnce({ ...detail, delegationId: 'd2', handoffStatus: null, files: [], approval: null, previews: [],
        item: { ...detail.item, id: 'd2', goal: '整理笔记', status: 'running', reviewerStatus: null } });
    const handlers = props();
    const { rerender } = render(<DelegationDetailPanel {...handlers} />);
    await screen.findByRole('button', { name: '写入项目' });
    rerender(<DelegationDetailPanel {...handlers} delegationId="d2" />);
    expect(screen.queryByRole('button', { name: '写入项目' })).toBeNull();
    await user.click(await screen.findByRole('button', { name: '重新读取' }));
    await waitFor(() => expect(screen.getByText('整理笔记')).toBeVisible());
    expect(screen.queryByLabelText('改动文件')).toBeNull();
  });

  it('reloads the file list and clears the old approval when a selected path leaves the delivery', async () => {
    const files = Array.from({ length: 7 }, (_, i) => `part-${i + 1}.ts`);
    const own = (path: string) => [{ path, before: 'draft', after: 'reviewed' }];
    vi.mocked(getWorkspaceDelegationDetail).mockResolvedValueOnce({ ...detail, files, previews: own(files[0]) })
      .mockRejectedValueOnce(new Error('文件不在审校清单中'))
      .mockResolvedValueOnce({ ...detail, files: [files[1]], previews: own(files[1]), approval: null, handoffStatus: null });
    const user = userEvent.setup();
    render(<DelegationDetailPanel {...props()} />);
    await user.click(await screen.findByRole('button', { name: files[6] }));
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.queryByRole('button', { name: /写入/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: '重新读取' }));
    expect(await screen.findByText(files[1])).toBeVisible();
    expect(screen.queryByText(files[6])).toBeNull();
    expect(screen.queryByRole('button', { name: /写入/ })).toBeNull();
    expect(vi.mocked(getWorkspaceDelegationDetail).mock.calls.map(args => args[3])).toEqual([undefined, files[6], undefined]);
  });
});
