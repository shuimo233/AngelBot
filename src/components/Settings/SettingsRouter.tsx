import type { OpenLibrary, SettingsPage, SettingsRegistry } from './types';
import type { ReactNode } from 'react';
import { settingsNavItems } from './components/SettingsIcons';
import { PersonalitySettings } from './pages/PersonalitySettings';
import { MemorySettings, type ProposalEdits } from './pages/MemorySettings';
import { useNavigationStore } from '$stores/navigation';
import { useSettingsStore } from '$stores/settings';
import { SettingsRow, SettingsSection } from './components/SettingsSection';
import { Button } from '../../ui';
import { ApiSettings } from './pages/ApiSettings';
import { AppearanceSettings } from './pages/AppearanceSettings';
import { McpServersSettings } from './pages/McpServersSettings';
import { GeneralSettings } from './pages/GeneralSettings';
import { DataSettings } from './pages/DataSettings';
import { FileAccessSettings } from './pages/FileAccessSettings';
import { ExecutionPermissionSettings } from './pages/ExecutionPermissionSettings';
import { DesktopControlSettings } from './pages/DesktopControlSettings';
import { DefaultWorkModeSettings } from './pages/DefaultWorkModeSettings';
import { WebSearchSettings } from './pages/WebSearchSettings';
import { ProjectNetworkApprovalsSettings } from './pages/ProjectNetworkApprovalsSettings';
import { ChannelsPage } from '../Channels/ChannelsPage';
import { parentOf, SettingsNav, SettingsSectionNav } from './components/SettingsNav';

interface SettingsRouterProps {
  activePage: SettingsPage;
  onNavigate: (page: SettingsPage) => void;
  onOpenLibrary?: OpenLibrary;
  proposalEdits?: ProposalEdits;
  apiSaveAction?: ReactNode;
  apiSaveError?: string;
  apiSaving?: boolean;
  openCurrentConnection?: boolean;
  onCurrentConnectionHandled?: () => void;
  onApiEditorClosed?: () => void;
}

export const settingsRegistry: SettingsRegistry = {
  id: 'default',
  navItems: settingsNavItems,
  pages: {
    personality: { title: '性格', component: PersonalitySettings },
    memory: { title: '记忆与学习', component: MemorySettings },
    api: { title: '模型与 API', component: ApiSettings },
    webSearch: { title: '联网搜索', component: WebSearchSettings },
    projectNetwork: { title: '项目联网权限', component: ProjectNetworkApprovalsSettings },
    workMode: { title: '对话', component: DefaultWorkModeSettings },
    appearance: { title: '外观', component: AppearanceSettings },
    mcp: { title: 'MCP 服务', component: McpServersSettings },
    notifications: { title: '常规', component: GeneralSettings },
    data: { title: '数据管理', component: DataSettings },
    executionPermission: { title: '执行权限', component: ExecutionPermissionSettings },
    fileAccess: { title: '文件访问', component: FileAccessSettings },
    desktopControl: { title: '电脑操作', component: DesktopControlSettings },
    channels: { title: '渠道与远程访问', component: ChannelsPage },
  },
};

export function getPageComponent(pageId: SettingsPage) {
  return settingsRegistry.pages[pageId]?.component;
}

export function getSettingsNavItems() {
  return settingsRegistry.navItems;
}

export function registerSettingsPage(
  id: string,
  navItem: { label: string; icon: React.ReactNode },
  page: { title: string; component: React.FC }
) {
  const item = { id, ...navItem };
  const index = settingsRegistry.navItems.findIndex((entry) => entry.id === id);
  if (index === -1) settingsRegistry.navItems.push(item);
  else settingsRegistry.navItems[index] = item;
  settingsRegistry.pages[id] = page;
}

function ConversationSettings({ onOpenLibrary, onEdit }: { onOpenLibrary: OpenLibrary; onEdit: () => void }) {
  const name = useSettingsStore(state => state.activeProfile.name.trim() || 'AngelBot');
  return <div className="settings-page-content">
    <DefaultWorkModeSettings />
    <SettingsSection title="性格">
      <div className="settings-rows">
        <SettingsRow title={name}>
          <Button size="small" onClick={onEdit}>编辑设定</Button>
          <Button size="small" onClick={() => onOpenLibrary('persona')}>人物卡与试答</Button>
        </SettingsRow>
      </div>
    </SettingsSection>
  </div>;
}

function SettingsPageFrame({ title, navigation, children, page }: {
  page: string;
  title?: string;
  navigation?: ReactNode;
  children: ReactNode;
}) {
  return <>
    {title !== undefined && <div className={`settings-page-header${navigation ? ' settings-page-header--navigation' : ''}`}>
      {navigation ? <div className="settings-page-layout settings-page-heading">
        <h2 tabIndex={-1} className="settings-page-title">{title}</h2>
        {navigation}
      </div> : <h2 tabIndex={-1} className="settings-page-title settings-page-layout">{title}</h2>}
    </div>}
    <div className="settings-page-body" key={page}>
      <div className="settings-page-layout">{children}</div>
    </div>
  </>;
}

export function SettingsRouter({ activePage, onNavigate, apiSaveAction, apiSaveError, apiSaving, openCurrentConnection,
  onCurrentConnectionHandled, onApiEditorClosed, proposalEdits, onOpenLibrary = useNavigationStore.getState().openLibrary }: SettingsRouterProps) {
  const group = parentOf(activePage);
  const page = settingsRegistry.pages[activePage];
  const PageComponent = page?.component;

  return (
    <div className="settings-router">
      <SettingsNav activePage={activePage} onNavigate={onNavigate} />
      <div className="settings-content">
        {PageComponent === PersonalitySettings ? (
          <PersonalitySettings onNavigateMemory={() => onNavigate('memory')} renderFrame={(contents, navigation) => (
            <SettingsPageFrame page={activePage} title={page.title} navigation={navigation}>{contents}</SettingsPageFrame>
          )} />
        ) : (
          <SettingsPageFrame page={activePage} title={group?.title ?? page?.title}
            navigation={group && <SettingsSectionNav activePage={activePage} onNavigate={onNavigate} />}>
            {activePage === 'api' && PageComponent === ApiSettings ? <ApiSettings saveAction={apiSaveAction} saveError={apiSaveError}
              saving={apiSaving} openCurrentConnection={openCurrentConnection} onCurrentConnectionHandled={onCurrentConnectionHandled}
              onEditorClosed={onApiEditorClosed} />
              : PageComponent === DefaultWorkModeSettings ? <ConversationSettings onOpenLibrary={onOpenLibrary}
                onEdit={() => onNavigate('personality')} />
              : PageComponent === MemorySettings ? <MemorySettings onOpenLibrary={onOpenLibrary} proposalEdits={proposalEdits} />
              : PageComponent ? <PageComponent /> : <p className="settings-page-not-found">找不到此设置页面</p>}
          </SettingsPageFrame>
        )}
      </div>
    </div>
  );
}
