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
  w.setInterval = () => 0;
  w.matchMedia = () => ({matches:false});
  const context = dom.getInternalVMContext();
  vm.runInContext(source, context);
  vm.runInContext('loadThreads=()=>{}; filterThreads=()=>{}; renderThread=()=>{}; loadThreadGoal=()=>{}; refreshHeaderChangesBadge=()=>{}; loadCapabilities=()=>{};', context);
  return {w, eval: code => vm.runInContext(code, context), close:()=>w.close()};
}

test('reconnection restores request IDs and all queued requests without replacing typed answers', async () => {
  const a = app();
  try {
    a.eval(`window.requests=[{id:7,method:'item/tool/requestUserInput',params:{questions:[{id:'q',header:'Destination',question:'Where?',options:[{label:'Local',description:'This computer'}]}]}},{id:8,method:'item/commandExecution/requestApproval',params:{command:'git status'}}];
      handleWsMessage({type:'hello',pendingApprovals:requests,activeThreads:{}});`);
    a.w.document.getElementById('answer-text-0').value = 'Custom destination';
    a.eval('syncPendingRequests(requests)');
    assert.equal(a.w.document.getElementById('answer-text-0').value, 'Custom destination');
    a.eval('window.sent=[]; api=async(path,opts)=>sent.push({path,body:JSON.parse(opts.body)})');
    await a.eval('sendUserInput()');
    assert.equal(a.w.sent[0].path, '/api/approvals/7');
    assert.deepEqual(JSON.parse(JSON.stringify(a.w.sent[0].body)), {answers:{q:{answers:['Custom destination']}}});
    assert.match(a.w.document.getElementById('approval-detail').textContent, /git status/);
    assert.equal(a.eval('pendingApproval.requestId'), '8');
    await a.eval("sendApproval('decline')");
    assert.equal(a.w.sent[1].path, '/api/approvals/8');
    assert.equal(a.w.document.getElementById('approval-banner').classList.contains('show'), false);
  } finally {a.close();}
});

test('Codex questions accept options, require complete answers, and keep secrets in password fields', async () => {
  const a = app();
  try {
    a.eval(`window.sent=[]; api=async(path,opts)=>sent.push({path,body:JSON.parse(opts.body)});
      showApproval({requestId:'input',method:'item/tool/requestUserInput',params:{questions:[
        {id:'choice',question:'Choose',options:[{label:'Option A'},{label:'Option B'}]},
        {id:'secret',question:'Token',isSecret:true}
      ]}});`);
    assert.equal(a.w.document.getElementById('answer-text-1').type, 'password');
    await a.eval('sendUserInput()');
    assert.equal(a.w.sent.length, 0);
    a.w.document.querySelector('input[name="answer-0"][value="1"]').checked = true;
    a.w.document.getElementById('answer-text-1').value = 'local-test';
    await a.eval('sendUserInput()');
    assert.deepEqual(JSON.parse(JSON.stringify(a.w.sent[0].body)), {answers:{choice:{answers:['Option B']},secret:{answers:['local-test']}}});
  } finally {a.close();}
});

test('unknown client requests offer no incorrect approve action', () => {
  const a = app();
  try {
    a.eval("showApproval({requestId:'unsupported',method:'account/auth/tokens/refresh',params:{}})");
    assert.equal(a.w.document.getElementById('approval-actions').style.display, 'none');
    assert.match(a.w.document.getElementById('approval-detail').textContent, /originating Codex client/);
  } finally {a.close();}
});

test('thread switching restores saved effort and pending choices; model discovery cannot overwrite an open chat', async () => {
  const a = app();
  try {
    a.eval(`api=async path=>({thread:{id:path.split('/').pop(),model:'gpt-6.1-sol',reasoningEffort:path.endsWith('/a')?'ultra':'medium',turns:[]}})`);
    await a.eval("openThread('a')");
    assert.equal(a.eval('selectedEffort'), 'ultra');
    a.eval("setEffort('high')");
    await a.eval("openThread('b')");
    assert.equal(a.eval('selectedEffort'), 'medium');
    await a.eval("openThread('a')");
    assert.equal(a.eval('selectedEffort'), 'high');
    a.eval(`api=async()=>({models:[{id:'gpt-6.1-sol',supportedReasoningEfforts:[{reasoningEffort:'medium'},{reasoningEffort:'high'}]}],config:{model:'other',model_reasoning_effort:'medium'}})`);
    await a.eval('loadModels()');
    assert.equal(a.eval('selectedModel'), 'gpt-6.1-sol');
    assert.equal(a.eval('selectedEffort'), 'high');
    assert.equal(a.w.document.querySelectorAll('.slider-dot').length, 2);
    a.eval("setEffort('ultra')");
    assert.equal(a.eval('selectedEffort'), 'medium');
  } finally {a.close();}
});

test('completion and file changes invalidate stale Git data', () => {
  const a = app();
  try {
    a.eval(`currentThreadId='test'; openThread=()=>{};
      gitChangesCache={threadId:'test',files:[{relPath:'old'}]};
      handleWsMessage({type:'rpc_notification',method:'turn/completed',params:{threadId:'test',turn:{id:'t'}}});`);
    assert.equal(a.eval('gitChangesCache'), null);
    a.eval(`gitChangesCache={threadId:'test'}; handleWsMessage({type:'rpc_notification',method:'item/completed',params:{threadId:'test',turnId:'t',item:{id:'f',type:'fileChange',changes:[]}}});`);
    assert.equal(a.eval('gitChangesCache'), null);
  } finally {a.close();}
});
