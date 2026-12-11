import React from 'react';
import { ActivityIndicator, Pressable, Switch, Text, View } from 'react-native';
import { Button, Chip, Empty, Field, IconButton, Panel, s } from '../../ui/primitives';
import { colors, spacing } from '../../ui/theme';

export function ControlHeader({ title, onBack, right }: { title: string; onBack?: () => void; right?: React.ReactNode }) {
  return <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
    {onBack && <IconButton icon="back" label="Back" onPress={onBack}/>}
    <Text style={[s.title, { flex: 1 }]}>{title}</Text>{right}
  </View>;
}
export function ControlTabs<T extends string>({ tabs, value, onChange }: { tabs: { id: T; label: string }[]; value: T; onChange: (tab: T) => void }) {
  return <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7 }}>{tabs.map(tab => <Chip key={tab.id} label={tab.label} active={value === tab.id} onPress={() => onChange(tab.id)}/>)}</View>;
}
export function ControlSection({ title, detail, children, glass }: { title: string; detail?: string; children?: React.ReactNode; glass?: boolean }) {
  return <Panel glass={glass} style={{ gap: 12 }}><Text style={s.section}>{title}</Text>{detail && <Text style={s.muted}>{detail}</Text>}{children}</Panel>;
}
export function ControlRow({ title, description, value, onValueChange, busy, detail }: { title: string; description?: string; value: boolean; onValueChange: (value: boolean) => void; busy?: boolean; detail?: string }) {
  return <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 5 }}>
    <View style={{ flex: 1, gap: 3 }}><Text style={{ color: colors.text, fontSize: 15, fontWeight: '600' }}>{title}</Text>{description && <Text style={s.muted}>{description}</Text>}{detail && <Text style={{ color: colors.dim, fontSize: 12 }}>{detail}</Text>}</View>
    {busy ? <ActivityIndicator color={colors.accent}/> : <Switch accessibilityLabel={title} value={value} onValueChange={onValueChange} trackColor={{ false: colors.line, true: colors.accentStrong }} thumbColor={value ? colors.text : colors.muted}/>}
  </View>;
}
export function ControlError({ value, onRetry }: { value: string | null; onRetry?: () => void }) {
  if (!value) return null;
  return <Panel style={{ backgroundColor: '#FFF0F0', gap: 8 }}><Text accessibilityRole="alert" style={{ color: colors.red, lineHeight: 21 }}>{value}</Text>{onRetry && <Pressable accessibilityRole="button" onPress={onRetry}><Text style={{ color: colors.accent, fontWeight: '700' }}>Try again</Text></Pressable>}</Panel>;
}
export function BusyAction({ busy, title, pending, onPress, kind = 'secondary' }: { busy: boolean; title: string; pending?: string; onPress: () => void; kind?: 'primary'|'secondary'|'danger' }) {
  return <Button title={busy ? pending || 'Working…' : title} loading={busy} onPress={onPress} kind={kind}/>;
}
export function OptionChips<T extends string>({ label, values, value, onChange }: { label: string; values: { value: T; label: string; detail?: string }[]; value?: T | null; onChange: (value: T) => void }) {
  return <View style={{ gap: 8 }}><Text style={s.section}>{label}</Text><View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{values.map(x => <Chip key={x.value} label={x.label} active={x.value === value} onPress={() => onChange(x.value)}/>)}</View></View>;
}
export { Button, Chip, Empty, Field, IconButton, Panel, s, colors, spacing };
