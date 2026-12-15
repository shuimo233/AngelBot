import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ToolActionApproval } from './ToolActionApproval';

const edit = {
  path: '笔记/周末读书会.md',
  old_string: '  - [ ] 准备书签\n',
  new_string: '  - [x] 准备书签\n<img src="invalid" onerror="unsafe()">\n' + '待办\n'.repeat(200) + '带投影线  ',
};

describe('edit_file approval', () => {
  it.each(['compact', 'stream'] as const)('opens exact inert snippets on demand and returns focus in the %s layout', async (layout) => {
    const user = userEvent.setup();
    const resolve = vi.fn();
    render(<ToolActionApproval layout={layout} toolName="edit_file"
      arguments={layout === 'compact' ? JSON.stringify(edit) : edit} onResolve={resolve} />);
    expect(screen.getByText('周末读书会.md')).toHaveAttribute('title', edit.path);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText(/准备书签/)).not.toBeInTheDocument();
    const preview = screen.getByRole('button', { name: '查看修改' });
    await user.click(preview);
    const dialog = screen.getByRole('dialog', { name: '修改预览 · ' + edit.path });
    const changes = within(dialog).getByRole('region', { name: '修改前后对照' });
    await waitFor(() => expect(changes).toHaveFocus());
    expect(Array.from(changes.querySelectorAll('pre'), el => el.textContent)).toEqual([edit.old_string, edit.new_string]);
    expect(changes.querySelector('img')).toBeNull();
    await user.keyboard('{Escape}');
    expect(dialog).not.toBeInTheDocument();
    expect(preview).toHaveFocus();
    expect(resolve).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: layout === 'compact' ? '允许一次' : '允许' }));
    expect(resolve.mock.calls).toEqual([['approved']]);
  });

  it('distinguishes deletion from a missing proposal and keeps rejection available when approval is blocked', async () => {
    const user = userEvent.setup();
    const resolve = vi.fn();
    const props = { toolName: 'edit_file', layout: 'compact' as const, onResolve: resolve };
    const { rerender } = render(<ToolActionApproval {...props} arguments={{ ...edit, new_string: '' }} approvalBlocked />);
    await user.click(screen.getByRole('button', { name: '查看修改' }));
    expect(screen.getByText('删除该片段')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '关闭预览' }));
    expect(screen.getByRole('button', { name: '允许一次' })).toBeDisabled();
    rerender(<ToolActionApproval {...props} arguments={{ path: edit.path, old_string: edit.old_string }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('无法预览本次修改');
    expect(screen.queryByRole('button', { name: '查看修改' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '允许一次' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '拒绝' }));
    expect(resolve.mock.calls).toEqual([['rejected']]);
  });
});
