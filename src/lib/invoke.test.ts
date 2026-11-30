import { afterEach, describe, expect, it, vi } from 'vitest';

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: tauriMocks.invoke }));

import { invoke } from './invoke';
import { getContextUsage } from './commands/session';
import { getSessionUsage } from './commands/usage';

describe('invoke runtime routing', () => {
  afterEach(() => {
    tauriMocks.invoke.mockReset();
    delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  it('uses native Tauri IPC inside a development WebView', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
    tauriMocks.invoke.mockResolvedValue({ live: true });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await expect(invoke('send_message', { sessionId: 'live-session' })).resolves.toEqual({ live: true });

    expect(tauriMocks.invoke).toHaveBeenCalledWith('send_message', { sessionId: 'live-session' });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('uses the native session argument for both chat usage reads', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    const context = { estimatedTokens: 37 };
    const usage = [{ prompt_tokens: 37, completion_tokens: 3 }];
    tauriMocks.invoke.mockResolvedValueOnce(context).mockResolvedValueOnce(usage);

    await expect(getContextUsage('active-session')).resolves.toBe(context);
    await expect(getSessionUsage('active-session')).resolves.toBe(usage);
    expect(tauriMocks.invoke).toHaveBeenNthCalledWith(1, 'get_context_usage', { sessionId: 'active-session' });
    expect(tauriMocks.invoke).toHaveBeenNthCalledWith(2, 'get_session_usage', { sessionId: 'active-session' });
  });
});
