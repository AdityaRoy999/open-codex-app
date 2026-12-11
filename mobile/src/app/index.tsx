import React from 'react';
import { ActivityIndicator, View } from 'react-native';
import { useRemote } from '../state/Provider';
import { ChatsScreen } from '../screens/ChatsScreen';
import { PairScreen } from '../screens/PairScreen';
import { colors } from '../ui/theme';
export default function Index() { const { ready, connection, host } = useRemote(); if (!ready) return <View style={{ flex: 1, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center' }}><ActivityIndicator color={colors.accent}/></View>; return host && connection !== 'auth' ? <ChatsScreen/> : <PairScreen/>; }
