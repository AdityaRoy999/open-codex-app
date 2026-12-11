import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, ActivityIndicator, Alert, LayoutAnimation, Platform, Pressable, ScrollView, Text, UIManager, View } from 'react-native';
import { router } from 'expo-router';
import { activeTurn, Thread } from '../../core/types';
import { useRemote } from '../../state/Provider';
import { Button, Chip, Empty, Field, IconButton, Panel, s } from '../../ui/primitives';
import { SolarIcon } from '../../ui/solar';
import { colors, spacing } from '../../ui/theme';

type Tab = 'changes' | 'subagents' | 'run' | 'search';
type ReviewMode = 'uncommittedChanges' | 'baseBranch' | 'commit' | 'custom';
type ChangeFile = { relPath: string; path?: string; xy: string; staged: boolean; unstaged: boolean; untracked: boolean; add: number; del: number; diff: string };
type Changes = { isGitRepo: boolean; branch?: string | null; files: ChangeFile[]; totalAdd: number; totalDel: number };
type Subagent = { id: string; agentPath?: string; nickname?: string; role?: string; model?: string; effort?: string; status?: { type?: string } | string; live?: boolean; canAcceptDirectInput?: boolean; updatedAt?: number };
type DesktopContext = { threadId: string; activeTurnId?: string | null; status?: { type?: string } | string; canAcceptDirectInput?: boolean; model?: string; reasoningEffort?: string; cwd?: string; usage?: { totalTokens?: number; [key: string]: unknown } | null; usageAvailable?: boolean };
type SearchResult = { id: string; title: string; snippet: string; url?: string };
const TABS: { id: Tab; title: string; icon: string }[] = [
  { id: 'changes', title: 'Changes', icon: 'code' },
  { id: 'subagents', title: 'Subagents', icon: 'chat' },
  { id: 'run', title: 'Run', icon: 'refresh' },
  { id: 'search', title: 'Search', icon: 'search' },
];
const STATUS_COLORS: Record<string, string> = { active: colors.green, inProgress: colors.green, completed: colors.green, failed: colors.red, interrupted: colors.amber, idle: colors.muted };
const errorText = (error: unknown) => error instanceof Error ? error.message : 'The host returned an unknown error.';
const displayStatus = (status?: DesktopContext['status']) => typeof status === 'string' ? status : status?.type ?? 'Unknown';
const statusColor = (status?: DesktopContext['status']) => STATUS_COLORS[displayStatus(status)] ?? colors.muted;
const resultDescription = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2);

function useReducedMotionPreference() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let mounted = true;
    void AccessibilityInfo.isReduceMotionEnabled().then(value => { if (mounted) setReduced(value); });
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduced);
    return () => { mounted = false; subscription.remove(); };
  }, []);
  return reduced;
}

function normalizeResults(value: unknown): SearchResult[] {
  const root = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const rows = Array.isArray(value) ? value : [root.results, root.items, root.matches, root.data, root.searchResults].find(Array.isArray);
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((candidate): SearchResult[] => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return [];
    const row = candidate as Record<string, unknown>;
    const thread = (row.thread && typeof row.thread === 'object' ? row.thread : row) as Record<string, unknown>;
    const id = String(row.threadId ?? row.thread_id ?? thread.id ?? row.id ?? '');
    const title = String(row.title ?? row.name ?? row.label ?? thread.name ?? thread.preview ?? thread.title ?? id);
    const snippet = String(row.snippet ?? row.excerpt ?? row.description ?? row.text ?? '');
    if (!id && !title && !snippet) return [];
    return [{ id, title: title || 'Conversation result', snippet, url: typeof row.url === 'string' ? row.url : typeof row.href === 'string' ? row.href : undefined }];
  });
}

function goalDescription(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const row = value as Record<string, unknown>;
  const goal = row.goal ?? row.activeGoal ?? row.result;
  if (typeof goal === 'string') return goal;
  if (goal && typeof goal === 'object') {
    const record = goal as Record<string, unknown>;
    return String(record.objective ?? record.text ?? '');
  }
  return String(row.objective ?? row.text ?? '');
}

export function InspectorScreen({ threadId, initialTab = 'changes' }: { threadId: string; initialTab?: string }) {
  const { api, threads, details, openThread, send, stop, refresh } = useRemote();
  const reduceMotion = useReducedMotionPreference();
  const [tab, setTab] = useState<Tab>(isTab(initialTab) ? initialTab : 'changes');
  const [changes, setChanges] = useState<Changes | null>(null);
  const [fullDiff, setFullDiff] = useState(false);
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>({});
  const [subagents, setSubagents] = useState<Subagent[]>([]);
  const [context, setContext] = useState<DesktopContext | null>(null);
  const [goal, setGoal] = useState('');
  const [goalDraft, setGoalDraft] = useState('');
  const [shellCommand, setShellCommand] = useState('');
  const [shellOutput, setShellOutput] = useState('');
  const [runMessage, setRunMessage] = useState('');
  const [commitMessage, setCommitMessage] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searchComplete, setSearchComplete] = useState(false);
  const [selectedSubagent, setSelectedSubagent] = useState('');
  const [subagentMessage, setSubagentMessage] = useState('');
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const searchSequence = useRef(0);
  const busyActionRef = useRef(false);
  const thread = details[threadId]?.thread ?? threads.find(item => item.id === threadId);
  const active = activeTurn(thread);
  const lastTurn = thread?.turns?.at(-1);
  const stagedCount = changes?.files.filter(file => file.xy?.[0] !== ' ' && file.xy?.[0] !== '?').length ?? 0;

  const recordError = useCallback((key: string, message?: string) => setErrors(current => {
    const next = { ...current };
    if (message) next[key] = message;
    else delete next[key];
    return next;
  }), []);

  const loadChanges = useCallback(async (full = false) => {
    if (!api) throw new Error('Connect a remote host before loading git changes.');
    setLoading(current => ({ ...current, changes: true }));
    recordError('changes');
    try {
      const result = await api.request<Changes>(`/api/threads/${encodeURIComponent(threadId)}/changes${full ? '?full=1' : ''}`);
      setChanges(result);
    } catch (error) {
      recordError('changes', `Could not load git changes: ${errorText(error)}`);
      throw error;
    } finally {
      setLoading(current => ({ ...current, changes: false }));
    }
  }, [api, recordError, threadId]);

  const loadSubagents = useCallback(async () => {
    if (!api) throw new Error('Connect a remote host before loading subagents.');
    setLoading(current => ({ ...current, subagents: true }));
    recordError('subagents');
    try {
      const result = await api.request<{ subagents?: Subagent[] }>(`/api/threads/${encodeURIComponent(threadId)}/subagents`);
      const rows = result.subagents ?? [];
      setSubagents(rows);
      setSelectedSubagent(current => rows.some(agent => agent.id === current) ? current : rows[0]?.id ?? '');
    } catch (error) {
      recordError('subagents', `Could not load subagents: ${errorText(error)}`);
      throw error;
    } finally {
      setLoading(current => ({ ...current, subagents: false }));
    }
  }, [api, recordError, threadId]);

  const loadContext = useCallback(async () => {
    if (!api) throw new Error('Connect a remote host before loading run status.');
    setLoading(current => ({ ...current, context: true }));
    recordError('context');
    try {
      const result = await api.request<DesktopContext>(`/api/threads/${encodeURIComponent(threadId)}/desktop-context`);
      setContext(result);
    } catch (error) {
      recordError('context', `Could not load thread status and token usage: ${errorText(error)}`);
      throw error;
    } finally {
      setLoading(current => ({ ...current, context: false }));
    }
  }, [api, recordError, threadId]);

  const loadGoal = useCallback(async () => {
    if (!api) throw new Error('Connect a remote host before loading the goal.');
    setLoading(current => ({ ...current, goal: true }));
    recordError('goal');
    try {
      const result = await api.request<unknown>(`/api/threads/${encodeURIComponent(threadId)}/goal`);
      const objective = goalDescription(result);
      setGoal(objective);
      setGoalDraft(objective);
    } catch (error) {
      recordError('goal', `Could not load this chat's goal: ${errorText(error)}`);
      throw error;
    } finally {
      setLoading(current => ({ ...current, goal: false }));
    }
  }, [api, recordError, threadId]);

  useEffect(() => {
    if (!reduceMotion && Platform.OS === 'android') UIManager.setLayoutAnimationEnabledExperimental?.(true);
  }, [reduceMotion]);

  useEffect(() => {
    const initialLoad = setTimeout(() => {
      void openThread(threadId).then(result => {
        if (!result) recordError('thread', 'Could not load this chat. Check the remote connection and try again.');
        else recordError('thread');
      }).catch(error => recordError('thread', `Could not load this chat: ${errorText(error)}`));
      void loadChanges(fullDiff).catch(() => undefined);
      void loadSubagents().catch(() => undefined);
      void loadContext().catch(() => undefined);
      void loadGoal().catch(() => undefined);
    }, 0);
    return () => clearTimeout(initialLoad);
  }, [threadId, openThread, loadChanges, loadSubagents, loadContext, loadGoal, recordError, fullDiff]);

  const runAction = useCallback(async (name: string, task: () => Promise<void>) => {
    if (busyActionRef.current) return false;
    busyActionRef.current = true;
    setBusyAction(name);
    recordError('action');
    try {
      await task();
      return true;
    } catch (error) {
      recordError('action', `${name} failed: ${errorText(error)}`);
      return false;
    } finally {
      busyActionRef.current = false;
      setBusyAction(null);
    }
  }, [recordError]);

  const gitAction = useCallback(async (action: string, relPath?: string, message?: string) => {
    if (!api) throw new Error('Connect a remote host before running git actions.');
    const result = await api.request<{ ok?: boolean; output?: string }>(`/api/threads/${encodeURIComponent(threadId)}/git-action`, { action, ...(relPath ? { relPath } : {}), ...(message ? { message } : {}) });
    if (result.ok === false) throw new Error(result.output?.trim() || `git ${action} failed.`);
    await loadChanges(fullDiff);
    await refresh();
  }, [api, fullDiff, loadChanges, refresh, threadId]);

  const confirm = useCallback((title: string, message: string) => new Promise<boolean>(resolve => {
    Alert.alert(title, message, [
      { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
      { text: 'Continue', style: 'destructive', onPress: () => resolve(true) },
    ], { cancelable: true, onDismiss: () => resolve(false) });
  }), []);

  const saveGoal = useCallback(() => runAction('Saving goal', async () => {
    if (!api) throw new Error('Connect a remote host before saving a goal.');
    const objective = goalDraft.trim();
    if (!objective) throw new Error('Enter a goal, or use Clear goal to remove it.');
    await api.request(`/api/threads/${encodeURIComponent(threadId)}/goal`, { objective });
    setGoal(objective);
  }).then(done => { if (done) void loadGoal().catch(() => undefined); }), [api, goalDraft, loadGoal, runAction, threadId]);

  const clearGoal = useCallback(() => runAction('Clearing goal', async () => {
    if (!api) throw new Error('Connect a remote host before clearing the goal.');
    await api.request(`/api/threads/${encodeURIComponent(threadId)}/goal`, { objective: '', clear: true });
    setGoal('');
    setGoalDraft('');
  }), [api, runAction, threadId]);

  const executeShell = useCallback(() => runAction('Running shell command', async () => {
    if (!api) throw new Error('Connect a remote host before running a shell command.');
    const command = shellCommand.trim();
    if (!command) throw new Error('Enter a shell command.');
    setShellOutput('');
    const response = await api.request<{ ok?: boolean; result?: unknown; forkedThread?: unknown }>(`/api/threads/${encodeURIComponent(threadId)}/shell`, { command });
    const result = response.result ?? response;
    const output = typeof result === 'object' && result !== null && Object.keys(result).length === 0 ? '' : resultDescription(result);
    setShellOutput(output || 'The host accepted the command but returned no command output.');
    if (response.ok === false) throw new Error(output || 'The host rejected the shell command.');
    await openThread(threadId);
  }), [api, openThread, runAction, shellCommand, threadId]);

  const startReview = useCallback((target: Record<string, string>) => runAction('Starting code review', async () => {
    if (!api) throw new Error('Connect a remote host before starting a review.');
    await api.request(`/api/threads/${encodeURIComponent(threadId)}/review`, { target });
    await openThread(threadId);
    await loadContext().catch(() => undefined);
  }), [api, loadContext, openThread, runAction, threadId]);

  const compact = useCallback(() => runAction('Compacting context', async () => {
    if (!api) throw new Error('Connect a remote host before compacting context.');
    await api.request(`/api/threads/${encodeURIComponent(threadId)}/compact`, {});
    await openThread(threadId);
  }), [api, openThread, runAction, threadId]);

  const release = useCallback(() => runAction('Releasing the run', async () => {
    if (!api) throw new Error('Connect a remote host before releasing a run.');
    await api.request(`/api/threads/${encodeURIComponent(threadId)}/release`, {});
    await loadContext().catch(() => undefined);
  }), [api, loadContext, runAction, threadId]);

  const rollback = useCallback(async () => {
    const lastTurnId = thread?.turns?.at(-1)?.id;
    if (!lastTurnId) {
      recordError('action', 'Rollback is unavailable because this chat has no turns.');
      return;
    }
    if (!await confirm('Roll back the latest turn?', 'This reverts the latest chat turn and its associated changes. This action cannot be undone.')) return;
    await runAction('Rolling back the latest turn', async () => {
      if (!api) throw new Error('Connect a remote host before rolling back a turn.');
      await api.request(`/api/threads/${encodeURIComponent(threadId)}/revert`, { beforeTurnId: lastTurnId });
      await openThread(threadId);
      await loadChanges().catch(() => undefined);
      await loadContext().catch(() => undefined);
    });
  }, [api, confirm, loadChanges, loadContext, openThread, recordError, runAction, threadId, thread?.turns]);

  const activeRun = !!active || !!context?.activeTurnId;
  const sendRunMessage = useCallback(() => runAction(activeRun ? 'Steering the run' : 'Sending message', async () => {
    const value = runMessage.trim();
    if (!value) throw new Error('Enter a message to send to this chat.');
    await send(threadId, value, [], activeRun);
    setRunMessage('');
    await loadContext().catch(() => undefined);
  }), [activeRun, loadContext, runAction, runMessage, send, threadId]);

  const stopRun = useCallback(() => runAction('Stopping the run', async () => {
    await stop(threadId);
    await loadContext().catch(() => undefined);
  }), [loadContext, runAction, stop, threadId]);

  const search = useCallback(() => runAction('Searching conversations', async () => {
    if (!api) throw new Error('Connect a remote host before searching conversations.');
    const query = searchTerm.trim();
    if (!query || query.length > 1000) throw new Error('Enter a search query of 1–1000 characters.');
    const sequence = ++searchSequence.current;
    setSearchComplete(false);
    setSearchResults([]);
    const result = await api.request<unknown>(`/api/desktop-controls/search?q=${encodeURIComponent(query)}&archived=${includeArchived}`);
    if (sequence !== searchSequence.current) return;
    setSearchResults(normalizeResults(result));
    setSearchComplete(true);
  }), [api, includeArchived, runAction, searchTerm]);

  const messageSubagent = useCallback(() => runAction('Sending subagent message', async () => {
    const agentId = selectedSubagent;
    const text = subagentMessage.trim();
    if (!agentId) throw new Error('Select a subagent to message.');
    if (!text) throw new Error('Enter a message for the selected subagent.');
    if (!api) throw new Error('Connect a remote host before messaging a subagent.');
    const agentThread = await openThread(agentId);
    if (!agentThread) throw new Error('Could not load the selected subagent chat.');
    if (!activeTurn(agentThread)) throw new Error('This subagent has no active turn to steer. Open its conversation to start a turn first.');
    await send(agentId, text, [], true);
    setSubagentMessage('');
    await loadSubagents();
  }), [api, loadSubagents, openThread, runAction, selectedSubagent, send, subagentMessage]);

  const stopSubagent = useCallback((agentId: string) => runAction('Stopping subagent', async () => {
    if (!agentId || !api) throw new Error('Select a subagent before stopping it.');
    const agentContext = await api.request<DesktopContext>(`/api/threads/${encodeURIComponent(agentId)}/desktop-context`);
    if (!agentContext.activeTurnId) throw new Error('This subagent has no active turn to stop.');
    await api.request(`/api/threads/${encodeURIComponent(agentId)}/interrupt`, { turnId: agentContext.activeTurnId });
    await loadSubagents();
  }), [api, loadSubagents, runAction]);

  const openFile = useCallback((file: ChangeFile) => {
    const path = file.path ?? file.relPath;
    router.push(`/files/${encodeURIComponent(threadId)}?path=${encodeURIComponent(path)}`);
  }, [threadId]);

  const refreshAll = useCallback(() => {
    void loadChanges(fullDiff).catch(() => undefined);
    void loadSubagents().catch(() => undefined);
    void loadContext().catch(() => undefined);
    void loadGoal().catch(() => undefined);
    void openThread(threadId).then(result => { if (!result) recordError('thread', 'Could not refresh this chat.'); else recordError('thread'); }).catch(error => recordError('thread', `Could not refresh this chat: ${errorText(error)}`));
  }, [fullDiff, loadChanges, loadContext, loadGoal, loadSubagents, openThread, recordError, threadId]);

  const changeSearchTerm = useCallback((value: string) => {
    searchSequence.current += 1;
    setSearchTerm(value);
    setSearchResults([]);
    setSearchComplete(false);
    recordError('action');
  }, [recordError]);

  const changeArchivedSearch = useCallback((value: boolean) => {
    searchSequence.current += 1;
    setIncludeArchived(value);
    setSearchResults([]);
    setSearchComplete(false);
    recordError('action');
  }, [recordError]);

  const selectTab = useCallback((nextTab: Tab) => {
    if (nextTab !== tab) {
      searchSequence.current += 1;
      if (!reduceMotion) LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }
    setTab(nextTab);
  }, [reduceMotion, tab]);

  const toggleExpandedFile = useCallback((path: string) => {
    if (!reduceMotion) LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    setExpandedFiles(current => ({ ...current, [path]: !current[path] }));
  }, [reduceMotion]);

  const visibleErrors = useMemo(() => Object.entries(errors), [errors]);

  return <View style={s.screen}>
    <View style={{ paddingHorizontal: spacing.md, paddingTop: spacing.xs, paddingBottom: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.line }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
        <IconButton icon="back" label="Back to chat" onPress={() => router.back()} />
        <View style={{ flex: 1, minWidth: 0 }}><Text style={s.title} numberOfLines={1}>Inspector</Text><Text style={s.muted} numberOfLines={1}>{thread?.name || thread?.preview || threadId}</Text></View>
        <IconButton icon="refresh" label="Refresh inspector" onPress={refreshAll} disabled={!!busyAction} />
        <IconButton icon="chat" label="Open chat" onPress={() => router.push(`/chat/${encodeURIComponent(threadId)}`)} />
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingTop: spacing.xs }}>
        {TABS.map(item => <Chip key={item.id} label={item.title} active={tab === item.id} onPress={() => selectTab(item.id)} />)}
      </ScrollView>
    </View>
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: spacing.md, gap: 12, flexGrow: 1 }}>
      {visibleErrors.map(([key, message]) => <ErrorPanel key={key} message={message} />)}
      {tab === 'changes' && <ChangesTab changes={changes} loading={!!loading.changes} fullDiff={fullDiff} expandedFiles={expandedFiles} stagedCount={stagedCount} busyAction={busyAction} commitMessage={commitMessage} setCommitMessage={setCommitMessage} reload={() => void loadChanges(fullDiff).catch(() => undefined)} toggleFull={() => { const next = !fullDiff; setFullDiff(next); void loadChanges(next).catch(() => undefined); }} toggleFile={toggleExpandedFile} openFile={openFile} gitAction={gitAction} runAction={runAction} confirm={confirm} />}
      {tab === 'subagents' && <SubagentsTab agents={subagents} selectedId={selectedSubagent} message={subagentMessage} setMessage={setSubagentMessage} busyAction={busyAction} loading={!!loading.subagents} reload={() => void loadSubagents().catch(() => undefined)} select={setSelectedSubagent} open={id => router.push(`/chat/${encodeURIComponent(id)}`)} send={messageSubagent} stop={stopSubagent} />}
      {tab === 'run' && <RunTab thread={thread} context={context} goal={goal} goalDraft={goalDraft} setGoalDraft={setGoalDraft} shellCommand={shellCommand} setShellCommand={setShellCommand} shellOutput={shellOutput} message={runMessage} setMessage={setRunMessage} busyAction={busyAction} loading={loading} lastTurnId={lastTurn?.id} saveGoal={saveGoal} clearGoal={clearGoal} runShell={executeShell} review={startReview} compact={compact} release={release} rollback={rollback} sendMessage={sendRunMessage} stopRun={stopRun} refreshContext={() => { void loadContext().catch(() => undefined); void loadGoal().catch(() => undefined); }} />}
      {tab === 'search' && <SearchTab term={searchTerm} setTerm={changeSearchTerm} includeArchived={includeArchived} setIncludeArchived={changeArchivedSearch} results={searchResults} complete={searchComplete} busy={busyAction === 'Searching conversations'} search={search} open={result => result.id ? router.push(`/chat/${encodeURIComponent(result.id)}`) : recordError('search', 'This result does not include a chat ID and cannot be opened.')} />}
    </ScrollView>
  </View>;
}

function isTab(value: string): value is Tab { return TABS.some(item => item.id === value); }

function ErrorPanel({ message }: { message: string }) {
  return <Panel style={{ backgroundColor: '#FFF0F0', gap: 6 }}><View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}><SolarIcon name="close" size={18} color={colors.red} /><Text style={{ flex: 1, color: colors.red, fontWeight: '700' }}>Action failed</Text></View><Text style={{ color: colors.text, lineHeight: 21 }}>{message}</Text></Panel>;
}

function SectionHeading({ title, detail }: { title: string; detail?: string }) {
  return <View style={{ gap: 3 }}><Text style={s.section}>{title}</Text>{detail ? <Text style={s.muted}>{detail}</Text> : null}</View>;
}

function ChangesTab({ changes, loading, fullDiff, expandedFiles, stagedCount, busyAction, commitMessage, setCommitMessage, reload, toggleFull, toggleFile, openFile, gitAction, runAction, confirm }: {
  changes: Changes | null; loading: boolean; fullDiff: boolean; expandedFiles: Record<string, boolean>; stagedCount: number; busyAction: string | null; commitMessage: string; setCommitMessage: (value: string) => void; reload: () => void; toggleFull: () => void; toggleFile: (path: string) => void; openFile: (file: ChangeFile) => void; gitAction: (action: string, relPath?: string, message?: string) => Promise<void>; runAction: (name: string, task: () => Promise<void>) => Promise<boolean>; confirm: (title: string, message: string) => Promise<boolean>;
}) {
  return <>
    <Panel style={{ gap: spacing.sm }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}><View style={{ flex: 1 }}><SectionHeading title="Working tree" detail={changes?.branch ? `Branch · ${changes.branch}` : 'Git status and unified diff'} /></View><IconButton icon="refresh" label="Reload git changes" onPress={reload} disabled={loading || !!busyAction} /></View>
      {changes?.isGitRepo && <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}><Stat label="Files" value={String(changes.files.length)} /><Stat label="Added" value={`+${changes.totalAdd}`} color={colors.green} /><Stat label="Removed" value={`−${changes.totalDel}`} color={colors.red} /></View>}
      {changes?.isGitRepo && <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}><Button title="Stage all" icon="add" kind="secondary" disabled={!!busyAction || changes.files.length === 0} loading={busyAction === 'Staging all changes'} onPress={() => void (async () => { if (await confirm('Stage all changes?', 'Add every changed and untracked workspace file to the Git index?')) await runAction('Staging all changes', () => gitAction('stageAll')); })()} /><Button title="Unstage all" kind="secondary" disabled={!!busyAction || stagedCount === 0} loading={busyAction === 'Unstaging all changes'} onPress={() => void runAction('Unstaging all changes', () => gitAction('unstageAll'))} /><Button title={fullDiff ? 'Use concise diffs' : 'Load full diffs'} kind="secondary" disabled={!!busyAction || loading} onPress={toggleFull} /></View>}
    </Panel>
    {loading && <ActivityIndicator color={colors.accent} accessibilityLabel="Loading git status" />}
    {changes && !changes.isGitRepo && <Empty title="No Git repository" detail="The chat workspace does not contain a Git working tree." />}
    {changes?.isGitRepo && changes.files.length === 0 && !loading && <Empty title="Working tree is clean" detail="No staged or unstaged changes are present in this workspace." />}
    {changes?.files.map(file => <Panel key={file.relPath} style={{ gap: 8 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Pressable onPress={() => openFile(file)} accessibilityRole="link" accessibilityLabel={`Open ${file.relPath} in workspace files`} style={({ pressed }) => [{ flex: 1, minHeight: 44, justifyContent: 'center', opacity: pressed ? .7 : 1 }]}><Text selectable numberOfLines={2} style={{ color: colors.accent, fontFamily: 'Menlo', fontSize: 13, fontWeight: '700' }}>{file.relPath}</Text></Pressable>
        <IconButton icon="code" label={`${expandedFiles[file.relPath] ? 'Collapse' : 'Expand'} diff for ${file.relPath}`} onPress={() => toggleFile(file.relPath)} />
      </View>
      <View style={{ flexDirection: 'row', gap: 7, alignItems: 'center', flexWrap: 'wrap' }}>
        <Chip label={file.untracked ? 'Untracked' : file.staged && file.unstaged ? 'Staged + unstaged' : file.staged ? 'Staged' : 'Unstaged'} active={file.staged} />
        <Text style={{ color: colors.green, fontWeight: '700' }}>+{file.add}</Text><Text style={{ color: colors.red, fontWeight: '700' }}>−{file.del}</Text>
      </View>
      <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
        {file.staged && <Button title="Unstage" kind="secondary" disabled={!!busyAction} loading={busyAction === 'Unstaging file'} onPress={() => void runAction('Unstaging file', () => gitAction('unstage', file.relPath))} />}
        {(!file.staged || file.unstaged) && <Button title={file.staged ? 'Stage new edits' : 'Stage'} kind="secondary" disabled={!!busyAction} loading={busyAction === 'Staging file'} onPress={() => void runAction('Staging file', () => gitAction('stage', file.relPath))} />}
        {!file.untracked && <Button title="Revert file" kind="danger" disabled={!!busyAction} loading={busyAction === 'Reverting file'} onPress={() => void (async () => { if (await confirm('Revert this file?', `Discard staged and unstaged changes to ${file.relPath}? This action cannot be undone.`)) await runAction('Reverting file', () => gitAction('revert', file.relPath)); })()} />}
      </View>
      {expandedFiles[file.relPath] && <DiffText diff={file.diff} />}
    </Panel>)}
      {!!changes?.isGitRepo && stagedCount > 0 && <Panel style={{ gap: 10 }}><SectionHeading title="Commit staged changes" detail={`${stagedCount} ${stagedCount === 1 ? 'file' : 'files'} staged`} /><Field label="Commit message" value={commitMessage} onChangeText={setCommitMessage} placeholder="Describe this commit" maxLength={500} /><Button title="Commit" icon="check" disabled={!!busyAction || !commitMessage.trim()} loading={busyAction === 'Committing changes'} onPress={() => void (async () => { const message = commitMessage.trim(); if (!await confirm('Commit staged changes?', `Create a commit with message: “${message}”?`)) return; const done = await runAction('Committing changes', () => gitAction('commit', undefined, message)); if (done) setCommitMessage(''); })()} /></Panel>}
  </>;
}

function DiffText({ diff }: { diff: string }) {
  if (!diff.trim()) return <Text style={s.muted}>The host returned no diff text for this file.</Text>;
  const lines = diff.split('\n');
  return <ScrollView horizontal style={{ backgroundColor: colors.panel2, borderRadius: 14, maxHeight: 380 }} contentContainerStyle={{ padding: 10 }}><Text selectable style={{ fontFamily: 'Menlo', fontSize: 12, lineHeight: 19 }}>{lines.map((line, index) => <Text key={index} style={{ color: line.startsWith('+') && !line.startsWith('+++') ? colors.green : line.startsWith('-') && !line.startsWith('---') ? colors.red : line.startsWith('@@') ? colors.accent : colors.muted }}>{line}{index < lines.length - 1 ? '\n' : ''}</Text>)}</Text></ScrollView>;
}

function Stat({ label, value, color = colors.text }: { label: string; value: string; color?: string }) {
  return <View style={{ paddingVertical: 6, paddingHorizontal: 10, borderRadius: 10, backgroundColor: colors.panel2, flexDirection: 'row', gap: 5 }}><Text style={s.muted}>{label}</Text><Text style={{ color, fontWeight: '800' }}>{value}</Text></View>;
}

function SubagentsTab({ agents, selectedId, message, setMessage, busyAction, loading, reload, select, open, send, stop }: {
  agents: Subagent[]; selectedId: string; message: string; setMessage: (value: string) => void; busyAction: string | null; loading: boolean; reload: () => void; select: (id: string) => void; open: (id: string) => void; send: () => void; stop: (id: string) => void;
}) {
  const current = agents.find(agent => agent.id === selectedId);
  const currentStatus = displayStatus(current?.status as DesktopContext['status']);
  const isActive = !!current?.live || currentStatus === 'active' || currentStatus === 'inProgress';
  const canSteer = isActive && current?.canAcceptDirectInput !== false;
  return <>
    <Panel style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}><View style={{ flex: 1 }}><SectionHeading title="Subagent sessions" detail={`${agents.length} conversation${agents.length === 1 ? '' : 's'} attached to this chat`} /></View><IconButton icon="refresh" label="Reload subagents" onPress={reload} disabled={loading || !!busyAction} /></Panel>
    {loading && <ActivityIndicator color={colors.accent} accessibilityLabel="Loading subagents" />}
    {!loading && agents.length === 0 && <Empty title="No subagents" detail="This chat has no subagent sessions available from the host." />}
    {agents.map(agent => {
      const name = agent.nickname || agent.agentPath?.split('/').filter(Boolean).at(-1)?.replace(/[_-]+/g, ' ') || agent.role || agent.id;
      const selected = selectedId === agent.id;
      const status = typeof agent.status === 'string' ? agent.status : agent.status?.type || (agent.live ? 'active' : 'idle');
      return <Panel key={agent.id} style={{ gap: 9, borderColor: selected ? colors.accentStrong : colors.line }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}><View style={{ flex: 1, gap: 3 }}><Text style={{ color: colors.text, fontSize: 17, fontWeight: '700' }}>{name}</Text><Text style={s.muted} numberOfLines={2}>{agent.role || agent.agentPath || agent.id}</Text></View><Chip label={status} active={status === 'active'} /></View>
        {(agent.model || agent.effort) && <Text style={s.muted}>{[agent.model, agent.effort].filter(Boolean).join(' · ')}</Text>}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}><Button title="Open chat" icon="chat" kind="secondary" onPress={() => open(agent.id)} /><Button title={selected ? 'Selected for message' : 'Select'} kind="secondary" onPress={() => select(agent.id)} /><Button title="Stop" kind="danger" disabled={!!busyAction || !(agent.live || ['active', 'inProgress'].includes(typeof agent.status === 'string' ? agent.status : agent.status?.type || ''))} loading={busyAction === 'Stopping subagent' && selected} onPress={() => stop(agent.id)} /></View>
      </Panel>;
    })}
    {!!current && <Panel style={{ gap: 10 }}><SectionHeading title={`Message ${current.nickname || current.role || 'subagent'}`} detail={!isActive ? 'No active turn is available to steer. Open the conversation to continue it.' : canSteer ? 'A live turn is available to steer.' : 'This subagent is live but does not accept direct input.'} /><Field label="Message" value={message} onChangeText={setMessage} placeholder="Give this subagent direction" multiline /><View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}><Button title="Steer subagent" icon="send" disabled={!!busyAction || !message.trim() || !canSteer} loading={busyAction === 'Sending subagent message'} onPress={send} /><Button title="Open conversation" kind="secondary" onPress={() => open(current.id)} /></View></Panel>}
  </>;
}

function RunTab({ thread, context, goal, goalDraft, setGoalDraft, shellCommand, setShellCommand, shellOutput, message, setMessage, busyAction, loading, lastTurnId, saveGoal, clearGoal, runShell, review, compact, release, rollback, sendMessage, stopRun, refreshContext }: {
  thread?: Thread; context: DesktopContext | null; goal: string; goalDraft: string; setGoalDraft: (value: string) => void; shellCommand: string; setShellCommand: (value: string) => void; shellOutput: string; message: string; setMessage: (value: string) => void; busyAction: string | null; loading: Record<string, boolean>; lastTurnId?: string; saveGoal: () => void; clearGoal: () => void; runShell: () => void; review: (target: Record<string, string>) => void; compact: () => void; release: () => void; rollback: () => void; sendMessage: () => void; stopRun: () => void; refreshContext: () => void;
}) {
  const [reviewMode, setReviewMode] = useState<ReviewMode>('uncommittedChanges');
  const [reviewBranch, setReviewBranch] = useState('');
  const [reviewSha, setReviewSha] = useState('');
  const [reviewInstructions, setReviewInstructions] = useState('');
  const isActive = !!activeTurn(thread) || !!context?.activeTurnId;
  const latestTurn = thread?.turns?.at(-1);
  const selectedReviewTarget = useCallback((): Record<string, string> => {
    if (reviewMode === 'baseBranch') {
      if (!reviewBranch.trim()) throw new Error('Enter the name of a base branch.');
      return { type: 'baseBranch', branch: reviewBranch.trim() };
    }
    if (reviewMode === 'commit') {
      if (!reviewSha.trim()) throw new Error('Enter a commit SHA.');
      return { type: 'commit', sha: reviewSha.trim() };
    }
    if (reviewMode === 'custom') {
      if (!reviewInstructions.trim()) throw new Error('Enter review instructions.');
      return { type: 'custom', instructions: reviewInstructions.trim() };
    }
    return { type: 'uncommittedChanges' };
  }, [reviewBranch, reviewInstructions, reviewMode, reviewSha]);
  return <>
    <Panel style={{ gap: 10 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}><View style={{ flex: 1 }}><SectionHeading title="Run status" detail={context?.cwd || thread?.cwd || 'Workspace not reported by the host'} /></View><IconButton icon="refresh" label="Refresh run status and goal" onPress={refreshContext} disabled={!!busyAction || !!loading.context} /></View>
      {loading.context && <ActivityIndicator color={colors.accent} accessibilityLabel="Loading run status" />}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}><View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: statusColor(isActive ? 'active' : context?.status) }} /><Text style={{ color: colors.text, fontWeight: '700' }}>{isActive ? 'Active turn' : displayStatus(context?.status)}</Text>{context?.activeTurnId && <Text selectable numberOfLines={1} style={[s.muted, { flex: 1 }]}>{context.activeTurnId}</Text>}</View>
      <Stat label="Tokens used" value={typeof context?.usage?.totalTokens === 'number' ? context.usage.totalTokens.toLocaleString() : context?.usageAvailable === false ? 'Unavailable' : 'Not reported'} />
      <Text style={s.muted}>{[context?.model || thread?.model, context?.reasoningEffort || thread?.reasoningEffort].filter(Boolean).join(' · ') || 'Model details not reported by the host'}</Text>
      {!thread && !loading.context && <Text style={s.error}>The host did not return chat details.</Text>}
    </Panel>

    <Panel style={{ gap: 10 }}><SectionHeading title="Chat goal" detail={goal || 'No goal is set.'} /><Field label="Goal objective" value={goalDraft} onChangeText={setGoalDraft} placeholder="Set a concrete objective for this chat" multiline maxLength={2000} /><View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}><Button title="Save goal" icon="check" disabled={!!busyAction || !goalDraft.trim()} loading={busyAction === 'Saving goal'} onPress={saveGoal} /><Button title="Clear goal" kind="secondary" disabled={!!busyAction || !goal} loading={busyAction === 'Clearing goal'} onPress={clearGoal} /></View></Panel>

    <Panel style={{ gap: 10 }}><SectionHeading title="Message this chat" detail={isActive ? 'This message steers the active turn.' : 'This starts a new turn in this chat.'} /><Field label="Message" value={message} onChangeText={setMessage} placeholder="Send an instruction to this chat" multiline /><View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}><Button title={isActive ? 'Steer run' : 'Send message'} icon="send" disabled={!!busyAction || !message.trim()} loading={busyAction === (isActive ? 'Steering the run' : 'Sending message')} onPress={sendMessage} />{isActive && <Button title="Stop run" icon="stop" kind="danger" disabled={!!busyAction} loading={busyAction === 'Stopping the run'} onPress={stopRun} />}</View></Panel>

    <Panel style={{ gap: 10 }}><SectionHeading title="Code review" detail="Run a review against uncommitted changes, a base branch, a commit, or custom instructions." />
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
        {([
          ['uncommittedChanges', 'Uncommitted'], ['baseBranch', 'Base branch'], ['commit', 'Commit'], ['custom', 'Custom'],
        ] as const).map(([value, label]) => <Chip key={value} label={label} active={reviewMode === value} onPress={() => setReviewMode(value)} />)}
      </ScrollView>
      {reviewMode === 'baseBranch' && <Field label="Base branch" value={reviewBranch} onChangeText={setReviewBranch} placeholder="main" autoCapitalize="none" autoCorrect={false} />}
      {reviewMode === 'commit' && <Field label="Commit SHA" value={reviewSha} onChangeText={setReviewSha} placeholder="Commit SHA" autoCapitalize="none" autoCorrect={false} />}
      {reviewMode === 'custom' && <Field label="Review instructions" value={reviewInstructions} onChangeText={setReviewInstructions} placeholder="What should the review focus on?" multiline />}
      <Button title={`Review ${reviewMode === 'uncommittedChanges' ? 'uncommitted changes' : reviewMode === 'baseBranch' ? 'against base branch' : reviewMode === 'commit' ? 'commit' : 'with custom instructions'}`} icon="search" disabled={!!busyAction} loading={busyAction === 'Starting code review'} onPress={() => { try { review(selectedReviewTarget()); } catch (error) { Alert.alert('Review details required', errorText(error)); } }} />
    </Panel>

    <Panel style={{ gap: 10 }}><SectionHeading title="Run a shell command" detail="The command executes in this chat's workspace." /><Field label="Command" value={shellCommand} onChangeText={setShellCommand} placeholder="git status --short" autoCapitalize="none" autoCorrect={false} multiline /><Button title="Run command" icon="code" disabled={!!busyAction || !shellCommand.trim()} loading={busyAction === 'Running shell command'} onPress={runShell} />{shellOutput ? <OutputBlock title="Command result" value={shellOutput} /> : null}</Panel>

    <Panel style={{ gap: 10 }}><SectionHeading title="Context controls" detail="Compact chat context or release the app-server run." /><View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}><Button title="Compact context" icon="refresh" kind="secondary" disabled={!!busyAction} loading={busyAction === 'Compacting context'} onPress={compact} /><Button title="Release run" kind="secondary" disabled={!!busyAction} loading={busyAction === 'Releasing the run'} onPress={release} /></View></Panel>

    <Panel style={{ gap: 10, borderColor: colors.red }}><SectionHeading title="Roll back latest turn" detail={latestTurn?.id ? `Latest turn · ${latestTurn.id}` : 'No turn is available to revert.'} /><Button title="Revert latest turn" kind="danger" disabled={!!busyAction || !lastTurnId} loading={busyAction === 'Rolling back the latest turn'} onPress={rollback} /></Panel>
  </>;
}

function OutputBlock({ title, value }: { title: string; value: string }) {
  return <View style={{ gap: 6 }}><Text style={s.section}>{title}</Text><ScrollView style={{ maxHeight: 300, backgroundColor: colors.panel2, borderRadius: 14 }} contentContainerStyle={{ padding: 12 }}><Text selectable style={{ color: colors.text, fontFamily: 'Menlo', fontSize: 12, lineHeight: 19 }}>{value}</Text></ScrollView></View>;
}

function SearchTab({ term, setTerm, includeArchived, setIncludeArchived, results, complete, busy, search, open }: {
  term: string; setTerm: (value: string) => void; includeArchived: boolean; setIncludeArchived: (value: boolean) => void; results: SearchResult[]; complete: boolean; busy: boolean; search: () => void; open: (result: SearchResult) => void;
}) {
  return <>
    <Panel style={{ gap: 10 }}><SectionHeading title="Search conversations" detail="Search transcript content on the remote host and open a matching chat." /><Field label="Search query" value={term} onChangeText={setTerm} onSubmitEditing={search} returnKeyType="search" placeholder="Search messages and chats" maxLength={1000} /><Chip label={includeArchived ? 'Archived chats only' : 'Active chats only'} active={includeArchived} onPress={() => setIncludeArchived(!includeArchived)} /><Button title="Search transcripts" icon="search" disabled={busy || !term.trim()} loading={busy} onPress={search} /></Panel>
    {complete && results.length === 0 && <Empty title="No matching conversations" detail="The transcript search completed without any matching results." />}
    {results.map((result, index) => <Pressable key={`${result.id}/${index}`} accessibilityRole="link" accessibilityLabel={`Open ${result.title}`} onPress={() => open(result)} style={({ pressed }) => ({ opacity: pressed ? .72 : 1 })}>
      <Panel style={{ gap: 7 }}><View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}><SolarIcon name="chat" color={colors.accent} /><Text numberOfLines={2} style={{ flex: 1, color: colors.text, fontSize: 16, fontWeight: '700' }}>{result.title}</Text><SolarIcon name="chevron" size={18} color={colors.muted} /></View>{result.snippet ? <Text selectable style={s.muted}>{result.snippet}</Text> : <Text style={s.muted}>The host returned no transcript snippet.</Text>}{result.id ? <Text numberOfLines={1} style={{ color: colors.dim, fontSize: 12 }}>{result.id}</Text> : null}</Panel>
    </Pressable>)}
    {complete && results.some(result => !result.id && !result.url) && <Text style={s.error}>At least one search result has no chat ID or URL, so it cannot be opened.</Text>}
  </>;
}
