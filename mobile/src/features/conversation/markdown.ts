import MarkdownIt from 'markdown-it';
type Token = { type: string; tag: string; content: string; info: string; children?: Token[] | null; attrs?: [string, string | number][] | null; attrGet: (name: string) => string | number | null };
type Parser = { parse: (source: string, env: Record<string, unknown>) => Token[] };

export type MarkdownNode = {
  type: string; text?: string; href?: string; title?: string; level?: number; ordered?: boolean; index?: number;
  start?: number; end?: number; language?: string; align?: string; children?: MarkdownNode[];
};

export function createMarkdownParser(): Parser {
  return new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false }) as unknown as Parser;
}

const defaultParser = createMarkdownParser();

function inlineTokens(tokens: Token[] = []): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'text' || token.type === 'text_special') nodes.push({ type: 'text', text: token.content });
    else if (token.type === 'code_inline') nodes.push({ type: 'inlineCode', text: token.content });
    else if (token.type === 'html_inline') nodes.push({ type: 'html', text: token.content });
    else if (token.type === 'image') nodes.push({ type: 'image', text: token.content || String(token.attrGet('alt') || 'Image'), href: String(token.attrGet('src') || '') || undefined, title: String(token.attrGet('title') || '') || undefined });
    else if (token.type === 'softbreak' || token.type === 'hardbreak') nodes.push({ type: 'break' });
    else if (['strong_open', 'em_open', 's_open', 'link_open'].includes(token.type)) {
      const family = token.type.slice(0, -5);
      const inner: Token[] = [];
      let depth = 1;
      for (i++; i < tokens.length && depth; i++) {
        if (tokens[i].type === token.type) depth++;
        else if (tokens[i].type === `${family}_close`) depth--;
        if (depth) inner.push(tokens[i]);
      }
      // The loop leaves `i` on the token after the matching close because its
      // increment runs after the close is consumed. Let the outer loop visit
      // that sibling instead of silently skipping it.
      i--;
      nodes.push({ type: family === 'em' ? 'emphasis' : family === 's' ? 'deleted' : family === 'link' ? 'link' : family, href: family === 'link' ? String(token.attrGet('href') || '') || undefined : undefined, children: inlineTokens(inner) });
    } else if (token.content) nodes.push({ type: 'text', text: token.content });
  }
  return nodes;
}

export function markdownBlocks(markdown: string, parser: Parser = defaultParser): MarkdownNode[] {
  const tokens = parser.parse(String(markdown ?? ''), {});
  return parseBlockTokens(tokens);
}

function parseBlockTokens(tokens: Token[]): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.type.endsWith('_open') || !['paragraph_open', 'heading_open', 'blockquote_open', 'bullet_list_open', 'ordered_list_open', 'list_item_open', 'table_open', 'thead_open', 'tbody_open', 'tr_open', 'th_open', 'td_open'].includes(token.type)) {
      if (token.type === 'fence' || token.type === 'code_block') nodes.push({ type: 'codeBlock', text: token.content, language: token.info.trim().split(/\s+/)[0] || undefined });
      else if (token.type === 'hr') nodes.push({ type: 'horizontalRule' });
      else if (token.type === 'html_block') nodes.push({ type: 'html', text: token.content });
      else if (token.type === 'inline') nodes.push(...inlineTokens(token.children ?? []));
      continue;
    }
    const family = token.type.slice(0, -5);
    const inner: Token[] = [];
    let depth = 1;
    for (i++; i < tokens.length && depth; i++) {
      if (tokens[i].type === token.type) depth++;
      else if (tokens[i].type === `${family}_close`) depth--;
      if (depth) inner.push(tokens[i]);
    }
    // See inlineTokens above: preserve the first block sibling after a
    // nested/open-close pair.
    i--;
    if (family === 'paragraph') nodes.push({ type: 'paragraph', children: inlineTokens(inner.find(part => part.type === 'inline')?.children ?? []) });
    else if (family === 'heading') nodes.push({ type: 'heading', level: Number(token.tag.slice(1)) || 1, children: inlineTokens(inner.find(part => part.type === 'inline')?.children ?? []) });
    else if (family === 'blockquote') nodes.push({ type: 'blockquote', children: parseBlockTokens(inner) });
    else if (family === 'bullet_list' || family === 'ordered_list') nodes.push({ type: 'list', ordered: family === 'ordered_list', index: Number(token.attrGet('start') || 1), children: parseBlockTokens(inner) });
    else if (family === 'list_item') nodes.push({ type: 'listItem', children: parseBlockTokens(inner) });
    else if (family === 'table') nodes.push({ type: 'table', children: parseBlockTokens(inner) });
    else if (family === 'thead' || family === 'tbody') nodes.push({ type: 'tableSection', children: parseBlockTokens(inner) });
    else if (family === 'tr') nodes.push({ type: 'tableRow', children: parseBlockTokens(inner) });
    else {
      const inline = inner.find(part => part.type === 'inline');
      const style = token.attrs?.find(([key]) => key === 'style')?.[1];
      const align = typeof style === 'string' ? style.match(/text-align:\s*(left|center|right)/)?.[1] : undefined;
      nodes.push({ type: 'tableCell', align, children: inlineTokens(inline?.children ?? []) });
    }
  }
  return nodes;
}

export function markdownPlainText(markdown: string, parser: Parser = defaultParser): string {
  return markdownBlocks(markdown, parser).map(plainNode).join('\n').trim();
}

export function plainNode(node: MarkdownNode): string {
  if (node.text) return node.text;
  if (['strong', 'emphasis', 'deleted', 'link'].includes(node.type)) return (node.children ?? []).map(plainNode).join('');
  if (node.type === 'tableCell') return (node.children ?? []).map(plainNode).join('');
  return (node.children ?? []).map(plainNode).join(node.type === 'tableRow' ? ' | ' : '');
}

export function safeExternalUrl(url?: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return ['http:', 'https:', 'mailto:'].includes(parsed.protocol) ? parsed.toString() : null;
  } catch { return null; }
}
