import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { InspectorScreen } from '../../features/inspector/InspectorScreen';

export default function InspectorRoute() {
  const params = useLocalSearchParams<{ id: string; tab?: string | string[] }>();
  const id = decodeURIComponent(String(params.id));
  const initialTab = Array.isArray(params.tab) ? params.tab[0] : params.tab;
  return <InspectorScreen key={`${id}:${initialTab ?? ''}`} threadId={id} initialTab={initialTab} />;
}
