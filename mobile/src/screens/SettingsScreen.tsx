import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, ScrollView, Text, View } from 'react-native';
import * as Notifications from '../core/notifications';
import { router, useLocalSearchParams } from 'expo-router';
import { Model, Preferences } from '../core/types';
import { useRemote } from '../state/Provider';
import { ControlError, ControlHeader, ControlRow, ControlSection, ControlTabs, OptionChips, BusyAction, Chip, IconButton, colors, s } from '../features/controls/common';
import { ArchivedThread, Capabilities, Feature, SettingsData } from '../features/controls/types';

type Tab = 'model' | 'features' | 'skills' | 'mcp' | 'archived';
const tabs: { id: Tab; label: string }[] = [
  { id: 'model', label: 'Model & config' }, { id: 'features', label: 'Features' },
  { id: 'skills', label: 'Skills & plugins' }, { id: 'mcp', label: 'MCP' }, { id: 'archived', label: 'Archived' },
];
const errorText = (e: unknown) => e instanceof Error ? e.message : 'The host request failed.';
const fallbackEfforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
type NotificationCleanup = typeof Notifications & {
  cancelAllScheduledNotificationsAsync?: () => Promise<void>;
  dismissAllNotificationsAsync?: () => Promise<void>;
};

export function SettingsScreen() {
  const params = useLocalSearchParams<{ tab?: string }>();
  const requestedTab = tabs.some(item => item.id === params.tab) ? params.tab as Tab : 'model';
  const { api, host, models, preferences, setPreferences, notificationPermission, requestNotifications, connection, refresh } = useRemote();
  const tab = requestedTab;
  const [data, setData] = useState<SettingsData | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (!api) { setError('Pair a host to load Codex settings.'); return; }
    setBusy('load'); setError(null);
    try {
      const [settings, supported] = await Promise.all([
        api.request<SettingsData>('/api/settings'),
        api.request<Capabilities>('/api/capabilities').catch(() => null),
      ]);
      setData(settings); setCapabilities(supported);
    }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(null); }
  }, [api]);
  useEffect(() => {
    const timer = setTimeout(() => { void load().catch(() => undefined); }, 0);
    return () => clearTimeout(timer);
  }, [load]);

  const mutate = useCallback(async (key: string, body: Record<string, unknown>, reload = true) => {
    if (!api || busy) return;
    setBusy(key); setError(null);
    try { await api.request('/api/settings', body); if (reload) await load(); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(null); }
  }, [api, busy, load]);
  const writeConfig = useCallback((keyPath: string, value: unknown) =>
    mutate('config:' + keyPath, { type: 'config', keyPath, value }), [mutate]);
  const onPreference = useCallback(async (patch: Partial<Preferences>) => {
    if (busy) return;
    setBusy('preference'); setError(null);
    try { await setPreferences(patch); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(null); }
  }, [busy, setPreferences]);
  const notificationChange = async (enabled: boolean) => {
    setError(null);
    try {
      if (enabled) await requestNotifications();
      else {
        await setPreferences({ notifications: false });
        const cleanup = Notifications as NotificationCleanup;
        await cleanup.cancelAllScheduledNotificationsAsync?.();
        await cleanup.dismissAllNotificationsAsync?.();
      }
    } catch (e) { setError(errorText(e)); }
  };
  const restore = async (thread: ArchivedThread) => {
    if (!api || busy) return;
    setBusy('restore:' + thread.id); setError(null);
    try {
      await api.request('/api/settings', { type: 'unarchive', threadId: thread.id });
      await load(); await refresh(); router.push('/chat/' + encodeURIComponent(thread.id));
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(null); }
  };

  const cfg = data?.config ?? {};
  const model = models.find(m => (m.model || m.id) === (preferences.model || cfg.model));
  const efforts = model?.supportedReasoningEfforts?.map(x => x.reasoningEffort) ?? [];
  const effortOptions = [...new Set([...efforts, ...fallbackEfforts])].map(value => ({ value, label: value }));
  const visibleModels = useMemo(() => models, [models]);
  const glass = preferences.glass !== false;
  const features = data?.features ?? [];
  const skills = data?.skills?.length ? data.skills : capabilities?.skills ?? [];
  const plugins = data?.plugins?.length ? data.plugins : capabilities?.plugins ?? [];
  const mcps = data?.mcps?.length ? data.mcps : capabilities?.mcps ?? [];
  const archived = data?.archived ?? [];
  const isBusy = (key: string) => busy === key || busy === 'load';
  const featureRow = (feature: Feature) => <ControlRow key={feature.name} title={feature.displayName || feature.name} description={feature.description} detail={feature.stage} value={!!feature.enabled} busy={isBusy('feature:' + feature.name)} onValueChange={enabled => void mutate('feature:' + feature.name, { type: 'feature', name: feature.name, enabled })}/>;
  return <ScrollView style={s.screen} contentContainerStyle={{ padding: 16, gap: 15, paddingBottom: 36 }} keyboardShouldPersistTaps="handled">
    <ControlHeader title="Control center" onBack={() => router.back()} right={<IconButton icon="refresh" label="Refresh Codex settings" disabled={!!busy} onPress={() => void load()}/>}/>
    <Text style={s.muted}>Live desktop configuration · {connection}</Text>
    <View style={{ flexDirection: 'row', gap: 8 }}><Chip label="Projects" onPress={() => router.push('/projects')}/><Chip label="Hosts" onPress={() => router.push('/hosts')}/></View>
    <ControlTabs tabs={tabs} value={tab} onChange={value => router.setParams({ tab: value })}/>
    <ControlError value={error} onRetry={error && !data ? () => void load() : undefined}/>
    {busy === 'load' && !data ? <ActivityIndicator color={colors.accent}/> : null}
    {tab === 'model' && <>
      <ControlSection glass={glass} title="Default model" detail="Choose a per-device model. Set default model below to update Codex config on the host.">
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}><Chip label="Codex default" active={!preferences.model} onPress={() => void onPreference({ model: null })}/>
          {visibleModels.map((m: Model) => { const id = m.model || m.id; return <Chip key={id} label={m.displayName || id} active={preferences.model === id} onPress={() => void onPreference({ model: id, effort: m.defaultReasoningEffort || preferences.effort })}/>; })}
        </View>
        <OptionChips label="Device reasoning effort" values={effortOptions} value={preferences.effort} onChange={value => void onPreference({ effort: value })}/>
        <OptionChips label="Codex default reasoning effort" values={effortOptions} value={cfg.model_reasoning_effort} onChange={value => void writeConfig('model_reasoning_effort', value)}/>
        <OptionChips label="Codex default model" values={visibleModels.map(m => ({ value: m.model || m.id, label: m.displayName || m.model || m.id }))} value={cfg.model} onChange={value => void writeConfig('model', value)}/>
        <OptionChips label="Web search" values={[{ value: 'live', label: 'Live' }, { value: 'cached', label: 'Cached' }, { value: 'disabled', label: 'Disabled' }]} value={cfg.web_search || 'live'} onChange={value => void writeConfig('web_search', value)}/>
      </ControlSection>
      <ControlSection glass={glass} title="Model provider" detail="Only provider names and public base URLs are shown. Secret configuration is never requested or displayed.">
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{(data?.providers ?? []).map(p => <Chip key={p.id} label={(p.name || p.id) + ' · ' + p.id} active={cfg.model_provider === p.id} onPress={() => void writeConfig('model_provider', p.id)}/>)}
          {!data?.providers?.length && <Text style={s.muted}>No provider records returned by this host.</Text>}</View>
      </ControlSection>
      <ControlSection glass={glass} title="Review model" detail="Choose a model Codex uses for code review.">
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          <Chip label="Same as default" active={!cfg.review_model} onPress={() => void writeConfig('review_model', null)}/>
          {visibleModels.map((m: Model) => { const id = m.model || m.id; return <Chip key={'review:' + id} label={m.displayName || id} active={cfg.review_model === id} onPress={() => void writeConfig('review_model', id)}/>; })}
        </View>
      </ControlSection>
      <ControlSection glass={glass} title="Turn safety">
        <OptionChips label="Device approval policy" values={[{ value: 'untrusted', label: 'Untrusted' }, { value: 'on-request', label: 'Ask when needed' }, { value: 'never', label: 'Never ask' }]} value={preferences.approvalPolicy} onChange={value => void onPreference({ approvalPolicy: value })}/>
        <OptionChips label="Codex host approval default" values={[{ value: 'untrusted', label: 'Untrusted' }, { value: 'on-request', label: 'Ask when needed' }, { value: 'never', label: 'Never ask' }]} value={cfg.approval_policy} onChange={value => void writeConfig('approval_policy', value)}/>
        <OptionChips label="Sandbox" values={[{ value: 'read-only', label: 'Read only' }, { value: 'workspace-write', label: 'Workspace write' }, { value: 'danger-full-access', label: 'Full access' }]} value={cfg.sandbox_mode} onChange={value => void writeConfig('sandbox_mode', value)}/>
      </ControlSection>
      <ControlSection glass={glass} title="Mobile preferences">
        <ControlRow title="Liquid Glass controls" description="Use native iOS glass where available. Reduce Transparency remains respected." value={preferences.glass !== false} onValueChange={glass => void onPreference({ glass })}/>
        <ControlRow title="Detailed activity" description="Expand tool details by default in the chat." value={preferences.verbose !== false} onValueChange={verbose => void onPreference({ verbose })}/>
        <OptionChips label="Chat organization" values={[{ value: 'project', label: 'By project' }, { value: 'list', label: 'One list' }]} value={preferences.organize || 'project'} onChange={organize => void onPreference({ organize })}/>
        <OptionChips label="Chat sorting" values={[{ value: 'updated', label: 'Recently updated' }, { value: 'created', label: 'Recently created' }, { value: 'name', label: 'Name' }]} value={preferences.sort || 'updated'} onChange={sort => void onPreference({ sort })}/>
        <ControlRow title="Completion notifications" description="Local notifications for completed turns. Disable here to opt out; device permissions can be revoked in iOS Settings." detail={'Device permission: ' + notificationPermission + '. Preference: ' + (preferences.notifications ? 'on' : 'off')} value={!!preferences.notifications} onValueChange={enabled => void notificationChange(enabled)}/>
      </ControlSection>
    </>}
    {tab === 'features' && <ControlSection glass={glass} title="Experimental features" detail="Changes use experimentalFeature/enablement/set.">
      {features.length ? features.map(featureRow) : <Text style={s.muted}>No configurable features were reported.</Text>}
    </ControlSection>}
    {tab === 'skills' && <>
      <ControlSection glass={glass} title={'Installed plugins · ' + plugins.length} detail="This host supports listing plugins here. Plugin installation and enablement remain managed on desktop.">
        {plugins.length ? plugins.map((plugin, i) => <View key={plugin.id || plugin.name + i} style={{ gap: 4, paddingVertical: 9, borderBottomWidth: i === plugins.length - 1 ? 0 : 1, borderBottomColor: colors.line }}><Text style={{ color: colors.text, fontWeight: '600' }}>{plugin.name}</Text><Text style={s.muted}>{plugin.marketplace || 'Installed'} · {plugin.enabled === false ? 'Disabled on host' : 'Installed'}</Text></View>) : <Text style={s.muted}>No installed plugins reported.</Text>}
      </ControlSection>
      <ControlSection glass={glass} title={'Skills · ' + skills.length} detail="Toggle a host skill with skills/config/write.">
        {skills.length ? skills.map((skill, i) => <ControlRow key={skill.path || skill.name + i} title={skill.name} description={skill.shortDescription || skill.description} value={skill.enabled !== false} busy={isBusy('skill:' + (skill.path || skill.name))} onValueChange={enabled => void mutate('skill:' + (skill.path || skill.name), { type: 'skill', path: skill.path, name: skill.path ? undefined : skill.name, enabled })}/>) : <Text style={s.muted}>No skills reported for this host.</Text>}
      </ControlSection>
    </>}
    {tab === 'mcp' && <ControlSection glass={glass} title={'MCP servers · ' + mcps.length} detail="Show current server status and reload host configuration.">
      <BusyAction busy={busy === 'reloadMcp'} title="Reload MCP servers" pending="Reloading…" onPress={() => void mutate('reloadMcp', { type: 'reloadMcp' })}/>
      {mcps.length ? mcps.map((mcp, i) => <View key={mcp.name + i} style={{ paddingVertical: 9, borderBottomWidth: i === mcps.length - 1 ? 0 : 1, borderBottomColor: colors.line, gap: 4 }}><Text style={{ color: colors.text, fontWeight: '600' }}>{mcp.name}</Text><Text style={s.muted}>{mcp.toolCount || 0} tools · {mcp.authStatus || 'Ready'}</Text></View>) : <Text style={s.muted}>No MCP servers connected.</Text>}
    </ControlSection>}
    {tab === 'archived' && <ControlSection glass={glass} title={'Archived chats · ' + archived.length} detail="Restore an archived chat to the active Codex sidebar.">
      {archived.length ? archived.map((thread: ArchivedThread) => <View key={thread.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.line }}><View style={{ flex: 1, gap: 4 }}><Text numberOfLines={1} style={{ color: colors.text, fontWeight: '600' }}>{thread.name}</Text><Text numberOfLines={1} style={s.muted}>{thread.cwd || 'Archived chat'}</Text></View><BusyAction busy={busy === 'restore:' + thread.id} title="Restore" onPress={() => void restore(thread)}/></View>) : <Text style={s.muted}>No archived chats.</Text>}
    </ControlSection>}
    <ControlSection glass={glass} title="Connection details" detail={(host?.label || 'Host') + ' · ' + connection}/>
  </ScrollView>;
}
