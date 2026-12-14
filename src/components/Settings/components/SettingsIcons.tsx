import type { SettingsNavItem } from '../types';

// Inline SVG icons for Settings Navigation
// Using simple, consistent stroke-based icons

export const SettingsIcons = {
  personality: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="8" r="4" />
      <path d="M4 20c0-4 4-6 8-6s8 2 8 6" />
    </svg>
  ),
  api: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m12 2 9 5v10l-9 5-9-5V7l9-5Zm0 20V12m-9-5 9 5 9-5" />
    </svg>
  ),
  appearance: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </svg>
  ),
  memory: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3a7 7 0 0 0-7 7v4a4 4 0 0 0 4 4h1v3h4v-3h1a4 4 0 0 0 4-4v-4a7 7 0 0 0-7-7z" />
      <path d="M9 10h.01M15 10h.01M9 14h6" />
    </svg>
  ),
  mcp: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 3v5m6-5v5M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v4" />
    </svg>
  ),
  notifications: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 7h3m4 0h9M4 17h9m4 0h3" />
      <circle cx="9" cy="7" r="2" />
      <circle cx="15" cy="17" r="2" />
    </svg>
  ),
  data: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <ellipse cx="12" cy="5" rx="9" ry="3" />
      <path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" />
      <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
    </svg>
  ),
  webSearch: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-4.2-4.2" />
      <path d="M8 11h6M11 8v6" />
    </svg>
  ),
  projectNetwork: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3 5 6v5c0 4.4 3 8.2 7 10 4-1.8 7-5.6 7-10V6l-7-3Z" />
      <path d="M8.5 12h7M12 8.5v7" />
    </svg>
  ),
  executionPermission: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3 4 7v5c0 4.5 3.2 8 8 9 4.8-1 8-4.5 8-9V7l-8-4Z" />
      <path d="m8.5 12 2.5 2.5 4.5-5" />
    </svg>
  ),
  desktopControl: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="13" rx="2" />
      <path d="M8 21h8M12 17v4M8 10h8" />
    </svg>
  ),
  workMode: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-5 3v-4a3 3 0 0 1-1-2V7a3 3 0 0 1 3-3Z M8 9h8M8 13h5" />
    </svg>
  ),
};

export const settingsNavItems: SettingsNavItem[] = [
  { id: 'notifications', label: '常规', icon: SettingsIcons.notifications, keywords: '通知 提醒 后台 开机 登录 自启 启动 自动 快捷键' },
  { id: 'appearance', label: '外观', icon: SettingsIcons.appearance, keywords: '主题 颜色 深色 浅色 动效 字号 字体 桌宠 背景 壁纸 侧栏 布局' },
  { id: 'workMode', label: '对话', icon: SettingsIcons.workMode, keywords: '默认工作方式 回复 长度 语言 排队 引导 回车 Enter' },
  { id: 'personality', label: '性格', icon: SettingsIcons.personality, keywords: '人物卡 名字 角色 人格 开场白' },
  { id: 'api', label: '模型与 API', icon: SettingsIcons.api, keywords: '模型服务 凭据 生成参数 服务商 密钥 登录 ChatGPT 推理 连接' },
  { id: 'memory', label: '记忆与学习', icon: SettingsIcons.memory, keywords: '自主学习 长期记忆 管理记忆 记忆治理 偏好 约定 关于我 习惯' },
  { id: 'webSearch', label: '联网搜索', icon: SettingsIcons.webSearch, keywords: '工具与连接 搜索引擎' },
  { id: 'mcp', label: 'MCP 服务', icon: SettingsIcons.mcp, keywords: '工具与连接 工具服务 外部工具 工作区' },
  { id: 'channels', label: '渠道与远程访问', icon: SettingsIcons.webSearch, keywords: '工具与连接 消息渠道' },
  { id: 'executionPermission', label: '执行权限', icon: SettingsIcons.executionPermission, keywords: '权限与安全 批准 完全访问 允许' },
  { id: 'desktopControl', label: '电脑操作', icon: SettingsIcons.desktopControl, keywords: '权限与安全 受信任应用 Windows 桌面操作' },
  { id: 'fileAccess', label: '文件访问', icon: SettingsIcons.data, keywords: '权限与安全 文件夹 目录 授权' },
  { id: 'projectNetwork', label: '项目联网权限', icon: SettingsIcons.projectNetwork, keywords: '权限与安全 网络 域名 授权' },
  { id: 'data', label: '数据管理', icon: SettingsIcons.data, keywords: '备份 恢复 存储 目录 清空 隐私' },
];
