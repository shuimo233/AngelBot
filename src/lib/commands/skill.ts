import { invoke } from '$lib/invoke';

export interface SkillManifest {
  id: string;
  name: string;
  description: string;
  version: string;
  author?: string | null;
  actions: SkillAction[];
  dependencies: string[];
  permissions: string[];
  prompts?: Array<{ name: string; content: string }>;
  enabled?: boolean;
  source?: string | null;
}

export interface SkillAction {
  name: string;
  description: string;
  handler: string;
  parameters: Array<{ name: string; param_type: string; required: boolean; description: string }>;
}

export function getSkills(): Promise<SkillManifest[]> {
  return invoke<SkillManifest[]>('get_skills');
}

export function setSkillEnabled(skillId: string, enabled: boolean): Promise<void> {
  return invoke('set_skill_enabled', { skillId, enabled });
}

export function getSkillSource(skillId: string): Promise<{text: string; truncated: boolean}> {
  return invoke('get_skill_source', { skillId });
}

export function loadSkills(directory: string): Promise<number> {
  return invoke<number>('load_skills', { directory });
}

export function importGithubSkills(repositoryUrl: string): Promise<number> {
  return invoke<number>('import_github_skills', { repositoryUrl });
}
