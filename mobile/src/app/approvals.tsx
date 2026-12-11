import React from 'react';
import {ScrollView,Text} from 'react-native';
import {router} from 'expo-router';
import {useRemote} from '../state/Provider';
import {ApprovalCard} from '../features/approvals/ApprovalCard';
import {IconButton,s} from '../ui/primitives';
export default function Requests(){const{approvals}=useRemote();return <ScrollView style={s.screen} contentContainerStyle={{padding:16,gap:12}} keyboardShouldPersistTaps="handled"><IconButton icon="back" label="Back" onPress={()=>router.back()}/><Text style={s.title}>Requests</Text>{approvals.length?approvals.map(approval=><ApprovalCard key={approval.requestId} approval={approval}/>):<Text style={s.muted}>Nothing is waiting for your response.</Text>}</ScrollView>;}
