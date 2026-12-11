import React, { useState } from 'react';
import { Alert, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import { Project } from '../core/types';
import { useRemote } from '../state/Provider';
import { Button, ControlError, ControlHeader, ControlSection, Field, IconButton, Panel, s, colors } from '../features/controls/common';

export default function ProjectsRoute() {
  const { api, projects, workspaces, refresh } = useRemote();
  const [selected, setSelected] = useState<Project | null>(null);
  const [name, setName] = useState(''); const [roots, setRoots] = useState('');
  const [busy, setBusy] = useState<string | null>(null); const [error, setError] = useState<string | null>(null);
  const edit = (project: Project | null) => { setSelected(project); setName(project?.name ?? ''); setRoots(project?.roots?.join('\n') ?? ''); setError(null); };
  const values = () => [...new Set(roots.split(/[\r\n,]+/).map(x => x.trim()).filter(Boolean))];
  const save = async () => {
    if (!api || busy) return; if (!name.trim()) { setError('Enter a project name.'); return; }
    const payload = { name: name.trim(), roots: values() }; const key = selected ? 'save:' + selected.id : 'create';
    setBusy(key); setError(null);
    try {
      await api.request(selected ? '/api/projects/' + encodeURIComponent(selected.id) : '/api/projects', payload);
      await refresh(); edit(null);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not save the project.'); }
    finally { setBusy(null); }
  };
  const remove = () => {
    if (!selected) return;
    Alert.alert('Remove project?', 'This removes the project from the Codex sidebar. Files on disk are not deleted.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove project', style: 'destructive', onPress: () => { void (async () => {
        if (!api || busy || !selected) return; const project = selected; setBusy('delete:' + project.id); setError(null);
        try { await api.request('/api/projects/' + encodeURIComponent(project.id) + '/delete', {}); await refresh(); edit(null); }
        catch (e) { setError(e instanceof Error ? e.message : 'Could not remove project.'); }
        finally { setBusy(null); }
      })(); } },
    ]);
  };
  return <ScrollView style={s.screen} contentContainerStyle={{ padding: 16, gap: 14, paddingBottom: 36 }} keyboardShouldPersistTaps="handled">
    <ControlHeader title="Projects" onBack={() => router.back()} right={<IconButton icon="add" label="Create project" onPress={() => edit({ id: '', name: '', roots: [] })}/>}/>
    <Text style={s.muted}>Manage project names and workspace roots stored in the Codex sidebar.</Text>
    <ControlError value={error}/>
    {projects.map(project => <Panel key={project.id} style={{ gap: 8 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}><View style={{ flex: 1, gap: 3 }}><Text style={{ color: colors.text, fontSize: 16, fontWeight: '700' }}>{project.name}</Text><Text style={s.muted}>{project.roots?.length || 0} workspace roots</Text></View><IconButton icon="settings" label={'Edit ' + project.name} onPress={() => edit(project)}/></View>
      {project.roots?.map(root => <Text key={root} numberOfLines={2} style={s.muted}>{root}</Text>)}
    </Panel>)}
    {!projects.length && <ControlSection title="No projects yet" detail="Create a project and add one or more absolute workspace folder paths."/>}
    {selected && <ControlSection title={selected.id ? 'Edit project' : 'New project'}>
      <Field label="Project name" value={name} onChangeText={setName} placeholder="Project name" autoCapitalize="sentences"/>
      <Field label="Workspace roots" value={roots} onChangeText={setRoots} placeholder="One absolute path per line" autoCapitalize="none" autoCorrect={false} multiline/>
      <Text style={s.muted}>Select a known workspace to add its path:</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{workspaces.map((item, i) => { const path = typeof item === 'string' ? item : item.path; const label = typeof item === 'string' ? item.split(/[\\/]/).filter(Boolean).pop() || item : item.name || item.path.split(/[\\/]/).filter(Boolean).pop() || item.path; return <Button key={path + i} title={label} kind="secondary" onPress={() => { const next = values(); if (!next.includes(path)) next.push(path); setRoots(next.join('\n')); if (!name.trim()) setName(label); }}/>; })}</View>
      <View style={{ flexDirection: 'row', gap: 8 }}><View style={{ flex: 1 }}><Button title={busy?.startsWith('save:') || busy === 'create' ? 'Saving…' : 'Save project'} loading={!!busy} onPress={() => void save()}/></View><Button title="Cancel" kind="secondary" disabled={!!busy} onPress={() => edit(null)}/></View>
      {!!selected.id && <Button title="Remove project" kind="danger" loading={busy === 'delete:' + selected.id} disabled={!!busy} onPress={remove}/>}
    </ControlSection>}
  </ScrollView>;
}
