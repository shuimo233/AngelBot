/**
 * MCP server commands - typed wrappers around Tauri IPC
 */
import { invoke } from '../invoke';
import { MCP_CONFIGURATION_CHANGED_EVENT } from '../mcp-events';
import type { McpServer } from '$types';

/** A local MCP process status, separate from whether a workspace may use it. */
export type McpServerStatus = {
  server_id: string;
  status: 'stopped' | 'starting' | 'running' | 'error';
  error: string | null;
  tools_count: number | null;
};

/** Discovery data is untrusted metadata; the UI never treats it as instructions. */
export type McpTool = {
  name: string;
  description: string;
  inputSchema: unknown;
};

export async function getMcpServers(): Promise<McpServer[]> {
  return invoke<McpServer[]>('get_mcp_servers');
}

function notifyMcpConfigurationChanged() {
  window.dispatchEvent(new Event(MCP_CONFIGURATION_CHANGED_EVENT));
}

export async function saveMcpServer(server: McpServer): Promise<void> {
  await invoke<void>('save_mcp_server', { server });
  notifyMcpConfigurationChanged();
}

export async function prepareBrowserMcp(sessionId: string): Promise<Pick<McpServer, 'id' | 'name' | 'command' | 'args'>> {
  return invoke('prepare_browser_mcp', { sessionId });
}

export type BrowserCleanupPreview = {
  cutoff: number;
  fingerprint: string;
  fileCount: number;
  bytes: number;
  eligibleFiles: number;
  files: string[];
};

export type BrowserCleanupResult = {
  deletedFiles: number;
  deletedBytes: number;
  remainingFiles: number;
  partial: boolean;
};

export async function previewBrowserCleanup(): Promise<BrowserCleanupPreview> {
  return invoke('preview_browser_cleanup');
}

export async function clearBrowserTempFiles(preview: Pick<BrowserCleanupPreview, 'cutoff' | 'fingerprint'>): Promise<BrowserCleanupResult> {
  return invoke('clear_browser_temp_files', { request: { cutoff: preview.cutoff, fingerprint: preview.fingerprint } });
}

/** Write-only credential commands. Neither command returns a stored value. */
export async function setMcpEnvVar(serverId: string, key: string, value: string): Promise<void> {
  await invoke<void>('set_mcp_env_var', { serverId, key, value });
  notifyMcpConfigurationChanged();
}

export async function removeMcpEnvVar(serverId: string, key: string): Promise<void> {
  await invoke<void>('remove_mcp_env_var', { serverId, key });
  notifyMcpConfigurationChanged();
}

/** Recovery when a service's saved environment cannot be read. */
export async function clearMcpEnv(serverId: string): Promise<void> {
  await invoke<void>('clear_mcp_env', { serverId });
  notifyMcpConfigurationChanged();
}

export async function deleteMcpServer(id: string): Promise<void> {
  await invoke<void>('delete_mcp_server', { id });
  notifyMcpConfigurationChanged();
}

/** Explicit user-owned lifecycle controls for a configured MCP service. */
export async function startMcpServer(serverId: string): Promise<McpServerStatus> {
  return invoke<McpServerStatus>('start_mcp_server', { serverId });
}

export async function stopMcpServer(serverId: string): Promise<McpServerStatus> {
  return invoke<McpServerStatus>('stop_mcp_server', { serverId });
}

export async function getMcpServerStatus(serverId: string): Promise<McpServerStatus> {
  return invoke<McpServerStatus>('get_mcp_server_status', { serverId });
}

export async function listMcpTools(serverId: string): Promise<McpTool[]> {
  return invoke<McpTool[]>('list_mcp_tools', { serverId });
}

export async function refreshMcpTools(serverId: string): Promise<McpTool[]> {
  return invoke<McpTool[]>('refresh_mcp_tools', { serverId });
}

export async function testApiConnection(url: string, apiKey?: string, provider?: string): Promise<boolean> {
  return invoke<boolean>('test_api_connection', { url, apiKey, provider });
}

export async function checkOllama(): Promise<boolean> {
  return invoke<boolean>('check_ollama');
}
