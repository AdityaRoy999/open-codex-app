import { Platform } from 'react-native';
export const colors = {
  bg: '#FFFFFF', panel: '#F8F8F8', panel2: '#F1F1F1', card: '#ECECEC', line: '#E5E5E5',
  text: '#202020', muted: '#686868', dim: '#777777', accent: '#252525', accentStrong: '#2563EB', green: '#197345', amber: '#8A5700', red: '#B42318', purple: '#7040A0',
};
export const spacing = { xs: 6, sm: 10, md: 16, lg: 22, xl: 30 };
export const radius = { sm: 16, md: 24, lg: 39, pill: 9999 };
export const nativeShadow = Platform.select({ ios: {}, android: {} }) ?? {};
