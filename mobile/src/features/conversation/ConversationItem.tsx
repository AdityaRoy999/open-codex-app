import React, { memo, useCallback, useState } from 'react';
import { Image, Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, { FadeIn, FadeOut, LinearTransition, ReduceMotion, useAnimatedStyle, useReducedMotion, useSharedValue } from 'react-native-reanimated';
import { attachmentBase64 } from '../../core/attachmentFile';
import { Item, itemText } from '../../core/types';
import { useRemote } from '../../state/Provider';
import { SolarIcon } from '../../ui/solar';
import { colors } from '../../ui/theme';
import { ImageEditor, ImageSource } from './ImageEditor';
import { MarkdownView } from './MarkdownView';

export type ConversationItemProps = {
  item: Item;
  threadId: string;
  cwd?: string;
  onOpenChat: (id: string) => void;
  onOpenFile: (path: string) => void;
  onEditImage?: (source: ImageSource, name?: string) => void;
};

type ImageRef = { source: ImageSource; name: string };
const fmt = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2);
const safePath = (value: string) => value.replace(/[\\/]+/g, '/').replace(/\/$/, '');

export const ConversationItem = memo(function ConversationItem(props: ConversationItemProps) {
  const { item, cwd, onOpenChat, onOpenFile, onEditImage } = props;
  const { api } = useRemote();
  const [expanded, setExpanded] = useState(item.status === 'inProgress');
  const [image, setImage] = useState<ImageRef | null>(null);
  const [editingImage, setEditingImage] = useState<ImageRef | null>(null);
  const [editing, setEditing] = useState(false);
  const [savedImageError, setSavedImageError] = useState<string | null>(null);
  const openFile = useCallback((path: string) => onOpenFile(path), [onOpenFile]);
  const updateExpanded = useCallback(() => setExpanded(value => !value), []);
  const toggleImage = useCallback((source: ImageSource, name: string) => setImage({ source, name }), []);
  const imageSource = useCallback((path?: string, url?: string, headers?: Record<string, string>, name?: string) => {
    if (!path && !url) return null;
    const source = path && api ? api.image(path) : { uri: url || path || '', ...(headers ? { headers } : {}) };
    if (!source.uri) return null;
    return { source, name: name || path?.split(/[\\/]/).at(-1) || url?.split('/').at(-1) || 'Image' };
  }, [api]);
  const onSaveEditedImage = useCallback(async (uri: string) => {
    if (!api) throw new Error('Connect to a host before saving this image.');
    const result = await api.request<{ path?: string }>('/api/upload', { filename: 'image-annotated.png', dataBase64: await attachmentBase64(uri) });
    if (!result.path) throw new Error('The host did not return the uploaded image path.');
    const next = api.image(result.path);
    setImage({ source: next, name: 'image-annotated.png' });
    setSavedImageError(null);
  }, [api]);

  const user = item.type === 'userMessage' || item.type === 'user';
  const text = itemText(item);
  const attachments = (item.content ?? []).flatMap(content => {
    const raw = content.type === 'localImage' ? content.path : content.url || content.imageUrl || (typeof content.image_url === 'string' ? content.image_url : (content.image_url as { url?: string } | undefined)?.url);
    if (!['localImage', 'image', 'input_image', 'image_url'].includes(content.type) || !raw) return [];
    const value = imageSource(content.type === 'localImage' ? raw : undefined, raw, undefined, content.name);
    return value ? [value] : [];
  });
  const mentions = (item.content ?? []).filter(part => part.type === 'mention' && (part.path || part.name));

  if (user) return <View style={[styles.userBubble, attachments.length === 0 && mentions.length === 0 && styles.userTextOnly]}>
    {attachments.length > 0 && <View style={styles.imageStrip}>{attachments.map((entry, index) => <Pressable key={`${entry.source.uri}-${index}`} accessibilityRole="imagebutton" accessibilityLabel={`Open ${entry.name}`} onPress={() => toggleImage(entry.source, entry.name)}>
      <Image source={entry.source} resizeMode="cover" style={styles.thumb} onError={() => setSavedImageError('An attached image could not be loaded.')} />
    </Pressable>)}</View>}
    {!!text && <Text selectable style={styles.userText}>{text}</Text>}
    {mentions.map((mention, index) => { const path = String(mention.path || mention.name || ''); return <Pressable key={`${path}-${index}`} accessibilityRole="link" onPress={() => openFile(path)}><Text style={styles.fileLink}>@{mention.name || path.split(/[\\/]/).at(-1) || path}</Text></Pressable>; })}
    {savedImageError && <Text style={styles.error}>{savedImageError}</Text>}
    <ImageViewer image={image} onClose={() => setImage(null)} onEdit={() => {
      if (!image) return;
      const selected = image;
      setImage(null);
      if (onEditImage) onEditImage(selected.source, selected.name);
      else { setEditingImage(selected); setEditing(true); }
    }} />
    {!onEditImage && <ImageEditor visible={editing} source={editingImage?.source ?? null} name={editingImage?.name} onClose={() => { setEditing(false); setEditingImage(null); }} onSave={onSaveEditedImage} />}
  </View>;

  if (item.type === 'agentMessage' || item.type === 'assistantMessage' || item.type === 'message') return <View style={styles.assistant}><MarkdownView source={text} cwd={cwd} onOpenFile={openFile} /></View>;

  if (item.type === 'fileChange') return <Disclosure icon="git-diff" title={fileChangesLabel(item)} expanded={expanded} onPress={updateExpanded}>
    {(item.changes ?? []).map((change, index) => <FileDiff key={`${change.path}-${index}`} path={change.path} diff={change.diff || ''} cwd={cwd} kind={typeof change.kind === 'string' ? change.kind : 'edit'} onOpenFile={openFile} />)}
    {!item.changes?.length && <Text style={styles.muted}>No diff recorded.</Text>}
  </Disclosure>;

  if (item.type === 'reasoning') {
    const summary = Array.isArray(item.summary) ? item.summary.map(part => typeof part === 'string' ? part : part?.text || '').join('\n\n') : typeof item.summary === 'string' ? item.summary : '';
    const body = `${summary}${item.content?.length ? `\n\n${item.content.map(part => part.text || '').join('\n\n')}` : ''}`.trim();
    if (!body) return null;
    const [heading, ...rest] = body.split('\n');
    const detail = rest.join('\n').trim();
    return <Disclosure icon="brain-linear" title={heading.replace(/\*\*/g, '').trim() || 'Thinking'} expanded={expanded} onPress={updateExpanded}>
      {detail ? <MarkdownView source={detail} cwd={cwd} onOpenFile={openFile} compact /> : <Text style={styles.muted}>Reasoning summary</Text>}
    </Disclosure>;
  }

  if (item.type === 'commandExecution') {
    const command = Array.isArray(item.command) ? item.command.join(' ') : String(item.command || 'command');
    const failed = item.status !== 'inProgress' && Number(item.exitCode ?? 0) !== 0;
    return <Disclosure icon="file-terminal-linear" title={item.status === 'inProgress' ? `Running ${command}` : failed ? `Command failed (${command})` : `Ran ${command}`} expanded={expanded || item.status === 'inProgress'} onPress={updateExpanded} badge={item.status === 'inProgress' ? 'Running' : failed ? `Exit ${item.exitCode}` : 'Success'}>
      <View style={styles.terminal}><Text selectable style={styles.mono}>$ {command}{item.aggregatedOutput ? `\n\n${item.aggregatedOutput}` : ''}</Text></View>
    </Disclosure>;
  }

  if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    const heading = `${item.server ? `${item.server}.` : ''}${item.tool || 'Tool'}`;
    const detail = `Arguments\n${fmt(item.arguments)}${item.error ? `\n\nError\n${fmt(item.error)}` : item.result != null ? `\n\nResult\n${fmt(item.result)}` : ''}`;
    return <Disclosure icon="widget-2-linear" title={heading} expanded={expanded} onPress={updateExpanded} badge={item.status || 'done'}><Text selectable style={styles.mono}>{detail}</Text></Disclosure>;
  }

  if (item.type === 'subAgentActivity') {
    if (item.kind === 'interacted') return null;
    const id = String(item.agentThreadId || '');
    const agent = String(item.agentPath || id || 'Subagent').split('/').filter(Boolean).at(-1)?.replace(/[_-]+/g, ' ') || 'Subagent';
    const label = `${agent.charAt(0).toUpperCase()}${agent.slice(1)} ${item.kind === 'started' ? 'started working' : item.kind === 'completed' ? 'finished' : 'updated'}`;
    return <Pressable accessibilityRole={id ? 'button' : undefined} accessibilityLabel={id ? `Open ${label}` : label} disabled={!id} onPress={() => id && onOpenChat(id)} style={[styles.activity, !id && { opacity: .75 }]}><SolarIcon name="users-group-rounded-linear" size={18} color={colors.purple} /><Text style={styles.activityTitle}>{label}</Text>{id && <SolarIcon name="alt-arrow-right-linear" size={15} color={colors.dim} />}</Pressable>;
  }

  if (item.type === 'plan') return text.trim() ? <Disclosure icon="clipboard-list-linear" title="Plan" expanded={expanded} onPress={updateExpanded}><MarkdownView source={text} cwd={cwd} onOpenFile={openFile} /></Disclosure> : null;
  if (item.type === 'webSearch') return <Disclosure icon="global-linear" title={String(item.query || (typeof item.action === 'object' && item.action ? (item.action as { url?: string }).url : '') || 'Web search')} expanded={expanded} onPress={updateExpanded}><Text selectable style={styles.mono}>{fmt(item)}</Text></Disclosure>;
  if (item.type === 'collabAgentToolCall') return <Disclosure icon="users-group-rounded-linear" title={`${item.tool || 'Collaborator'}${item.prompt ? ` · ${item.prompt}` : ''}`} expanded={expanded} onPress={updateExpanded} badge={item.status || 'done'}><Text selectable style={styles.mono}>{fmt(item)}</Text></Disclosure>;
  if (['contextCompaction', 'enteredReviewMode', 'exitedReviewMode'].includes(item.type)) return <View style={styles.separator}><Text style={styles.muted}>{item.type === 'contextCompaction' ? 'Context compacted' : item.type === 'enteredReviewMode' ? 'Entered review mode' : 'Exited review mode'}</Text></View>;
  if (item.type === 'imageView') {
    const path = String(item.path || '');
    const entry = imageSource(path, undefined, undefined, path.split(/[\\/]/).at(-1));
    return entry && <Pressable accessibilityRole="imagebutton" accessibilityLabel={`Open viewed image ${entry.name}`} onPress={() => toggleImage(entry.source, entry.name)}><Image source={entry.source} resizeMode="contain" style={styles.activityImage} /></Pressable>;
  }
  return <Disclosure icon="widget-linear" title={item.type || 'Activity'} expanded={expanded} onPress={updateExpanded}><Text selectable style={styles.mono}>{fmt(item)}</Text></Disclosure>;
});

function fileChangesLabel(item: Item) {
  const changes = item.changes ?? [];
  if (changes.length === 1) return `Edited ${changes[0].path.split(/[\\/]/).at(-1) || changes[0].path}`;
  return `Edited ${changes.length} files`;
}

function Disclosure({ icon, title, children, expanded, onPress, badge }: { icon: string; title: string; children: React.ReactNode; expanded: boolean; onPress: () => void; badge?: string }) {
  const reducedMotion = useReducedMotion();
  const transition = reducedMotion ? undefined : LinearTransition.duration(220).reduceMotion(ReduceMotion.System);
  return <View style={styles.disclosure}>
    <Pressable accessibilityRole="button" accessibilityLabel={`${expanded ? 'Collapse' : 'Expand'} ${title}`} accessibilityState={{ expanded }} onPress={onPress} style={styles.disclosureHeader}>
      <SolarIcon name={icon} size={17} color={colors.accent} />
      <Text style={styles.disclosureTitle}>{title}</Text>
      {!!badge && <Text style={[styles.badge, badge === 'Running' && { color: colors.amber }, /^Exit/.test(badge) && { color: colors.red }]}>{badge}</Text>}
      <SolarIcon name={expanded ? 'alt-arrow-down-linear' : 'alt-arrow-right-linear'} size={15} color={colors.dim} />
    </Pressable>
    {expanded && <Animated.View layout={transition} entering={reducedMotion ? undefined : FadeIn.duration(180)} exiting={reducedMotion ? undefined : FadeOut.duration(120)} style={styles.disclosureBody}>{children}</Animated.View>}
  </View>;
}

function FileDiff({ path, diff, cwd, kind, onOpenFile }: { path: string; diff: string; cwd?: string; kind: string; onOpenFile: (path: string) => void }) {
  const stats = diff.split('\n').reduce((count, line) => {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@') || line.startsWith('diff ') || line.startsWith('index ')) return count;
    if (line.startsWith('+')) count.add++;
    if (line.startsWith('-')) count.del++;
    return count;
  }, { add: 0, del: 0 });
  const relative = cwd && safePath(path.toLowerCase()).startsWith(`${safePath(cwd.toLowerCase())}/`) ? path.slice(cwd.length + (path[cwd.length] === '/' || path[cwd.length] === '\\' ? 1 : 0)) : path;
  return <View style={styles.diffFile}>
    <Pressable accessibilityRole="link" accessibilityLabel={`Open file ${relative}`} onPress={() => onOpenFile(path)} style={styles.diffHeader}><Text numberOfLines={2} style={styles.diffPath}>{relative}</Text><Text style={styles.diffStats}><Text style={{ color: colors.green }}>+{stats.add}</Text><Text style={{ color: colors.red }}> −{stats.del}</Text></Text></Pressable>
    <Text style={styles.diffKind}>{kind}</Text>
    <ScrollView horizontal showsHorizontalScrollIndicator><Text selectable style={styles.diffCode}>{(diff || 'No diff recorded').split('\n').map((line, index) => <Text key={index} style={line.startsWith('+') && !line.startsWith('+++') ? { color: colors.green } : line.startsWith('-') && !line.startsWith('---') ? { color: colors.red } : line.startsWith('@@') ? { color: colors.accent } : undefined}>{line}\n</Text>)}</Text></ScrollView>
  </View>;
}

function ImageViewer({ image, onClose, onEdit }: { image: ImageRef | null; onClose: () => void; onEdit: () => void }) {
  const window = useWindowDimensions();
  const scale = useSharedValue(1); const startScale = useSharedValue(1);
  const x = useSharedValue(0); const y = useSharedValue(0); const startX = useSharedValue(0); const startY = useSharedValue(0);
  const transformStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }, { translateY: y.value }, { scale: scale.value }] }));
  // Gesture callbacks intentionally update Reanimated shared values on touch events.
  // eslint-disable-next-line react-hooks/immutability
  const pinch = Gesture.Pinch().onStart(() => { startScale.value = scale.value; }).onUpdate(event => { scale.value = Math.max(1, Math.min(5, startScale.value * event.scale)); });
  // eslint-disable-next-line react-hooks/immutability
  const pan = Gesture.Pan().minDistance(2).onStart(() => { startX.value = x.value; startY.value = y.value; }).onUpdate(event => { if (scale.value > 1) { x.value = startX.value + event.translationX; y.value = startY.value + event.translationY; } });
  const gestures = Gesture.Simultaneous(pinch, pan);
  return <Modal visible={!!image} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
    <GestureHandlerRootView style={{ flex: 1 }}><View style={styles.viewerBackdrop}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close image preview" onPress={onClose} style={styles.viewerClose}><SolarIcon name="close-linear" color={colors.text}/></Pressable>
      {image && <GestureDetector gesture={gestures}><Animated.View style={[{ width: window.width, height: window.height * .78, alignItems: 'center', justifyContent: 'center' }, transformStyle]}>
        <Image source={image.source} resizeMode="contain" style={{ width: window.width, height: window.height * .78 }} />
      </Animated.View></GestureDetector>}
      {image && <View style={styles.viewerFooter}><Text numberOfLines={1} style={[styles.muted, { flex: 1 }]}>{image.name}</Text><Pressable accessibilityRole="button" accessibilityLabel="Annotate image" onPress={onEdit} style={styles.editButton}><SolarIcon name="gallery-edit-linear" size={17} color={colors.bg}/><Text style={styles.editButtonText}>Annotate</Text></Pressable></View>}
    </View></GestureHandlerRootView>
  </Modal>;
}

const styles = StyleSheet.create({
  userBubble: { alignSelf: 'flex-end', maxWidth: '92%', gap: 8, padding: 11, borderRadius: 16, backgroundColor: colors.panel2 },
  userTextOnly: { paddingVertical: 9, paddingHorizontal: 12 }, userText: { color: colors.text, fontSize: 15, lineHeight: 22 }, assistant: { alignSelf: 'stretch', paddingVertical: 3 },
  imageStrip: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 }, thumb: { width: 200, height: 160, borderRadius: 11, backgroundColor: colors.panel2 }, fileLink: { color: colors.accent, fontSize: 13, textDecorationLine: 'underline' },
  disclosure: { backgroundColor: colors.panel, borderRadius: 14 }, disclosureHeader: { minHeight: 46, flexDirection: 'row', alignItems: 'center', gap: 9, paddingHorizontal: 12 }, disclosureTitle: { flex: 1, color: colors.text, fontSize: 13, fontWeight: '600' }, disclosureBody: { gap: 9, padding: 11 },
  badge: { color: colors.muted, fontSize: 11, fontWeight: '700' }, terminal: { padding: 11, borderRadius: 9, backgroundColor: '#0B0E14', borderWidth: 1, borderColor: colors.line }, mono: { color: '#D8E0EB', fontFamily: 'monospace', fontSize: 12, lineHeight: 18 }, muted: { color: colors.muted, fontSize: 12, lineHeight: 18 }, error: { color: colors.red, fontSize: 12 },
  activity: { flexDirection: 'row', alignItems: 'center', gap: 9, minHeight: 42, paddingHorizontal: 10, borderRadius: 10, backgroundColor: colors.panel }, activityTitle: { flex: 1, color: colors.text, fontSize: 13, fontWeight: '600' }, separator: { alignItems: 'center', paddingVertical: 8 }, activityImage: { width: 240, height: 190, backgroundColor: colors.panel2, borderRadius: 12 },
  diffFile: { overflow: 'hidden', borderRadius: 14, backgroundColor: colors.panel2 }, diffHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 10 }, diffPath: { color: colors.accent, textDecorationLine: 'underline', fontSize: 12, fontWeight: '700', flex: 1 }, diffStats: { fontSize: 11, fontWeight: '700' }, diffKind: { paddingHorizontal: 10, paddingBottom: 7, color: colors.muted, fontSize: 12, textTransform: 'uppercase' }, diffCode: { color: colors.text, fontFamily: 'monospace', fontSize: 12, lineHeight: 18, paddingHorizontal: 10, paddingBottom: 8 },
  viewerBackdrop: { flex: 1, backgroundColor: 'rgba(3,5,9,.96)', alignItems: 'center', justifyContent: 'center' }, viewerClose: { position: 'absolute', zIndex: 2, right: 18, top: 48, width: 44, height: 44, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.panel2, borderRadius: 22 }, viewerFooter: { position: 'absolute', bottom: 36, left: 16, right: 16, flexDirection: 'row', alignItems: 'center', gap: 12 }, editButton: { minHeight: 42, paddingHorizontal: 14, borderRadius: 11, flexDirection: 'row', alignItems: 'center', gap: 7, backgroundColor: colors.accent }, editButtonText: { color: colors.bg, fontSize: 13, fontWeight: '800' },
});
