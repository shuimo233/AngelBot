import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { MessageMarkdown } from './MessageMarkdown';

const day = '![白昼](https://images.example/day.png)';
const night = '![月夜](https://images.example/night.png)';
const audio = '[片头试听](https://media.example/test.WAV?v=2)';
const video = '[色彩测试](https://media.example/test.webm)';

describe('conversation media', () => {
  it('keeps adjacent pictures together and returns to the same trigger after optional zoom and navigation', async () => {
    const user = userEvent.setup();
    const text = day + '\n\n' + night;
    const { container, rerender } = render(<MessageMarkdown content={text} />);
    expect(container.querySelectorAll('.message-media-grid')).toHaveLength(1);
    const opener = screen.getByRole('button', { name: '查看大图 白昼' });
    await user.click(opener);
    const dialog = within(screen.getByRole('dialog'));
    await waitFor(() => expect(dialog.getByRole('button', { name: '关闭' })).toHaveFocus());
    await user.keyboard('{ArrowRight}');
    expect(dialog.getByRole('img', { name: '月夜' })).toHaveAttribute('src', 'https://images.example/night.png');
    await user.click(dialog.getByRole('button', { name: '原始尺寸' }));
    expect(dialog.getByRole('region')).toHaveAttribute('data-original', 'true');
    rerender(<MessageMarkdown content={text + '\n\n' + day} />);
    expect(dialog.getByText('2 / 2')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: '下一张' }));
    expect(dialog.getByRole('region')).toHaveAttribute('data-original', 'false');
    expect(dialog.getByRole('img', { name: '白昼' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(opener).toHaveFocus());
    expect(container.querySelectorAll('.message-picture')).toHaveLength(3);
  });

  it('preserves inline links and keeps text between images, including after a failed load', () => {
    const { container } = render(<MessageMarkdown content={day + '\n\n图例 ' + night + '\n\n[' + day + '](https://images.example)\n\n' + night} />);
    expect(container.querySelectorAll('.message-media-grid')).toHaveLength(2);
    expect(container.querySelector('a img')).toHaveAttribute('alt', '白昼');
    expect(container.querySelector('a button')).toBeNull();
    fireEvent.error(screen.getAllByRole('img', { name: '白昼' })[0]);
    expect(screen.getByText('图片未能加载 · 白昼')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '查看大图 月夜' })).toBeInTheDocument();
  });

  it('routes session pictures explicitly without merging them into a remote gallery', async () => {
    const user = userEvent.setup();
    const locate = vi.fn();
    const local = '![本地图](angelbot-file:results/day.png)';
    const { container, rerender } = render(<MessageMarkdown content={local + '\n\n' + night + '\n\n' + local} />);
    container.addEventListener('angelbot:locate-file', locate);
    expect(container.querySelectorAll('img')).toHaveLength(1);
    const links = screen.getAllByRole('button', { name: '在工作台中定位 results/day.png' });
    expect(links).toHaveLength(2);
    expect(locate).not.toHaveBeenCalled();
    await user.click(links[0]);
    expect(locate).toHaveBeenCalledWith(expect.objectContaining({ detail: { path: 'results/day.png' } }));
    rerender(<MessageMarkdown allowWorkspaceLinks={false} content={local} />);
    expect(container.querySelector('button,img')).toBeNull();
  });

  it('never downloads embedded content when reading a workspace document', () => {
    const { container } = render(<MessageMarkdown filePreview content={[day, night, audio, video].join('\n\n')} />);
    expect(container.querySelector('a,button,img,audio,video')).toBeNull();
    expect(screen.getByText('图片：白昼')).toBeInTheDocument();
  });

  it('loads a standalone recording only on request, handles failure and closes playback', async () => {
    const user = userEvent.setup();
    const { container } = render(<MessageMarkdown content={[audio, video, '参考 ' + audio].join('\n\n')} />);
    expect(container.querySelector('audio,video')).toBeNull();
    expect(screen.getByRole('link', { name: '片头试听' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '打开原链接 片头试听' })).toHaveAttribute('href', 'https://media.example/test.WAV?v=2');
    const play = screen.getByRole('button', { name: '播放音频 片头试听' });
    await user.click(play);
    const player = screen.getByLabelText('片头试听', { selector: 'audio' });
    expect(player).toHaveAttribute('controls');
    fireEvent.error(player);
    expect(screen.getByRole('status')).toHaveTextContent('暂时无法播放');
    await user.keyboard('{Escape}');
    await user.click(play);
    expect(document.querySelector('audio')).toHaveAttribute('src', 'https://media.example/test.WAV?v=2');
    await user.click(screen.getByRole('button', { name: '关闭' }));
    await user.click(screen.getByRole('button', { name: '播放视频 色彩测试' }));
    expect(document.querySelector('audio')).toBeNull();
    expect(document.querySelector('video')).toHaveAttribute('controls');
    await user.keyboard('{Escape}');
    expect(document.querySelector('video')).toBeNull();
  });

  it('does not make local paths, credentials or arbitrary query strings playable', () => {
    const { container } = render(<MessageMarkdown content={[
      '![blocked](file:///test.png)', '![private](https://user:secret@example.invalid/test.png)',
      '[文件](angelbot-file:test.wav)', '[页面](https://example.invalid/page?to=a.mp3)',
      '[视频](https://user:secret@example.invalid/test.webm)',
    ].join('\n\n')} />);
    expect(container.querySelector('.message-media-link,img,video,audio')).toBeNull();
  });
});
