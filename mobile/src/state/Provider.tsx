import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState as DeviceState } from 'react-native';
import { router } from 'expo-router';
import { randomUUID } from '../core/requestId';
import * as ImagePicker from 'expo-image-picker';
import { attachmentBase64 } from '../core/attachmentFile';
import * as Notifications from '../core/notifications';
import { Api, ApiError, parseHost } from '../core/api';
import { reconcileOutbox, recoverOutbox, validateAcceptance } from '../core/reconcile';
import { cleanAttachment, CompletionTracker, LiveEvent, mergeFreshSnapshot, reduceLive } from '../core/sync';
import { storage } from '../core/storage';
import { Accepted, Approval, AppState, Attachment, FileEntry, Host, Model, Outbox, Preferences, Project, SendPayload, Snapshot, Thread, activeTurn, userItems } from '../core/types';

Notifications.setNotificationHandler({ handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false }) });
type Selection = AppState['runSelections'][string];
type Context = AppState & {
  api: Api | null; selectHost:(host:Host)=>Promise<void>; addHost:(address:string,pin:string)=>Promise<void>; signOut:()=>Promise<void>;
  refresh:()=>Promise<void>; openThread:(id:string)=>Promise<Thread|undefined>; watchThread:(id:string|null)=>void;
  startThread:(cwd:string)=>Promise<string>; send:(id:string,text:string,attachments?:Attachment[],steer?:boolean)=>Promise<void>; retry:(id:string)=>Promise<void>; stop:(id:string)=>Promise<void>;
  listFiles:(id:string,path?:string,query?:string)=>Promise<FileEntry[]>; readFile:(path:string,cwd:string)=>Promise<{path:string;name:string;content:string}>;
  upload:(uri:string,name:string)=>Promise<{path:string;name:string}>; pickImage:()=>Promise<Attachment|null>;
  requestNotifications:()=>Promise<void>; setPreferences:(patch:Partial<Preferences>)=>Promise<void>; setRunSelection:(id:string,patch:Partial<Selection>)=>void;
  resolveApproval:(approval:Approval,body:Record<string,unknown>)=>Promise<void>; threadAction:(id:string,action:string,body?:Record<string,unknown>)=>Promise<any>;
  saveDraft:(id:string,value:string)=>void; loadDraft:(id:string)=>Promise<string>; clearError:()=>void;
};
const initial: AppState = { ready:false,host:null,hosts:[],connection:'auth',threads:[],projects:[],workspaces:[],models:[],details:{},outbox:[],approvals:[],notificationPermission:'undetermined',preferences:{model:null,effort:null,approvalPolicy:'on-request',notifications:false,glass:true,verbose:true,organize:'project',sort:'updated'},activity:{},runSelections:{},error:null };
const ContextValue = createContext<Context|null>(null);
const message = (error:unknown) => error instanceof Error ? error.message : 'The host request failed.';
export class MessageStorageError extends Error {}

export function RemoteProvider({children}:{children:React.ReactNode}) {
  const [state,setState]=useState<AppState>(initial);
  const latest=useRef(state); const socket=useRef<WebSocket|null>(null); const selected=useRef<string|null>(null);
  const hydration=useRef(0); const snapshots=useRef(new Map<string,Promise<Thread|undefined>>()); const refreshTimers=useRef(new Map<string,ReturnType<typeof setTimeout>>());
  const dirty=useRef(new Set<string>()); const sends=useRef(new Set<string>()); const tracker=useRef(new CompletionTracker());
  const commit=useCallback((update:Partial<AppState>|((value:AppState)=>AppState))=>{ const next=typeof update==='function'?update(latest.current):{...latest.current,...update}; latest.current=next;setState(next);},[]);
  const api=useMemo(()=>state.host?new Api(state.host.url,state.host.token??''):null,[state.host]);
  const currentApi=useCallback(()=>{ const host=latest.current.host;if(!host)throw new Error('Pair with a desktop host first.');return new Api(host.url,host.token??'');},[]);
  const report=useCallback((error:unknown)=>commit({error:message(error),...(error instanceof ApiError&&error.status===401?{connection:'auth' as const}:{})}),[commit]);
  const refresh=useCallback(async()=>{const host=latest.current.host;if(!host)return;try{const result=await currentApi().request<{threads:Thread[];projects:Project[];workspaces:string[]}>('/api/threads');if(latest.current.host?.token!==host.token)return;commit({threads:result.threads??[],projects:result.projects??[],workspaces:result.workspaces??[]});}catch(error){report(error);}},[commit,currentApi,report]);
  const hydrate=useCallback(async(host:Host)=>{
    const generation=++hydration.current;
    const token=host.token??await storage.token(host.id); const paired={...host,token:token??undefined};
    const [details,rows,preferences,selections]=await Promise.all([storage.snapshots(host.id),storage.outbox(host.id),storage.preferences(host.id),storage.get<AppState['runSelections']>(`selections.${host.id}`)]);
    if(generation!==hydration.current)return;
    const outbox=recoverOutbox(rows); await Promise.all(outbox.map(row=>storage.saveOutbox(row)));
    const hosts=await storage.hosts();if(generation!==hydration.current)return;
    tracker.current=new CompletionTracker();selected.current=null;
    commit({...initial,ready:true,host:paired,hosts,details,outbox,runSelections:selections??{},preferences:{...initial.preferences,...preferences},connection:token?'connecting':'auth'});
    if(!token)return;
    try{
      const a=new Api(host.url,token);const [chats,models,permission]=await Promise.all([
        a.request<{threads:Thread[];projects:Project[];workspaces:string[]}>('/api/threads'),
        a.request<{models:Model[]}>('/api/models'),Notifications.getPermissionsAsync(),
      ]);
      if(generation!==hydration.current)return;
      commit({threads:chats.threads??[],projects:chats.projects??[],workspaces:chats.workspaces??[],models:models.models??[],notificationPermission:permission.status,connection:'online',error:null});
    }catch(error){if(generation===hydration.current)commit({connection:error instanceof ApiError&&error.status===401?'auth':'offline',error:message(error)});}
  },[commit]);
  useEffect(()=>{let disposed=false;(async()=>{try{const hosts=await storage.hosts();const active=await storage.get<string>('activeHost');if(disposed)return;const host=hosts.find(h=>h.id===active)??hosts[0];if(host)await hydrate(host);else commit({ready:true,hosts});}catch(error){if(!disposed)commit({ready:true,error:message(error)});}})();return()=>{disposed=true;};},[commit,hydrate]);

  const openThread=useCallback(async(id:string):Promise<Thread|undefined>=>{
    const host=latest.current.host;if(!host)return;
    const key=`${host.id}:${id}`;const existing=snapshots.current.get(key);if(existing)return existing;
    const generationAtStart=latest.current.details[id]?.generation??0;
    const task=(async()=>{
      try{
        const snapshot=await new Api(host.url,host.token??'').request<Snapshot>(`/api/threads/${encodeURIComponent(id)}`);
        if(latest.current.host?.token!==host.token||latest.current.host?.id!==host.id)return;
        if(snapshot.thread.id!==id)throw new Error('The host returned a different chat. Refresh this chat.');
        const applied=mergeFreshSnapshot(latest.current.details[id],snapshot,generationAtStart);
        if(!applied)return latest.current.details[id]?.thread;
        if(applied){commit(value=>({...value,details:{...value.details,[id]:applied}}));void storage.snapshot(host.id,applied).catch(report);}
        const currentRows=latest.current.outbox;const reconciled=reconcileOutbox(currentRows,snapshot);
        const settled=new Set(reconciled.settled);
        // Promote a recovered request only when the host reports an accepted delivery, never from an uncertain receipt.
        const promoted=reconciled.remaining.map(row=>{
          const pending=snapshot.pendingMessages?.find(p=>p.clientRequestId===row.clientRequestId);
          return pending&&(pending as any).deliveryStatus==='accepted'&&!row.accepted?{...row,status:'accepted' as const}:row;
        });
        commit(value=>({...value,outbox:value.outbox.filter(row=>!settled.has(row.clientRequestId)).map(row=>promoted.find(p=>p.clientRequestId===row.clientRequestId)??row)}));
        await Promise.all([...reconciled.settled.map(requestId=>storage.removeOutbox(host.id,requestId)),...promoted.filter(row=>row.status==='accepted').map(row=>storage.saveOutbox(row))]);
        return applied?.thread??latest.current.details[id]?.thread??snapshot.thread;
      }catch(error){report(error);return undefined;}
      finally{snapshots.current.delete(key);}
    })();snapshots.current.set(key,task);return task;
  },[commit,report]);
  const scheduleRead=useCallback((id:string)=>{
    const generation=hydration.current;
    dirty.current.add(id);if(refreshTimers.current.has(id))return;
    const flush=async()=>{if(generation!==hydration.current)return;dirty.current.delete(id);await openThread(id);if(generation!==hydration.current)return;if(dirty.current.has(id)){refreshTimers.current.set(id,setTimeout(()=>void flush(),160));}else refreshTimers.current.delete(id);};
    const timer=setTimeout(()=>void flush(),160);refreshTimers.current.set(id,timer);
  },[openThread]);
  const watchThread=useCallback((id:string|null)=>{selected.current=id;if(id&&socket.current?.readyState===1)socket.current.send(JSON.stringify({type:'watch',threadId:id}));},[]);
  const updateOutbox=useCallback((row:Outbox)=>{commit(value=>({...value,outbox:[...value.outbox.filter(r=>r.clientRequestId!==row.clientRequestId),row].sort((a,b)=>a.createdAt-b.createdAt)}));},[commit]);
  const deliver=useCallback(async(row:Outbox)=>{
    if(sends.current.has(row.clientRequestId))return;sends.current.add(row.clientRequestId);
    const host=latest.current.host;if(!host||host.id!==row.host){sends.current.delete(row.clientRequestId);throw new Error('The host changed before delivery. The message remains saved.');}
    try{
      const sending={...row,status:'sending' as const,error:undefined};await storage.saveOutbox(sending);if(latest.current.host?.id===row.host)updateOutbox(sending);
      const accepted=await new Api(host.url,host.token??'').request<Accepted>(`/api/threads/${encodeURIComponent(row.threadId)}/send`,{...row.payload,clientRequestId:row.clientRequestId});validateAcceptance(accepted,row);
      const confirmed={...row,status:'accepted' as const,accepted,error:undefined};await storage.saveOutbox(confirmed);if(latest.current.host?.id===row.host)updateOutbox(confirmed);scheduleRead(row.threadId);
    }catch(error){const prior=latest.current.outbox.find(r=>r.clientRequestId===row.clientRequestId);if(prior?.status==='accepted')return;const ambiguous=!(error instanceof ApiError)||error.status>=500||(error.status===409&&/pending|uncertain/i.test(error.message));const failed={...row,status:ambiguous?'ambiguous' as const:'failed' as const,error:message(error)};await storage.saveOutbox(failed);if(latest.current.host?.id===row.host)updateOutbox(failed);report(error);throw error;}
    finally{sends.current.delete(row.clientRequestId);}
  },[report,scheduleRead,updateOutbox]);
  const send=useCallback(async(id:string,text:string,attachments:Attachment[]=[],steer=false)=>{
    const value=latest.current;if(!value.host)throw new Error('Pair with a desktop host first.');const thread=value.details[id]?.thread??value.threads.find(t=>t.id===id);const selection=value.runSelections[id];
    const payload:SendPayload={text:text.trim(),attachments:attachments.map(a=>cleanAttachment(a) as Attachment),model:selection?.model??value.preferences.model,effort:selection?.effort??value.preferences.effort,approvalPolicy:value.preferences.approvalPolicy,activeTurnId:activeTurn(thread)?.id??null,steerOnly:steer,...(selection?.collaborationMode?{collaborationMode:selection.collaborationMode}:{})};
    const row:Outbox={host:value.host.id,threadId:id,clientRequestId:randomUUID(),payload,createdAt:Date.now(),status:'queued',baseline:thread?userItems(thread).map(u=>u.key):[]};
    try{await storage.saveOutbox(row);}catch{throw new MessageStorageError('The message could not be saved on this device. Free some storage and try again.');}updateOutbox(row);await deliver(row);
  },[deliver,updateOutbox]);
  const retry=useCallback(async(id:string)=>{const row=latest.current.outbox.find(r=>r.clientRequestId===id);if(!row)return;if(!['failed','accepted','ambiguous'].includes(row.status))return;await openThread(row.threadId);const remaining=latest.current.outbox.find(r=>r.clientRequestId===id);if(remaining)await deliver(remaining);},[deliver,openThread]);
  const stop=useCallback(async(id:string)=>{await currentApi().request(`/api/threads/${encodeURIComponent(id)}/interrupt`,{turnId:activeTurn(latest.current.details[id]?.thread)?.id??null});scheduleRead(id);},[currentApi,scheduleRead]);
  const startThread=useCallback(async(cwd:string)=>{const value=latest.current;const result=await currentApi().request<{thread:Thread}>('/api/threads/new',{cwd,model:value.preferences.model,approvalPolicy:value.preferences.approvalPolicy});if(!result.thread?.id)throw new Error('The host did not return a new chat ID.');commit(s=>({...s,threads:[result.thread,...s.threads.filter(t=>t.id!==result.thread.id)]}));await refresh();return result.thread.id;},[commit,currentApi,refresh]);
  const threadAction=useCallback(async(id:string,action:string,body:Record<string,unknown>={})=>{const allowed=['fork','rename','archive','delete','pin','open-app','review','compact','release','revert','goal','shell','git-action'];if(!allowed.includes(action))throw new Error('Unknown chat action');const result=await currentApi().request<any>(`/api/threads/${encodeURIComponent(id)}/${action}`,body);await refresh();if(!['archive','delete'].includes(action))scheduleRead(id);return result;},[currentApi,refresh,scheduleRead]);
  const listFiles=useCallback(async(id:string,path?:string,query='')=>{const thread=latest.current.details[id]?.thread??latest.current.threads.find(t=>t.id===id);const cwd=path??thread?.cwd??'';const result=await currentApi().request<{files:FileEntry[]}>(`/api/files?${new URLSearchParams({cwd,q:query})}`);return(result.files??[]).map(file=>({...file,isDir:file.isDir??file.type==='directory'}));},[currentApi]);
  const readFile=useCallback((path:string,cwd:string)=>currentApi().request<{path:string;name:string;content:string}>(`/api/file-content?${new URLSearchParams({path,cwd})}`),[currentApi]);
  const upload=useCallback(async(uri:string,name:string)=>{const dataBase64=await attachmentBase64(uri);return currentApi().request<{path:string;name:string}>('/api/upload',{filename:name,dataBase64});},[currentApi]);
  const pickImage=useCallback(async()=>{const permission=await ImagePicker.requestMediaLibraryPermissionsAsync();if(!permission.granted)throw new Error('Allow photo access in device Settings.');const result=await ImagePicker.launchImageLibraryAsync({mediaTypes:['images'],quality:.9});if(result.canceled||!result.assets[0])return null;const asset=result.assets[0];const resultUpload=await upload(asset.uri,asset.fileName??'image.jpg');return{type:'localImage' as const,...resultUpload,uri:asset.uri};},[upload]);
  const setPreferences=useCallback(async(patch:Partial<Preferences>)=>{const host=latest.current.host;if(!host)return;const preferences={...latest.current.preferences,...patch};commit({preferences});await storage.set(`preferences.${host.id}`,preferences);},[commit]);
  const setRunSelection=useCallback((id:string,patch:Partial<Selection>)=>{const previous=latest.current.runSelections[id]??{model:latest.current.preferences.model,effort:latest.current.preferences.effort};commit(value=>({...value,runSelections:{...value.runSelections,[id]:{...previous,...patch}}}));const host=latest.current.host;if(host)void storage.set(`selections.${host.id}`,latest.current.runSelections).catch(report);},[commit,report]);
  const addHost=useCallback(async(address:string,pin:string)=>{const parsed=parseHost(address);const response=await new Api(parsed.url,parsed.token??'').request<{token:string}>('/api/auth/login',{pin,token:parsed.token});const host={id:parsed.url,url:parsed.url,label:new URL(parsed.url).host,token:response.token};await storage.saveToken(host.id,response.token);await storage.set('hosts',[{id:host.id,url:host.url,label:host.label},...(await storage.hosts()).filter(h=>h.id!==host.id)]);await storage.set('activeHost',host.id);await hydrate(host);},[hydrate]);
  const selectHost=useCallback(async(host:Host)=>{await storage.set('activeHost',host.id);await hydrate(host);},[hydrate]);
  const signOut=useCallback(async()=>{const host=latest.current.host;if(host)await storage.deleteToken(host.id);++hydration.current;socket.current?.close();commit({...initial,ready:true,hosts:await storage.hosts()});},[commit]);
  const requestNotifications=useCallback(async()=>{const permission=await Notifications.requestPermissionsAsync();commit({notificationPermission:permission.status});await setPreferences({notifications:permission.granted});},[commit,setPreferences]);
  const resolveApproval=useCallback(async(approval:Approval,body:Record<string,unknown>)=>{await currentApi().request(`/api/approvals/${encodeURIComponent(approval.requestId)}`,body);commit(value=>({...value,approvals:value.approvals.filter(a=>a.requestId!==approval.requestId)}));},[commit,currentApi]);
  const saveDraft=useCallback((id:string,value:string)=>{const host=latest.current.host;if(host)void storage.set(`draft.${host.id}.${id}`,value).catch(report);},[report]);
  const loadDraft=useCallback(async(id:string)=>{const host=latest.current.host;return host?(await storage.get<string>(`draft.${host.id}.${id}`))??'':'';},[]);

  const hostId=state.host?.id;const hostToken=state.host?.token;
  useEffect(()=>{
    const host=latest.current.host;if(!host?.token)return;let disposed=false;let retryTimer:ReturnType<typeof setTimeout>|undefined;let refreshTimer:ReturnType<typeof setTimeout>|undefined;let failures=0;let lastPong=Date.now();const timers=refreshTimers.current;const dirtySet=dirty.current;
    const notice=(id:string,turnId?:string,status='completed')=>{const completed=tracker.current.finish(id,turnId,status);if(!completed||!latest.current.preferences.notifications)return;void Notifications.scheduleNotificationAsync({identifier:completed.key,content:{title:'Codex Remote',body:status==='failed'?'Codex needs attention. Open the chat for details.':'Codex finished working. Open the chat to see the result.',data:{threadId:id,hostId:host.id}},trigger:null}).catch(report);};
    const refreshList=()=>{if(refreshTimer)return;refreshTimer=setTimeout(()=>{refreshTimer=undefined;void refresh();},250);};
    const handle=(event:LiveEvent)=>{
      if(disposed||latest.current.host?.id!==host.id||latest.current.host?.token!==host.token)return;
      if(event.type==='pong'){lastPong=Date.now();return;}
      if(event.type==='hello'){
        commit({approvals:event.pendingApprovals??[],activity:event.activeThreads??{}});
        Object.keys(event.activeThreads??{}).forEach(id=>tracker.current.start(id));
        const ids=new Set([selected.current,...latest.current.outbox.map(r=>r.threadId)].filter((id):id is string=>!!id));ids.forEach(id=>scheduleRead(id));return;
      }
      if(event.type==='threads_changed'){refreshList();return;}
      if(event.type==='settings_changed'){void currentApi().request<{models:Model[]}>('/api/models').then(data=>commit({models:data.models??[]})).catch(report);return;}
      if(event.type==='approval_request'){const approval=event as unknown as Approval;commit(value=>({...value,approvals:[...value.approvals.filter(a=>a.requestId!==approval.requestId),approval]}));return;}
      if(event.type==='approval_resolved'||event.type==='request_resolved'){commit(value=>({...value,approvals:value.approvals.filter(a=>a.requestId!==String(event.requestId))}));return;}
      const p=event.params??{};const id=event.threadId??p.threadId??p.thread?.id;if(!id)return;
      if(event.type==='message_accepted'){
        const row=latest.current.outbox.find(r=>r.clientRequestId===event.clientRequestId);if(row){try{const accepted=validateAcceptance(event as unknown as Accepted,row);const confirmed={...row,status:'accepted' as const,accepted};updateOutbox(confirmed);void storage.saveOutbox(confirmed).catch(report);}catch(error){report(error);}}scheduleRead(id);return;
      }
      if(event.type==='thread_changed'){scheduleRead(id);refreshList();return;}
      const method=event.method;const rollout=event.event??{};
      if(method==='turn/started'||rollout.type==='task_started'){tracker.current.start(id,p.turn?.id??event.turnId??rollout.turn_id);commit(value=>({...value,activity:{...value.activity,[id]:'Working'}}));}
      if(method==='turn/completed'||['task_complete','turn_aborted'].includes(rollout.type)){notice(id,p.turn?.id??event.turnId??rollout.turn_id,p.turn?.status??(rollout.type==='turn_aborted'?'aborted':'completed'));commit(value=>{const activity={...value.activity};delete activity[id];return{...value,activity};});refreshList();}
      if(event.type==='rollout_activity'){commit(value=>({...value,activity:{...value.activity,[id]:event.statusText??'Working'}}));return;}
      if(event.type==='rpc_notification'||event.type==='rollout_event'){
        const previous=latest.current.details[id];const next=reduceLive(previous,event);if(next)commit(value=>({...value,details:{...value.details,[id]:next}}));
        if(!next||!method?.endsWith('/delta'))scheduleRead(id);
      }
    };
    const connect=()=>{
      if(disposed||DeviceState.currentState==='background')return;commit({connection:'connecting'});const ws=new WebSocket(new Api(host.url,host.token!).socketUrl());socket.current=ws;
      ws.onopen=()=>{if(disposed){ws.close();return;}failures=0;lastPong=Date.now();commit({connection:'online'});if(selected.current)ws.send(JSON.stringify({type:'watch',threadId:selected.current}));void refresh();};
      ws.onmessage=messageEvent=>{if(socket.current!==ws||disposed)return;try{handle(JSON.parse(String(messageEvent.data)));}catch(error){report(error);if(selected.current)scheduleRead(selected.current);}};
      ws.onclose=event=>{if(disposed||socket.current!==ws)return;if(event.code===4401){commit({connection:'auth',error:'Pairing expired. Reconnect with the desktop PIN.'});return;}commit({connection:'offline'});if(DeviceState.currentState==='active'){retryTimer=setTimeout(connect,Math.min(15000,1000*2**Math.min(failures++,4)));}};
      ws.onerror=()=>ws.close();
    };
    connect();const device=DeviceState.addEventListener('change',status=>{if(status==='active'){if(retryTimer)clearTimeout(retryTimer);if(socket.current?.readyState!==1){socket.current?.close();connect();}void refresh();if(selected.current)scheduleRead(selected.current);}else if(status==='background'){socket.current?.close();}});
    const heartbeat=setInterval(()=>{if(socket.current?.readyState===1){if(Date.now()-lastPong>65000)socket.current.close();else socket.current.send(JSON.stringify({type:'ping'}));}},20000);
    return()=>{disposed=true;device.remove();clearInterval(heartbeat);if(retryTimer)clearTimeout(retryTimer);if(refreshTimer)clearTimeout(refreshTimer);socket.current?.close();timers.forEach(timer=>clearTimeout(timer));timers.clear();dirtySet.clear();};
  },[hostId,hostToken,commit,currentApi,refresh,report,scheduleRead,updateOutbox]);
  useEffect(()=>{const subscription=Notifications.addNotificationResponseReceivedListener(response=>{const data=response.notification.request.content.data;const id=data?.threadId;if(typeof id==='string'&&data?.hostId===latest.current.host?.id)router.push(`/chat/${encodeURIComponent(id)}`);});return()=>subscription.remove();},[]);
  const clearError=useCallback(()=>commit({error:null}),[commit]);
  return <ContextValue.Provider value={{...state,api,selectHost,addHost,signOut,refresh,openThread,watchThread,startThread,send,retry,stop,listFiles,readFile,upload,pickImage,requestNotifications,setPreferences,setRunSelection,resolveApproval,threadAction,saveDraft,loadDraft,clearError}}>{children}</ContextValue.Provider>;
}
export function useRemote(){const value=useContext(ContextValue);if(!value)throw new Error('RemoteProvider missing');return value;}
