import React, { memo, useMemo } from 'react';
import { Alert, Linking, ScrollView, Text, View } from 'react-native';
import { useRemote } from '../../state/Provider';
import { colors } from '../../ui/theme';
import { createMarkdownParser, markdownBlocks, MarkdownNode, safeExternalUrl } from './markdown';

const parser = createMarkdownParser();
type Props = { source?: string; compact?: boolean; cwd?: string; onOpenFile?: (path: string) => void; onOpenLink?: (url: string) => void };

export const MarkdownView = memo(function MarkdownView({ source = '', compact = false, cwd, onOpenFile, onOpenLink }: Props) {
  const { api } = useRemote();
  const localizeLink = useMemo(() => (url: string) => {
    if (url.startsWith('/') && api) return api.reachableUrl(`${api.url}${url}`);
    if (api && /^(https?:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?\//i.test(url)) {
      try { return api.reachableUrl(new URL(url.includes('://') ? url : `http://${url}`).toString()); } catch { return url; }
    }
    return url;
  }, [api]);
  const nodes = useMemo(() => markdownBlocks(source, parser), [source]);
  return <View style={{ gap: compact ? 5 : 8 }}>
    {nodes.map((node, index) => <Block key={`${node.type}-${index}`} node={node} compact={compact} onOpenFile={onOpenFile} cwd={cwd} localizeLink={localizeLink} onOpenLink={onOpenLink} />)}
  </View>;
});

function Inline({ nodes = [], onOpenLink, localizeLink }: { nodes?: MarkdownNode[]; onOpenLink?: (url: string) => void; localizeLink?: (url: string) => string }) {
  return <Text style={{ color: colors.text, fontSize: 15, lineHeight: 23 }}>
    {nodes.map((node, index) => <InlineNode key={`${node.type}-${index}`} node={node} onOpenLink={onOpenLink} localizeLink={localizeLink} />)}
  </Text>;
}

function InlineNode({ node, onOpenLink, localizeLink }: { node: MarkdownNode; onOpenLink?: (url: string) => void; localizeLink?: (url: string) => string }): React.ReactNode {
  const child = node.children?.map((part, i) => <InlineNode key={`${part.type}-${i}`} node={part} onOpenLink={onOpenLink} localizeLink={localizeLink} />);
  if (node.type === 'strong') return <Text style={{ fontWeight: '800' }}>{child}{node.text}</Text>;
  if (node.type === 'emphasis') return <Text style={{ fontStyle: 'italic' }}>{child}{node.text}</Text>;
  if (node.type === 'deleted') return <Text style={{ textDecorationLine: 'line-through', color: colors.muted }}>{child}{node.text}</Text>;
  if (node.type === 'inlineCode') return <Text style={{ color: colors.text, backgroundColor: colors.panel2, fontFamily: 'monospace' }}>{node.text}</Text>;
  if (node.type === 'link') {
    const localized = node.href && localizeLink ? localizeLink(node.href) : node.href;
    const url = safeExternalUrl(localized);
    return <Text accessibilityRole="link" style={{ color: colors.accent, textDecorationLine: 'underline' }} onPress={() => {
      if (!url) return;
      if (onOpenLink) onOpenLink(url);
      else void Linking.openURL(url).catch(() => Alert.alert('Could not open link', url));
    }}>{child || node.text}</Text>;
  }
  if (node.type === 'image') return <Text style={{ color: colors.accent }}>[Image: {node.text || node.href || 'image'}]</Text>;
  if (node.type === 'html') return null;
  return <Text>{node.text ?? child}</Text>;
}

function Block({ node, compact, cwd, onOpenFile, onOpenLink, localizeLink }: { node: MarkdownNode; compact: boolean; cwd?: string; onOpenFile?: (path: string) => void; onOpenLink?: (url: string) => void; localizeLink?: (url: string) => string }) {
  const children = node.children ?? [];
  const childProps = { compact, cwd, onOpenFile, onOpenLink, localizeLink };
  if (node.type === 'paragraph') return <Text style={{ color: colors.text, fontSize: 15, lineHeight: 23 }}>{children.map((part, index) => part.type === 'text' ? <FileLinks key={index} text={part.text || ''} cwd={cwd} onOpenFile={onOpenFile} /> : <InlineNode key={index} node={part} onOpenLink={onOpenLink} localizeLink={localizeLink} />)}</Text>;
  if (node.type === 'heading') {
    const size = node.level === 1 ? 24 : node.level === 2 ? 21 : node.level === 3 ? 18 : 16;
    return <Text style={{ color: colors.text, fontSize: size, lineHeight: size + 7, fontWeight: '800', marginTop: node.level === 1 ? 8 : 3 }}>{children.map((part, index) => <InlineNode key={index} node={part} onOpenLink={onOpenLink} localizeLink={localizeLink} />)}</Text>;
  }
  if (node.type === 'blockquote') return <View style={{ borderLeftWidth: 3, borderLeftColor: colors.accentStrong, paddingLeft: 12, gap: 6 }}>{children.map((child, i) => <Block key={i} node={child} {...childProps} />)}</View>;
  if (node.type === 'list') {
    let ordinal = node.index || 1;
    return <View style={{ gap: 5 }}>{children.map((child, i) => {
      const number = child.type === 'listItem' ? ordinal++ : ordinal;
      return <View key={i} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingLeft: 5 }}>
        <Text style={{ color: colors.accent, fontSize: 14, lineHeight: 23 }}>{node.ordered ? `${number}.` : '•'}</Text>
        <View style={{ flex: 1, gap: 5 }}>{(child.children ?? []).map((part, j) => <Block key={j} node={part} {...childProps} />)}</View>
      </View>;
    })}</View>;
  }
  if (node.type === 'listItem' || node.type === 'tableSection') return <>{children.map((child, i) => <Block key={i} node={child} {...childProps} />)}</>;
  if (node.type === 'codeBlock') return <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ backgroundColor: '#0C1018', borderColor: colors.line, borderWidth: 1, borderRadius: 10 }} contentContainerStyle={{ padding: 12 }}>
    <Text selectable style={{ color: '#DAE4F2', fontFamily: 'monospace', fontSize: 12, lineHeight: 18 }}>{node.language ? `${node.language}\n` : ''}{node.text}</Text>
  </ScrollView>;
  if (node.type === 'table') {
    const rows = flattenTableRows(children);
    const columns = Math.max(1, ...rows.map(row => row.children?.length ?? 0));
    const widths = Array.from({ length: columns }, (_, column) => Math.max(92, ...rows.map(row => Math.min(240, [...(row.children?.[column]?.children ?? [])].reduce((sum, part) => sum + (part.text?.length ?? 0), 0) * 7 + 24))));
    return <ScrollView horizontal showsHorizontalScrollIndicator style={{ borderWidth: 1, borderColor: colors.line, borderRadius: 8 }}><View>
      {rows.map((row, i) => <View key={i} style={{ flexDirection: 'row', backgroundColor: i === 0 ? colors.panel2 : colors.panel, borderBottomWidth: i === rows.length - 1 ? 0 : 1, borderBottomColor: colors.line }}>
        {(row.children ?? []).map((cell, j) => <View key={j} style={{ width: widths[j], padding: 9, borderRightWidth: 1, borderRightColor: colors.line }}>
          <Text style={{ color: colors.text, fontWeight: i === 0 ? '700' : '400', fontSize: 13, lineHeight: 20 }}>{cell.children?.map((part, index) => <InlineNode key={index} node={part} onOpenLink={onOpenLink} localizeLink={localizeLink} />)}</Text>
        </View>)}
      </View>)}
    </View></ScrollView>;
  }
  if (node.type === 'horizontalRule') return <View style={{ height: 1, backgroundColor: colors.line, marginVertical: 5 }} />;
  if (node.type === 'html') return null;
  if (node.type === 'strong' || node.type === 'emphasis' || node.type === 'deleted' || node.type === 'link') return <Inline nodes={[node]} onOpenLink={onOpenLink} localizeLink={localizeLink} />;
  return <Inline nodes={children} onOpenLink={onOpenLink} localizeLink={localizeLink} />;
}

function FileLinks({ text, cwd, onOpenFile }: { text: string; cwd?: string; onOpenFile?: (path: string) => void }) {
  if (!cwd || !onOpenFile) return <Text>{text}</Text>;
  const pattern = /(?:\.{0,2}[\\/])?(?:[\w@.-]+[\\/])*[\w@.-]+\.(?:ts|tsx|js|jsx|py|rs|go|java|kt|swift|json|ya?ml|toml|md|html|css|scss|sh|sql|txt|c|cc|cpp|h|hpp|cs|rb|php)/g;
  const parts: React.ReactNode[] = [];
  let last = 0, match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    const file = match[0].replace(/[),.;:]+$/, '');
    const path = file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file) ? file : `${cwd.replace(/[\\/]$/, '')}/${file}`;
    parts.push(<Text key={`${match.index}-${file}`} style={{ color: colors.accent, textDecorationLine: 'underline' }} onPress={() => onOpenFile(path)}>{file}</Text>);
    last = match.index + file.length;
  }
  if (!parts.length) return <Text>{text}</Text>;
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

function flattenTableRows(nodes: MarkdownNode[]): MarkdownNode[] {
  const rows: MarkdownNode[] = [];
  const walk = (node: MarkdownNode) => {
    if (node.type === 'tableRow') rows.push(node);
    else node.children?.forEach(walk);
  };
  nodes.forEach(walk);
  return rows;
}
