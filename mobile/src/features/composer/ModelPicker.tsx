import React,{useState} from 'react';
import {Pressable,Text,View} from 'react-native';
import {useRemote} from '../../state/Provider';
import {Sheet} from '../../ui/Sheet';
import {Button,Chip,s} from '../../ui/primitives';
import {colors} from '../../ui/theme';

export function ModelPicker({threadId}:{threadId:string}){
  const{models,preferences,details,runSelections,setRunSelection}=useRemote();const[open,setOpen]=useState(false);
  const chosen=runSelections[threadId];const modelId=chosen?.model??preferences.model??details[threadId]?.thread.model;const model=models.find(m=>m.id===modelId||m.model===modelId);const advertised=model?.supportedReasoningEfforts??[];
  const efforts=advertised.length?advertised.map(e=>typeof e==='string'?e:e.reasoningEffort):['low','medium','high','xhigh','max','ultra'];const effort=chosen?.effort??preferences.effort??model?.defaultReasoningEffort??'medium';
  return <><Pressable accessibilityRole="button" accessibilityLabel="Choose model and effort" onPress={()=>setOpen(true)} style={{minHeight:44,justifyContent:'center',maxWidth:200,paddingHorizontal:8}}><Text numberOfLines={1} style={{color:colors.muted,fontSize:13}}>{model?.displayName||modelId||'Default'} · {effort}</Text></Pressable><Sheet title="Model and reasoning" visible={open} onClose={()=>setOpen(false)}><Text style={s.section}>Reasoning effort</Text><View style={{flexDirection:'row',flexWrap:'wrap',gap:8}}>{efforts.map(value=><Chip key={value} label={value} active={effort===value} onPress={()=>setRunSelection(threadId,{effort:value})}/>)}</View><Button title="Reset effort" kind="secondary" onPress={()=>setRunSelection(threadId,{effort:model?.defaultReasoningEffort??'medium'})}/><Text style={s.section}>Models</Text>{models.length?models.map(m=><Button key={m.id} title={m.displayName||m.model||m.id} kind="secondary" onPress={()=>setRunSelection(threadId,{model:m.model||m.id,effort:m.defaultReasoningEffort??'medium'})}/>):<Text style={s.muted}>No models advertised by the host. Refresh its model catalog in Settings.</Text>}</Sheet></>;
}
