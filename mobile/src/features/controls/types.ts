import { Project } from '../../core/types';

export type Config = {
  model?: string | null; review_model?: string | null; model_reasoning_effort?: string | null;
  model_provider?: string | null; web_search?: 'live' | 'cached' | 'disabled' | string;
  approval_policy?: string | null; sandbox_mode?: string | null;
};
export type Provider = { id: string; name?: string; baseUrl?: string };
export type Feature = { name: string; displayName?: string; description?: string; stage?: string; enabled: boolean };
export type Skill = { name: string; shortDescription?: string; description?: string; path?: string; enabled?: boolean };
export type InstalledPlugin = { id?: string; name: string; marketplace?: string; enabled?: boolean };
export type Mcp = { name: string; authStatus?: string; toolCount?: number };
export type ArchivedThread = { id: string; name: string; cwd?: string; updatedAt?: number };
export type SettingsData = {
  config?: Config; providers?: Provider[]; features?: Feature[]; skills?: Skill[];
  plugins?: InstalledPlugin[]; mcps?: Mcp[]; archived?: ArchivedThread[];
};
export type Capabilities = { skills?: Skill[]; plugins?: InstalledPlugin[]; mcps?: Mcp[] };
export type HostStatus = {
  appServerOnline?: boolean; lanUrl?: string; localUrl?: string; lanPairUrl?: string;
  tunnelPairUrl?: string; pairToken?: string;
  tunnel?: { running?: boolean; url?: string; error?: string };
  proxy?: { running?: boolean; online?: boolean; status?: string };
  pendingApprovals?: unknown[]; activeThreads?: Record<string, string>;
};
export type TunnelResponse = HostStatus['tunnel'] & { pairUrl?: string };
export type PinResponse = { ok?: boolean; pin?: string; pairToken?: string };
export type ProjectDraft = Pick<Project, 'id' | 'name' | 'roots'> | null;
