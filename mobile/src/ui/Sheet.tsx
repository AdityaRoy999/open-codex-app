import React, { useEffect, useState } from 'react';
import { Animated, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { GlassView, useReduceMotion } from './GlassView';
import { IconButton } from './primitives';
import { colors } from './theme';
import { useRemote } from '../state/Provider';

export function Sheet({visible,onClose,title,children}:{visible:boolean;onClose:()=>void;title:string;children:React.ReactNode}) {
  const insets=useSafeAreaInsets();const reduce=useReduceMotion();const [progress]=useState(()=>new Animated.Value(0));const {preferences}=useRemote();
  useEffect(()=>{if(visible){progress.setValue(reduce?1:0);if(!reduce)Animated.spring(progress,{toValue:1,useNativeDriver:true,damping:25,stiffness:250,mass:.8}).start();}},[visible,reduce,progress]);
  return <Modal visible={visible} transparent animationType={reduce?'none':'fade'} onRequestClose={onClose} statusBarTranslucent><KeyboardAvoidingView behavior={Platform.OS==='ios'?'padding':undefined} style={styles.overlay}><Pressable accessibilityLabel="Dismiss menu" style={StyleSheet.absoluteFill} onPress={onClose}/><Animated.View style={{width:'100%',maxHeight:'88%',transform:[{translateY:progress.interpolate({inputRange:[0,1],outputRange:[80,0]})}],opacity:progress}}><GlassView enabled={preferences.glass} style={[styles.sheet,{paddingBottom:Math.max(insets.bottom,16)}]}><View style={styles.handle}/><View style={styles.header}><Text accessibilityRole="header" style={styles.title}>{title}</Text><IconButton icon="close" label="Close" onPress={onClose}/></View><ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{padding:16,gap:12}}>{children}</ScrollView></GlassView></Animated.View></KeyboardAvoidingView></Modal>;
}
const styles=StyleSheet.create({overlay:{flex:1,backgroundColor:'#00000055',justifyContent:'flex-end'},sheet:{borderTopLeftRadius:40,borderTopRightRadius:40,overflow:'hidden',backgroundColor:colors.panel},handle:{height:4,width:36,backgroundColor:colors.line,borderRadius:2,alignSelf:'center',marginTop:10},header:{flexDirection:'row',alignItems:'center',paddingLeft:20,paddingRight:8,paddingTop:8},title:{fontSize:20,fontWeight:'600',color:colors.text,flex:1}});
