import React from 'react';
import { Image } from 'react-native';
import { SvgXml } from 'react-native-svg';
import iconSet from './solar-icons.json';
import type { IconifyIcon } from '@iconify/types';
import { colors } from './theme';
type Props = { name: string; size?: number; color?: string };
const names: Record<string, string> = {
  add: 'add-circle-linear', search: 'magnifer-line-duotone', settings: 'settings-linear', back: 'alt-arrow-left-linear',
  chevron: 'alt-arrow-right-linear', send: 'plain-linear', stop: 'stop-linear', paperclip: 'paperclip-linear',
  refresh: 'refresh-linear', folder: 'folder-linear', file: 'file-linear', more: 'menu-dots-linear', image: 'gallery-linear',
  lock: 'lock-keyhole-linear', check: 'check-linear', close: 'close-linear', chat: 'chat-round-dots-linear', code: 'code-linear',
  'git-diff': 'code-square-linear', 'git-branch-linear': 'branching-paths-up-linear', 'brain-linear': 'lightbulb-bolt-linear',
};
const icons = (iconSet as unknown as { icons: Record<string, IconifyIcon> }).icons;
export function SolarIcon({ name, size = 22, color = colors.text }: Props) {
  if (name === 'codex') return <Image source={require('../../assets/codex-mark.png')} resizeMode="contain" style={{width:size,height:size}}/>;
  const icon = icons[names[name] ?? name] ?? icons['question-circle-linear'];
  const body = icon?.body?.replace(/currentColor/g, color) ?? icons['question-circle-linear']?.body?.replace(/currentColor/g, color) ?? '';
  return <SvgXml xml={`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${icon?.width ?? 24} ${icon?.height ?? 24}">${body}</svg>`} width={size} height={size} />;
}
