import { useState } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SingleFieldEditorDialog } from './index';

function renderEditor(onSave: (value: string) => Promise<void>) {
  function Fixture() {
    const [open, setOpen] = useState(false);
    return <>
      <button onClick={() => setOpen(true)}>打开编辑</button>
      <SingleFieldEditorDialog open={open} title="修改约定" label="约定内容" initialValue="原有约定"
        maxLength={100} onSave={onSave} onClose={() => setOpen(false)} />
    </>;
  }
  render(<Fixture />);
  const trigger = screen.getByRole('button', { name: '打开编辑' });
  const user = userEvent.setup();
  return { user, trigger };
}

describe('single-field editor dialog', () => {
  it('keeps the save and close controls in the header and restores focus after a pristine close', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const { user, trigger } = renderEditor(save);
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: '修改约定' });
    const input = within(dialog).getByRole('textbox', { name: '约定内容' });
    const saveButton = within(dialog).getByRole('button', { name: '保存' });
    const closeButton = within(dialog).getByRole('button', { name: '关闭' });
    expect(saveButton.closest('header')).toBe(closeButton.closest('header'));
    expect(saveButton.closest('header')).not.toBeNull();
    expect(saveButton).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: '取消' })).not.toBeInTheDocument();
    await waitFor(() => expect(input).toHaveFocus());
    await user.keyboard('{Escape}');
    expect(dialog).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(save).not.toHaveBeenCalled();
  });

  it('offers the three dirty-close decisions and preserves focus and text until discard is chosen', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const { user, trigger } = renderEditor(save);
    await user.click(trigger);
    const dialog = screen.getByRole('dialog');
    const input = within(dialog).getByRole('textbox');
    await user.type(input, '和未保存补充');
    await user.click(within(dialog).getByRole('button', { name: '关闭' }));
    const choice = within(dialog).getByRole('group', { name: '关闭编辑选项' });
    const continueButton = within(choice).getByRole('button', { name: '继续编辑' });
    expect(within(choice).getByRole('button', { name: '保存' })).toBeEnabled();
    expect(continueButton).toHaveFocus();
    await user.click(continueButton);
    expect(input).toHaveFocus();
    expect(input).toHaveValue('原有约定和未保存补充');
    await user.keyboard('{Escape}');
    await user.click(within(dialog).getByRole('button', { name: '舍弃' }));
    expect(dialog).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    await user.click(trigger);
    expect(screen.getByRole('textbox')).toHaveValue('原有约定');
    expect(save).not.toHaveBeenCalled();
  });

  it('deduplicates Ctrl+S, retains a rejected draft and closes only after a successful retry', async () => {
    let rejectSave: (reason: Error) => void = () => {};
    const pendingSave = new Promise<void>((_resolve, reject) => { rejectSave = reject; });
    const save = vi.fn().mockReturnValueOnce(pendingSave).mockResolvedValueOnce(undefined);
    const { user, trigger } = renderEditor(save);
    await user.click(trigger);
    const dialog = screen.getByRole('dialog');
    const input = within(dialog).getByRole('textbox');
    await user.type(input, '和新内容');
    await user.keyboard('{Control>}s{/Control}{Control>}s{/Control}');
    expect(save).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledWith('原有约定和新内容');
    expect(within(dialog).getByRole('button', { name: '正在保存' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(dialog).toBeInTheDocument();

    await act(async () => { rejectSave(new Error('磁盘暂时不可用')); });
    expect(within(dialog).getByRole('alert')).toHaveTextContent('磁盘暂时不可用');
    expect(input).toHaveAccessibleDescription('磁盘暂时不可用');
    expect(input).toHaveValue('原有约定和新内容');
    expect(input).toHaveFocus();
    await user.click(within(dialog).getByRole('button', { name: '关闭' }));
    await user.click(within(within(dialog).getByRole('group')).getByRole('button', { name: '保存' }));
    expect(save).toHaveBeenCalledTimes(2);
    expect(dialog).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
