import React, { useCallback, useEffect, useState } from 'react';
import { Alert, ScrollView, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { router } from 'expo-router';
import { Host } from '../core/types';
import { useRemote } from '../state/Provider';
import { Button, ControlError, ControlHeader, ControlRow, ControlSection, Field, IconButton, Panel, s, colors } from '../features/controls/common';
import { HostStatus, PinResponse, TunnelResponse } from '../features/controls/types';
import { NativeQr } from '../features/controls/NativeQr';

function errorText(error: unknown) { return error instanceof Error ? error.message : 'Host request failed.'; }
export default function HostsRoute() {
  const { api, host, hosts, connection, addHost, selectHost, signOut } = useRemote();
  const [address, setAddress] = useState(''); const [pin, setPin] = useState('');
  const [status, setStatus] = useState<HostStatus | null>(null); const [newPin, setNewPin] = useState<string | null>(null); const [pairingUrl, setPairingUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null); const [error, setError] = useState<string | null>(null);
  const loadStatus = useCallback(async () => {
    if (!api) { setStatus(null); return; }
    try { const next = await api.request<HostStatus>('/api/status'); setStatus(next); setPairingUrl(current => current ?? next.tunnelPairUrl ?? next.lanPairUrl ?? null); } catch (e) { setError(errorText(e)); }
  }, [api]);
  useEffect(() => {
    let active = true;
    if (api) void api.request<HostStatus>('/api/status').then(next => {
      if (active) { setStatus(next); setPairingUrl(current => current ?? next.tunnelPairUrl ?? next.lanPairUrl ?? null); }
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [api]);
  const pair = async () => {
    if (busy) return; setBusy('pair'); setError(null);
    try { await addHost(address.trim(), pin.trim()); setAddress(''); setPin(''); setError(null); }
    catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };
  const select = async (saved: Host) => {
    if (busy) return; setBusy('select:' + saved.id); setError(null);
    try { await selectHost(saved); }
    catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };
  const tunnel = async () => {
    if (!api || busy) return; const stop = !!status?.tunnel?.running; setBusy('tunnel'); setError(null);
    try {
      const next = await api.request<TunnelResponse>(stop ? '/api/tunnel/stop' : '/api/tunnel/start', {});
      if (next?.error) throw new Error(next.error);
      if (stop) setPairingUrl(null); else if (next?.pairUrl) setPairingUrl(next.pairUrl);
      await loadStatus();
    } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };
  const rotate = () => Alert.alert('Rotate pairing PIN?', 'Devices paired with the current PIN will need the new PIN for future pairing.', [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Rotate PIN', style: 'destructive', onPress: () => { void (async () => {
      if (!api || busy) return; setBusy('pin'); setError(null);
      try {
        const result = await api.request<PinResponse>('/api/auth/rotate-pin', {});
        if (!result.pin) throw new Error('Host did not return a new PIN.');
        setNewPin(result.pin);
        const base = status?.tunnel?.url || status?.lanUrl || host?.url;
        const rotatedPairUrl = status?.tunnel?.url && result.pairToken
          ? status.tunnel.url.replace(/\/$/, '') + '/?pair=' + encodeURIComponent(result.pairToken)
          : result.pairToken ? host?.url.replace(/\/$/, '') + '/?pair=' + encodeURIComponent(result.pairToken) : undefined;
        if (rotatedPairUrl) setPairingUrl(rotatedPairUrl);
        if (host) await addHost(host.url, result.pin);
        if (base) setAddress(base);
        // PIN rotation invalidates the former token. Pairing again replaces the device's stored host token.
      }
      catch (e) { setError(errorText(e)); } finally { setBusy(null); }
    })(); } },
  ]);
  const qrText = pairingUrl || status?.tunnelPairUrl || status?.lanPairUrl;
  const copy = async (text?: string) => { if (!text) return; try { await Clipboard.setStringAsync(text); } catch (e) { setError(errorText(e)); } };
  return <ScrollView style={s.screen} contentContainerStyle={{ padding: 16, gap: 15, paddingBottom: 36 }} keyboardShouldPersistTaps="handled">
    <ControlHeader title="Hosts" onBack={() => router.back()} right={<IconButton icon="refresh" label="Refresh host status" disabled={!!busy} onPress={() => void loadStatus()}/>}/>
    <Text style={s.muted}>Saved desktop connections, pairing, and secure tunnel controls.</Text>
    <ControlError value={error}/>
    <ControlSection title="Saved hosts">
      {hosts.length ? hosts.map(saved => <View key={saved.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 7, borderBottomWidth: 1, borderBottomColor: colors.line }}>
        <View style={{ flex: 1, gap: 3 }}><Text style={{ color: colors.text, fontWeight: '700' }}>{saved.label}</Text><Text style={s.muted}>{saved.url}</Text>{host?.id === saved.id && <Text style={{ color: colors.green, fontSize: 12 }}>Current · {connection}</Text>}</View>
        {host?.id === saved.id ? <Button title="Current" kind="secondary" disabled onPress={() => undefined}/> : <Button title={busy === 'select:' + saved.id ? 'Connecting…' : 'Connect'} loading={busy === 'select:' + saved.id} onPress={() => void select(saved)}/>}
      </View>) : <Text style={s.muted}>No saved hosts. Pair with a desktop below.</Text>}
    </ControlSection>
    <ControlSection title="Pair another host" detail="Enter the host root address and its current pairing PIN or use a pairing URL.">
      <Field label="Host address" value={address} onChangeText={setAddress} placeholder="http://192.168.1.20:8787 (device) or localhost (simulator)" autoCapitalize="none" autoCorrect={false} keyboardType="url"/>
      <Field label="Pairing PIN" value={pin} onChangeText={setPin} placeholder="Six-digit PIN" keyboardType="number-pad" secureTextEntry maxLength={6}/>
      <Button title="Save and connect" loading={busy === 'pair'} disabled={!address.trim()} onPress={() => void pair()}/>
    </ControlSection>
    {api && <ControlSection title="Current host" detail={host?.label || host?.url}>
      <Text style={s.muted}>Connection: {connection} · Codex app server: {status?.appServerOnline ? 'online' : 'offline'}</Text>
      <Text style={s.muted}>Proxy: {status?.proxy?.online || status?.proxy?.running ? 'online' : status?.proxy?.status || 'status unavailable'}</Text>
      <Text style={s.muted}>Approvals waiting: {status?.pendingApprovals?.length ?? 0} · Active chats: {Object.keys(status?.activeThreads || {}).length}</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{status?.lanUrl && <Button title="Copy LAN address" kind="secondary" onPress={() => void copy(status.lanUrl)}/>}</View>
      <ControlRow title="HTTPS cloud tunnel" description={status?.tunnel?.url || (status?.tunnel?.running ? 'Running' : 'Stopped')} detail={status?.tunnel?.error} value={!!status?.tunnel?.running} busy={busy === 'tunnel'} onValueChange={() => void tunnel()}/>
      {status?.tunnel?.url && <Button title="Copy HTTPS tunnel URL" kind="secondary" onPress={() => void copy(status.tunnel?.url)}/>}
      <Button title={busy === 'pin' ? 'Rotating…' : 'Rotate pairing PIN'} kind="secondary" loading={busy === 'pin'} onPress={rotate}/>
      {newPin && <Panel style={{ gap: 8 }}><Text style={s.section}>New pairing PIN</Text><Text selectable style={{ color: colors.text, fontSize: 26, fontWeight: '800', letterSpacing: 5 }}>{newPin}</Text><Button title="Copy PIN" kind="secondary" onPress={() => void copy(newPin)}/></Panel>}
      <View style={{ gap: 8 }}><Text style={s.section}>Pairing QR</Text><Text style={s.muted}>Scan with a device already running Codex Remote.</Text><NativeQr key={qrText || 'host-default-qr'} text={qrText || undefined}/></View>
      <Button title="Sign out from this device" kind="danger" disabled={!!busy} onPress={() => Alert.alert('Sign out?', 'The saved token for this host will be removed from this device.', [{ text: 'Cancel', style: 'cancel' }, { text: 'Sign out', style: 'destructive', onPress: () => { void signOut(); router.replace('/'); } }])}/>
    </ControlSection>}
  </ScrollView>;
}
