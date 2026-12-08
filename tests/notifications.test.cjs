const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const html = fs.readFileSync(path.join(__dirname, '../static/index.html'), 'utf8');
const source = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  .replace(/\(async \(\) => \{\s*const ok = await handlePairingOrAuth\(\);[\s\S]*?\}\)\(\);/, '');

function app() {
  const dom = new JSDOM(html.replace(/<script>[\s\S]*?<\/script>/, ''), { url:'http://localhost:8787', runScripts:'outside-only', pretendToBeVisual:true });
  const w = dom.window;
  const messages = [];
  w.setInterval = () => 0;
  w.matchMedia = () => ({matches:false});
  w.webkit = {messageHandlers:{codexNotifications:{postMessage: value => messages.push(JSON.parse(JSON.stringify(value)))}}};
  const context = dom.getInternalVMContext();
  vm.runInContext(source, context);
  vm.runInContext('loadThreads=()=>{}; openThread=async()=>{}; filterThreads=()=>{};', context);
  return {w, messages, eval: code => vm.runInContext(code, context), close:()=>w.close()};
}

test('notification permission is requested only from the explicit control, and opt-out persists', async () => {
  const a = app();
  try {
    a.eval('updateNotificationControl()');
    assert.equal(a.messages.length, 0);
    await a.eval('toggleCompletionNotifications()');
    assert.deepEqual(a.messages, [{action:'requestPermission'}]);
    a.w.codexNativeNotificationStatus({permission:'granted',supported:true});
    assert.equal(a.w.localStorage.getItem('codex_completion_notifications'), 'true');
    assert.match(a.w.document.getElementById('completion-notifications-label').textContent, /Disable/);
    await a.eval('toggleCompletionNotifications()');
    assert.equal(a.w.localStorage.getItem('codex_completion_notifications'), 'false');
    a.eval("notifyTurnCompleted('chat','disabled-turn')");
    assert.equal(a.messages.length, 1);
    a.w.codexNativeNotificationStatus({permission:'denied',supported:true});
    assert.equal(a.eval('completionNotificationsEnabled'), false);
  } finally {a.close();}
});

test('completion in another chat alerts once across RPC and rollout events without leaking response text', () => {
  const a = app();
  try {
    a.eval(`completionNotificationsEnabled=true; currentThreadId='reading';
      allThreads=[{id:'working',name:'Fix parser'}];
      handleWsMessage({type:'rpc_notification',method:'turn/completed',params:{threadId:'working',turn:{id:'turn-1',status:'completed',secretResponse:'private code'}}});
      handleWsMessage({type:'rollout_event',threadId:'working',event:{type:'task_complete',turn_id:'turn-1'}});`);
    assert.equal(a.messages.length, 1);
    assert.deepEqual(a.messages[0], {action:'completed',threadId:'working',turnId:'turn-1',title:'Fix parser',body:'Codex finished working. Open the chat to see the result.',status:'completed'});
  } finally {a.close();}
});

test('observed Desktop completion without an ID alerts once; aborted or unknown turns do not alert', () => {
  const a = app();
  try {
    a.eval(`completionNotificationsEnabled=true;
      handleWsMessage({type:'hello',activeThreads:{desktop:'Working'}});
      handleWsMessage({type:'rollout_event',threadId:'desktop',event:{type:'task_complete'}});
      handleWsMessage({type:'rollout_event',threadId:'desktop',event:{type:'task_complete'}});
      notifyTurnCompleted('unknown');
      notifyTurnCompleted('desktop','aborted-turn','aborted');`);
    assert.equal(a.messages.filter(m => m.action === 'completed').length, 1);
  } finally {a.close();}
});

test('failed runs request attention and notification taps open the intended thread', async () => {
  const a = app();
  try {
    a.eval(`completionNotificationsEnabled=true; window.opened=[]; openThread=async id=>opened.push(id);
      notifyTurnCompleted('failed-chat','failed-turn','failed');`);
    assert.match(a.messages[0].body, /needs attention/);
    await a.w.codexOpenNotificationThread('failed-chat');
    assert.deepEqual(Array.from(a.w.opened), ['failed-chat']);
  } finally {a.close();}
});

test('internal browser markers disappear from assistant prose while user messages and code remain exact', () => {
  const a = app();
  try {
    const marker = '::browser-complete{title="Checked browser test availability"}';
    a.w.sample = marker;
    assert.equal(a.eval("renderSingleItem({id:'a',type:'agentMessage',text:sample},false)"), '');
    assert.match(a.eval("renderSingleItem({id:'u',type:'userMessage',content:[{type:'text',text:sample}]},false)"), /browser-complete/);
    a.w.sample = 'Before\n' + marker + '\nAfter\n```text\n' + marker + '\n```';
    const result = a.eval('renderAssistantMarkdown(sample)');
    assert.match(result, /Before/);
    assert.match(result, /After/);
    assert.equal((result.match(/browser-complete/g) || []).length, 1);
  } finally {a.close();}
});
