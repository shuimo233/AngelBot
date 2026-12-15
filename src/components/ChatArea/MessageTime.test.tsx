import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { MessageTime } from './MessageTime';

it('groups persisted seconds with live milliseconds while keeping the full time keyboard accessible', async () => {
  const user = userEvent.setup();
  const stamp = Date.UTC(2026, 11, 10, 8, 36, 15);
  const { rerender } = render(<MessageTime timestamp={stamp} previous={stamp / 1000 - 3} fromUser={false} />);
  const control = screen.getByRole('button', { name: /^消息时间/ });
  expect(control).toHaveAttribute('data-repeat', 'true');
  expect(control.textContent).toBe('');
  await user.tab();
  await user.keyboard('{Enter}');
  expect(control).toHaveAttribute('aria-expanded', 'true');
  expect(control).toHaveTextContent(/:36:15/);
  expect(control.querySelector('time')).toHaveAttribute('datetime', new Date(stamp).toISOString());
  await user.keyboard('{Escape}');
  expect(control).toHaveAttribute('aria-expanded', 'false');
  rerender(<MessageTime timestamp={stamp / 1000} previous={stamp - 60_000} fromUser />);
  expect(control).not.toHaveAttribute('data-repeat');
  expect(control).toHaveTextContent(/你 · /);
});
