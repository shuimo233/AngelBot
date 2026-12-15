import type { LibraryDestination } from '$stores/navigation';
import type { ReactNode } from 'react';

export interface SettingsNavItem {
  id: string;
  label: string;
  icon: ReactNode;
  keywords?: string;
}

export type SettingsPage = string;

export type OpenLibrary = (tab: LibraryDestination) => void;

export interface SettingsRegistry {
  id: string;
  navItems: SettingsNavItem[];
  pages: Record<string, { title: string; component: React.FC }>;
}
