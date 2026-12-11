import React,{useState} from 'react';
import {Text,View} from 'react-native';
import {Approval} from '../../core/types';
import {Button,Field,Panel,s} from '../../ui/primitives';
import {colors} from '../../ui/theme';
import {useRemote} from '../../state/Provider';

export function ApprovalCard({approval}:{approval:Approval}){
  const {resolveApproval}=useRemote();const [answers,setAnswers]=useState<Record<string,string>>({});const [busy,setBusy]=useState(false);const [error,setError]=useState('');
  const questions=approval.params.questions??[];const userInput=approval.kind==='user_input';const permissions=approval.kind==='permissions';const command=Array.isArray(approval.params.command)?approval.params.command.join(' '):approval.params.command;
  const resolve=async(body:Record<string,unknown>)=>{if(busy)return;setBusy(true);setError('');try{await resolveApproval(approval,body);}catch(e){setError(e instanceof Error?e.message:'Could not submit response.');}finally{setBusy(false);}};
  const decisions=(approval.params.availableDecisions??['accept','acceptForSession','decline']).filter((d):d is string=>typeof d==='string');
  return <Panel style={{gap:12}}><Text style={{color:colors.amber,fontWeight:'600',fontSize:17}}>{userInput?'Codex has a question':permissions?'Permission request':approval.kind==='unsupported'?'Desktop action required':'Approval required'}</Text><Text selectable style={s.muted}>{approval.params.reason||command||approval.method}</Text>
    {userInput?questions.map(question=><View key={question.id} style={{gap:8}}><Text style={{color:colors.text,fontSize:16}}>{question.question}</Text>{question.options?.map(option=><Button key={option.label} title={option.label} kind="secondary" disabled={busy} onPress={()=>setAnswers(value=>({...value,[question.id]:option.label}))}/>)}{(!question.options?.length||question.isOther)&&<Field label={question.header||'Answer'} value={answers[question.id]??''} secureTextEntry={question.isSecret} onChangeText={text=>setAnswers(value=>({...value,[question.id]:text}))}/>}<Text style={s.muted}>{answers[question.id]&&!question.isSecret?`Selected: ${answers[question.id]}`:''}</Text></View>):null}
    {userInput?<Button title="Submit answers" loading={busy} disabled={questions.length===0||questions.some(q=>!answers[q.id]?.trim())} onPress={()=>void resolve({answers:Object.fromEntries(questions.map(q=>[q.id,{answers:[answers[q.id]]}]))})}/>:permissions?<><Text selectable style={s.muted}>{JSON.stringify(approval.params.permissions??{},null,2)}</Text><View style={{flexDirection:'row',gap:8,flexWrap:'wrap'}}><Button title="Allow for this turn" loading={busy} onPress={()=>void resolve({permissions:approval.params.permissions??{},scope:'turn'})}/><Button title="Decline" kind="secondary" disabled={busy} onPress={()=>void resolve({permissions:{},scope:'turn'})}/></View></>:approval.kind==='unsupported'?<Text style={s.muted}>Open this request on Desktop. This request has no supported mobile response.</Text>:<View style={{flexDirection:'row',flexWrap:'wrap',gap:8}}>{decisions.map(decision=><Button key={decision} title={{accept:'Approve',acceptForSession:'Approve session',decline:'Decline',cancel:'Cancel'}[decision]??decision} kind={decision==='accept'?'primary':'secondary'} disabled={busy} loading={busy&&decision==='accept'} onPress={()=>void resolve({decision})}/>)}</View>}
    {!!error&&<Text accessibilityRole="alert" style={s.error}>{error}</Text>}
  </Panel>;
}
