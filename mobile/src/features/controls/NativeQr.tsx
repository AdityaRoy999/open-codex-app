import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import Svg, { Rect } from 'react-native-svg';
import { useRemote } from '../../state/Provider';
import { colors } from '../../ui/theme';

/** Parse the host's small, square unit-cell QR SVG and render it using native SVG nodes. */
function modulesFromSvg(source: string): boolean[][] {
  const viewBox = source.match(/viewBox=["']0 0 (\d+) (\d+)["']/i);
  const width = Number(viewBox?.[1]); const height = Number(viewBox?.[2]);
  if (!width || width !== height || width > 200) throw new Error('The host returned an unsupported QR image.');
  const cells = Array.from({ length: height }, () => Array.from({ length: width }, () => false));
  for (const rect of source.matchAll(/<rect x=["'](\d+)["'] y=["'](\d+)["'] width=["'](\d+)["'] height=["'](\d+)["']\/?>/gi)) {
    const x = Number(rect[1]); const y = Number(rect[2]); const w = Number(rect[3]); const h = Number(rect[4]);
    if (w !== 1 || h !== 1 || x >= width || y >= height) continue;
    cells[y][x] = true;
  }
  if (!cells.some(row => row.some(Boolean))) throw new Error('The QR image contains no modules.');
  return cells;
}
export function NativeQr({ text = '' }: { text?: string }) {
  const { api, host } = useRemote(); const [cells, setCells] = useState<boolean[][] | null>(null); const [error, setError] = useState<string | null>(null);
  useEffect(() => { let active = true; (async () => {
    try {
      await Promise.resolve();
      if (!api) throw new Error('Pair a host before generating a QR code.');
      const response = await fetch(api.url + '/api/qr' + (text ? '?text=' + encodeURIComponent(text) : ''), { headers: host?.token ? { Authorization: 'Bearer ' + host.token } : {} });
      if (!response.ok) throw new Error('Host returned ' + response.status + ' while generating QR.');
      const source = await response.text();
      if (active) setCells(modulesFromSvg(source));
    } catch (e) { if (active) setError(e instanceof Error ? e.message : 'Could not generate pairing QR.'); }
  })(); return () => { active = false; }; }, [api, host?.token, text]);
  if (error) return <Text accessibilityRole="alert" style={{ color: colors.red }}>{error}</Text>;
  if (!cells) return <ActivityIndicator color={colors.accent}/>;
  const size = cells.length;
  return <View accessibilityLabel="Host pairing QR code" style={{ padding: 10, alignSelf: 'flex-start', borderRadius: 14, backgroundColor: '#FFFFFF' }}><Svg width={216} height={216} viewBox={'0 0 ' + size + ' ' + size}><Rect width={size} height={size} fill="#FFFFFF"/>{cells.flatMap((row, y) => row.flatMap((dark, x) => dark ? [<Rect key={x + ':' + y} x={x} y={y} width={1} height={1} fill="#090B10"/>] : []))}</Svg></View>;
}
