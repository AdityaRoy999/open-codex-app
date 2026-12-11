import {Attachment} from './types';
const pending=new Map<string,Attachment[]>();
export function queueAttachment(threadId:string,attachment:Attachment){pending.set(threadId,[...(pending.get(threadId)??[]),attachment]);}
export function takeAttachments(threadId:string){const items=pending.get(threadId)??[];pending.delete(threadId);return items;}
