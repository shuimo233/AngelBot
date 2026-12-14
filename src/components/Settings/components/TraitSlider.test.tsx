import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { TraitSlider } from './TraitSlider';

it.each([
  ['tone', '语气', '温和', '冷静'],
  ['verbosity', '回复详略', '简洁', '详尽'],
  ['formality', '用语风格', '正式', '口语化'],
  ['humor', '幽默感', '少开玩笑', '多开玩笑'],
  ['dependence', '互动主动性', '以回应为主', '主动交流'],
  ['intimacy', '交流熟悉度', '保持专业距离', '像朋友一样交流'],
  ['patience', '卡点解释', '直答卡点', '分步解释'],
] as const)('describes the unchanged directions and values for %s', (name, title, left, right) => {
  const onChange = vi.fn();
  const { rerender } = render(<TraitSlider name={name} value={0} onChange={onChange} />);
  const slider = screen.getByRole('slider', { name: title });
  expect(slider).not.toHaveClass('settings-range');
  expect(slider).toHaveAccessibleDescription(`向左偏向${left}，向右偏向${right}。`);
  expect(slider).toHaveAttribute('aria-valuetext', '不额外偏向（0）');
  expect(slider.style.getPropertyValue('--range-fill')).toBe('50%');

  fireEvent.change(slider, { target: { value: '-5' } });
  expect(onChange).toHaveBeenCalledWith(-5);
  rerender(<TraitSlider name={name} value={-5} onChange={onChange} />);
  expect(slider).toHaveValue('-5');
  expect(slider.style.getPropertyValue('--range-fill')).toBe('0%');
  expect(slider).toHaveAttribute('aria-valuetext', `明显偏向${left}（-5）`);

  rerender(<TraitSlider name={name} value={2} onChange={onChange} />);
  expect(slider).toHaveAttribute('aria-valuetext', `偏向${right}（+2）`);
});
