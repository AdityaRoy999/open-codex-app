import React, { useEffect, useState } from 'react';
import { AccessibilityInfo, Platform, View, ViewProps } from 'react-native';
import { GlassView as NativeGlass, isGlassEffectAPIAvailable, isLiquidGlassAvailable } from 'expo-glass-effect';
import { colors } from './theme';

export function useReduceMotion() {
  const [reduce, setReduce] = useState(false);
  useEffect(() => { void AccessibilityInfo.isReduceMotionEnabled().then(setReduce); const subscription=AccessibilityInfo.addEventListener('reduceMotionChanged',setReduce);return()=>subscription.remove(); },[]);
  return reduce;
}
export function GlassView({children,style,enabled=true,...props}:ViewProps&{enabled?:boolean}) {
  const [transparent,setTransparent]=useState(true);
  useEffect(()=>{if(Platform.OS!=='ios')return;void AccessibilityInfo.isReduceTransparencyEnabled().then(setTransparent).catch(()=>setTransparent(true));const subscription=AccessibilityInfo.addEventListener('reduceTransparencyChanged',setTransparent);return()=>subscription.remove();},[]);
  let available=false;
  if(enabled&&!transparent&&Platform.OS==='ios'){try{available=isLiquidGlassAvailable()&&isGlassEffectAPIAvailable();}catch{available=false;}}
  return available?<NativeGlass {...props} style={style} glassEffectStyle="regular" colorScheme="light" isInteractive>{children}</NativeGlass>:<View {...props} style={[{backgroundColor:colors.panel},style]}>{children}</View>;
}
