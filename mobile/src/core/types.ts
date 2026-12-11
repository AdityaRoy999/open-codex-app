export type Attachment = { type: 'localImage' | 'mention' | 'skill'; path: string; name?: string; uri?: string };
export type Content = { type: string; text?: string; path?: string; url?: string; imageUrl?: string; image_url?:string|{url?:string}; name?:string };
export type Item = {
  id: string; type: string; text?: string; content?: Content[]; clientRequestId?: string;
  command?: string | string[]; aggregatedOutput?: string; output?: string;
  status?: string; summary?: (string | { text: string })[]; changes?: { path: string; diff?: string;kind?:string|{type:string} }[];
  [key: string]: unknown;
};
export type Turn = { id: string; status: string; items: Item[]; error?: { message?: string } | null };
export type Thread = {
  id: string; name?: string; preview?: string; cwd?: string; model?: string;
  reasoningEffort?: string; turns?: Turn[]; status?: { type: string }; updatedAt?: number;
  projectId?: string; projectName?: string; isPinned?: boolean; canAcceptDirectInput?: boolean;
};
export type Project = { id: string; name: string; roots: string[] };
export type Model = { id: string; model?: string; displayName?: string; description?: string; isDefault?: boolean; defaultReasoningEffort?: string; supportedReasoningEfforts?: { reasoningEffort: string; description?: string }[] };
export type Approval = {
  requestId: string; method: string; kind: 'approval' | 'permissions' | 'user_input' | 'unsupported';
  params: {
    threadId?: string; thread_id?: string; turnId?: string; command?: string | string[]; reason?: string;
    permissions?: Record<string, unknown>; availableDecisions?: unknown[];
    questions?: { id: string; header?: string; question: string; isSecret?: boolean; isOther?: boolean; options?: { label: string; description?: string }[] }[];
    [key: string]: unknown;
  };
};
export type SendPayload = { text: string; model: string | null; effort: string | null; attachments: Attachment[]; approvalPolicy: string; activeTurnId: string | null; steerOnly?: boolean; collaborationMode?: 'plan' | 'default' };
export type Accepted = { threadId: string; clientRequestId: string; turn: Turn | null; turnId?: string; mode: string; item?: Item | null; syncRevision: number; syncEpoch?: string };
export type PendingMessage = { threadId?: string; clientRequestId?: string; item?: Item; turnId?: string; turn?: Turn; mode?: string; syncRevision?: number; syncEpoch?: string; deliveryStatus?: string } & Item;
export type Snapshot = { thread: Thread; syncRevision: number; syncEpoch: string; pendingMessages?: PendingMessage[]; revertedRequestIds?: string[] };
export type Outbox = {
  host: string; threadId: string; clientRequestId: string; payload: SendPayload; createdAt: number;
  status: 'queued' | 'sending' | 'ambiguous' | 'accepted' | 'failed'; error?: string;
  baseline: string[]; accepted?: Accepted;
};
export type ThreadState = { thread: Thread; revision: number; epoch: string; generation: number };
export type Host = { id: string; url: string; label: string; token?: string };
export type Preferences = { model: string | null; effort: string | null; approvalPolicy: 'on-request' | 'never' | 'untrusted'; notifications: boolean; glass?: boolean; verbose?: boolean; organize?: 'project' | 'list'; sort?: 'updated' | 'created' | 'name' };
export type Workspace = { path: string; name?: string };
export type FileEntry = { name: string; path: string; isDir?: boolean; type?: 'file' | 'directory' };
export type AppState = {
  ready: boolean; host: Host | null; hosts: Host[]; connection: 'offline' | 'connecting' | 'online' | 'auth'; notificationPermission: string;
  threads: Thread[]; projects: Project[]; workspaces: (string | Workspace)[]; models: Model[]; details: Record<string, ThreadState>;
  outbox: Outbox[]; approvals: Approval[]; preferences: Preferences; error: string | null;
  activity: Record<string, string>; runSelections: Record<string, {model: string | null; effort: string | null; collaborationMode?: 'plan' | 'default'}>;
};
export function itemText(item: Item): string {
  return item.text ?? item.content?.filter(c => c.type === 'text' || c.type === 'input_text').map(c => c.text ?? '').join('\n') ?? '';
}
export function activeTurn(thread?: Thread): Turn | undefined {
  return thread?.turns?.slice().reverse().find(t => t.status === 'inProgress');
}
export const userItems = (thread: Thread) => (thread.turns ?? []).flatMap(t => t.items.filter(i => i.type === 'userMessage').map(item => ({ item, turnId: t.id, key: `${t.id}/${item.id}` })));
