import React from 'react';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { RemoteProvider } from '../state/Provider';
import { colors } from '../ui/theme';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
export default function Layout() { return <GestureHandlerRootView style={{flex:1}}><SafeAreaProvider><SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }} edges={['top', 'bottom']}><RemoteProvider><StatusBar style="dark"/><Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg }, animation: 'fade' }} /></RemoteProvider></SafeAreaView></SafeAreaProvider></GestureHandlerRootView>; }
