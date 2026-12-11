import React, { useState } from 'react';
import { Alert, ScrollView, Text } from 'react-native';
import { router } from 'expo-router';
import { useRemote } from '../state/Provider';
import { Button, Chip, Field, IconButton, Panel, s } from '../ui/primitives';
import { spacing } from '../ui/theme';

export default function NewChatRoute() {
  const { workspaces, startThread } = useRemote();
  const [cwd, setCwd] = useState(typeof workspaces[0] === 'string' ? workspaces[0] : workspaces[0]?.path ?? '');
  const [busy, setBusy] = useState(false);
  const create = async () => { if (busy) return; if (!cwd.trim()) { Alert.alert('Choose a workspace', 'Enter a folder path from your Codex host.'); return; } setBusy(true); try { const id = await startThread(cwd.trim()); router.replace(`/chat/${encodeURIComponent(id)}`); } catch (error) { Alert.alert('Could not start chat', error instanceof Error ? error.message : 'Try again.'); } finally { setBusy(false); } };
  return <ScrollView style={s.screen} contentContainerStyle={{ padding: spacing.md, gap: 16 }}><IconButton icon="back" label="Back to chats" onPress={() => router.back()}/><Text style={s.title}>New chat</Text><Text style={s.muted}>Choose the local project folder Codex should work in.</Text><Panel style={{ gap: 12 }}><Field label="Workspace path" value={cwd} onChangeText={setCwd} autoCapitalize="none" autoCorrect={false}/>{workspaces.slice(0, 12).map((workspace, index) => { const path = typeof workspace === 'string' ? workspace : workspace.path; const label = typeof workspace === 'string' ? workspace.split(/[\\/]/).filter(Boolean).pop() || workspace : workspace.name || workspace.path.split(/[\\/]/).filter(Boolean).pop() || workspace.path; return <Chip key={`${path}-${index}`} label={label} active={cwd === path} onPress={() => setCwd(path)}/>; })}<Button title="Start chat" icon="add" loading={busy} onPress={() => void create()}/></Panel></ScrollView>;
}
