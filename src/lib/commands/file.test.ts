import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '../invoke';

vi.mock('../invoke', () => ({
  invoke: vi.fn(),
}));

import {
  getSessionFileAccess,
  getWorkDir,
  readSessionPng,
  setSessionReadDirs,
  setWorkDir,
  saveSessionFile,
} from './file';

describe('file command IPC contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invoke).mockResolvedValue(undefined);
  });

  it('uses Tauri camelCase argument names for session-scoped file commands', async () => {
    await getWorkDir('session-1');
    await setWorkDir('session-1', 'D:/Projects/test');
    await getSessionFileAccess('session-1');
    await setSessionReadDirs('session-1', ['D:/Projects/read-only']);
    vi.mocked(invoke).mockResolvedValueOnce({ status: 'cancelled' });
    await expect(saveSessionFile('session-1', '清单.csv')).resolves.toEqual({ status: 'cancelled' });

    expect(invoke).toHaveBeenNthCalledWith(1, 'get_work_dir', { sessionId: 'session-1' });
    expect(invoke).toHaveBeenNthCalledWith(2, 'set_work_dir', {
      sessionId: 'session-1',
      workDir: 'D:/Projects/test',
    });
    expect(invoke).toHaveBeenNthCalledWith(3, 'get_session_file_access', { sessionId: 'session-1' });
    expect(invoke).toHaveBeenNthCalledWith(4, 'set_session_read_dirs', {
      sessionId: 'session-1',
      directories: ['D:/Projects/read-only'],
    });
    expect(invoke).toHaveBeenNthCalledWith(5, 'save_session_file', { sessionId: 'session-1', path: '清单.csv' });
  });

  it('only accepts a bounded inline PNG and propagates native failures as errors', async () => {
    const preview = {
      dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      width: 1, height: 1,
    };
    const read = () => readSessionPng('s1', '图表/结果.png');
    vi.mocked(invoke).mockResolvedValueOnce(preview);
    await expect(read()).resolves.toEqual(preview);
    expect(invoke).toHaveBeenCalledWith('read_session_png', { sessionId: 's1', path: '图表/结果.png' });
    for (const change of [{ dataUrl: 'https://example.invalid/remote.png' }, { width: 0 }, { width: 8192, height: 8192 }]) {
      vi.mocked(invoke).mockResolvedValueOnce({ ...preview, ...change });
      await expect(read()).rejects.toThrow('未收到有效的 PNG');
    }
    vi.mocked(invoke).mockRejectedValueOnce('图片超过 16 MiB，无法预览。');
    await expect(read()).rejects.toThrow('图片超过 16 MiB');
  });

  it('rejects invalid save receipts without retrying a possibly completed export', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ status: 'saved', name: '../secret', bytes: 1 });
    await expect(saveSessionFile('session-1', '清单.csv')).rejects.toThrow('未能确认另存结果');
    expect(invoke).toHaveBeenCalledTimes(1);
    vi.mocked(invoke).mockResolvedValueOnce({ status: 'saved', name: 'empty.csv', bytes: 0 });
    await expect(saveSessionFile('session-1', 'empty.csv')).resolves.toEqual({ status: 'saved', name: 'empty.csv', bytes: 0 });
  });
});
