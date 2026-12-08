const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '../static/index.html'), 'utf8');
const source = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  .replace(/\(async \(\) => \{\s*const ok = await handlePairingOrAuth\(\);[\s\S]*?\}\)\(\);/, '');

function app({ reducedMotion = false } = {}) {
  const dom = new JSDOM(html.replace(/<script>[\s\S]*?<\/script>/, ''), {
    url: 'http://localhost:8787', runScripts: 'outside-only', pretendToBeVisual: true
  });
  const w = dom.window;
  const frames = new Map();
  const animations = [];
  let frameId = 0;
  w.setInterval = () => 0;
  w.matchMedia = () => ({ matches: reducedMotion });
  w.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
  w.cancelAnimationFrame = id => frames.delete(id);
  w.Element.prototype.animate = function(keyframes) {
    const animation = { keyframes, cancelled: false, onfinish: null, cancel() { this.cancelled = true; } };
    animations.push(animation);
    return animation;
  };
  const context = dom.getInternalVMContext();
  vm.runInContext(source, context);
  return {
    w, frames, animations,
    eval: code => vm.runInContext(code, context),
    flush() { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback(0)); },
    close: () => w.close()
  };
}

function seed(a) {
  a.eval(`
    currentThreadId = 'perf';
    currentThread = { id: 'perf', cwd: 'C:/project', turns: Array.from({length:125}, (_,i) => ({
      id:'history-'+i, status:'completed', items:[{id:'cmd-'+i,type:'commandExecution',command:'echo '+i,status:'completed',aggregatedOutput:'output '+i}]
    })) };
    liveTurn = { id:'live-turn', status:'inProgress', items:[
      {id:'live-command',type:'commandExecution',command:'echo live',status:'inProgress',aggregatedOutput:'first'},
      {id:'live-message',type:'agentMessage',text:'First response'}
    ] };
    activeTurnId = 'live-turn';
    renderThread();
  `);
}

function scrollMetrics(a, height = 10000, client = 600, top = 250) {
  const box = a.w.document.getElementById('chat-scroll');
  const state = { height };
  Object.defineProperties(box, {
    scrollHeight: { configurable:true, get: () => state.height },
    clientHeight: { configurable:true, get: () => client }
  });
  box.scrollTop = top;
  return { box, state };
}

test('125 historical rows and live shell retain identity through toggles, stream bursts and refreshed history', () => {
  const a = app();
  try {
    seed(a);
    const d = a.w.document;
    const rows = [...d.querySelectorAll('#chat-history .cx-row')];
    assert.equal(rows.length, 125);
    const body = d.querySelector('#item-live-command .shell-card-body');
    const image = d.createElement('img');
    image.id = 'test-runtime-image';
    d.querySelector('#item-cmd-0 .shell-card').append(image);
    body.scrollTop = 61;
    a.eval("toggleRow('cmd-3'); toggleRow('live-command');");
    const { box } = scrollMetrics(a);
    let historyMutations = 0;
    const observer = new a.w.MutationObserver(() => {});
    observer.observe(d.getElementById('chat-history'), { childList:true, subtree:true });
    a.eval(`for(let i=0;i<50;i++) { liveTurn.items[0].aggregatedOutput += '\\nchunk'; liveTurn.items[1].text += ' token'; renderLiveOnly(); }`);
    assert.equal(a.frames.size, 1);
    a.flush();
    historyMutations += observer.takeRecords().length;
    assert.equal(historyMutations, 0, 'streaming must not mutate historical DOM');
    assert.equal(box.scrollTop, 250, 'active streaming must not force a reader to bottom');
    assert.equal(d.querySelector('#item-live-command .shell-card-body'), body);
    assert.equal(body.scrollTop, 61);
    assert.match(body.textContent, /chunk/);
    assert.equal(d.getElementById('item-live-command').classList.contains('open'), false);
    a.eval('currentThread = JSON.parse(JSON.stringify(currentThread)); renderThread({preserveScroll:true});');
    rows.forEach(row => assert.equal(d.getElementById(row.id), row));
    assert.equal(d.getElementById('test-runtime-image'), image);
    assert.equal(d.getElementById('item-cmd-3').classList.contains('open'), true);
    observer.disconnect();
  } finally { a.close(); }
});

test('spring disclosure reverses from its current height and stale completion cannot hide a reopened body', () => {
  const a = app();
  try {
    seed(a);
    const row = a.w.document.getElementById('item-cmd-1');
    const body = row.querySelector('.shell-card');
    let reads=0;
    body.getBoundingClientRect = () => { reads++; return {height:120}; };
    Object.defineProperty(body, 'scrollHeight', { get() { throw Error('toggle measured height'); } });
    a.eval("toggleRow('cmd-1')");
    const staleFinish = a.animations[0].onfinish;
    a.eval("toggleRow('cmd-1'); toggleRow('cmd-1'); toggleRow('cmd-1'); toggleRow('cmd-1');");
    const current = body._accAnim;
    staleFinish();
    assert.equal(body._accAnim, current);
    assert.equal(row.classList.contains('open'), true);
    a.eval("toggleRow('cmd-1')");
    assert.equal(row.classList.contains('open'), false);
    const closing=body._accAnim;
    assert.ok(closing, 'closing should animate instead of snapping shut');
    assert.equal(closing.keyframes[0].height, '120px');
    assert.equal(closing.keyframes.at(-1).height, '0px');
    assert.ok(a.animations.slice(0,-1).every(animation=>animation.cancelled));
    assert.ok(reads<=12, 'read only the selected body at most twice per toggle');
    closing.onfinish();
    assert.equal(body._accAnim, null);
    assert.equal(body.style.display, '');
    assert.equal(body.style.height, '');
    assert.equal(body.style.overflow, '');
    assert.equal(a.frames.size, 0);
  } finally { a.close(); }
});

test('nested disclosures select only their own body and honor reduced motion', () => {
  const a = app({ reducedMotion:true });
  try {
    seed(a);
    const parent = a.w.document.createElement('div');
    parent.id = 'grp-nested';
    parent.className = 'cx-row open';
    parent.innerHTML = '<div class="cx-head">Parent</div><div class="cx-tree"><div class="cx-subitem open" id="sub-child"><div class="shell-card"></div></div></div>';
    a.w.document.getElementById('chat-live').append(parent);
    a.eval("toggleGroup('nested'); toggleSubItem('child'); toggleSubItem('child'); toggleGroup('nested');");
    assert.equal(parent.classList.contains('open'), true);
    assert.equal(a.w.document.getElementById('sub-child').classList.contains('open'), true);
    assert.equal(a.animations.length, 0);
    // A malformed wrapper with no direct body must not animate its descendant.
    parent.firstElementChild.appendChild(parent.lastElementChild);
    a.eval("toggleGroup('nested')");
    assert.equal(parent.classList.contains('open'), false);
    assert.equal(a.w.document.getElementById('sub-child').classList.contains('open'), true);
    assert.match(html, /prefers-reduced-motion: reduce[\s\S]*?\.cx-chev \{ transition: none; \}/);
  } finally { a.close(); }
});

test('growing and shrinking command groups retain shell nodes, state and stable group identity', () => {
  const a = app();
  try {
    seed(a);
    const d = a.w.document;
    const single = d.getElementById('item-live-command');
    const body = single.querySelector('.shell-card-body');
    body.scrollTop = 32;
    a.eval(`toggleRow('live-command'); liveTurn.items.splice(1,0,{id:'second',type:'commandExecution',command:'echo second',status:'inProgress'}); renderLiveOnly();`);
    a.flush();
    assert.equal(d.getElementById('sub-live-command'), single);
    assert.equal(single.querySelector('.shell-card-body'), body);
    assert.equal(body.scrollTop, 32);
    assert.equal(single.classList.contains('open'), false);
    const group = d.querySelector('#chat-live > [id^="grp-"]');
    a.w.groupId = group.id.slice(4);
    a.eval(`toggleGroup(groupId); liveTurn.items.splice(2,0,{id:'third',type:'commandExecution',command:'echo third',status:'inProgress'}); renderLiveOnly();`);
    a.flush();
    assert.equal(d.getElementById(group.id), group);
    assert.equal(group.classList.contains('open'), false);
    assert.ok(d.getElementById('sub-third'));
    a.eval('liveTurn.items.splice(1,2); renderLiveOnly();');
    a.flush();
    assert.equal(d.getElementById('item-live-command'), single);
    assert.equal(single.querySelector('.shell-card-body'), body);
  } finally { a.close(); }
});

test('edited-file expansion patches only its card and survives a history refresh', () => {
  const a = app();
  try {
    seed(a);
    a.eval(`currentThread.turns[0].items.push({id:'files',type:'fileChange',changes:Array.from({length:9},(_,i)=>({path:'C:/project/file'+i+'.js',diff:'+new\\n-old'}))}); renderThread({preserveScroll:true});`);
    const d = a.w.document;
    const rows = [...d.querySelectorAll('#chat-history .cx-row')];
    const card = d.getElementById('ed_history-0');
    const button = card.querySelector('.edited-toggle-btn');
    const fileRow = card.querySelector('.edited-row');
    const { box } = scrollMetrics(a);
    a.eval("toggleEditedCard('ed_history-0')");
    assert.equal(d.getElementById(card.id), card);
    assert.equal(card.querySelector('.edited-toggle-btn'), button);
    assert.equal(card.querySelector('.edited-row'), fileRow);
    assert.equal(card.querySelectorAll('.edited-row').length, 9);
    assert.equal(box.scrollTop, 250);
    rows.forEach(row => assert.equal(d.getElementById(row.id), row));
    a.eval('renderThread({preserveScroll:true})');
    assert.equal(card.querySelectorAll('.edited-row').length, 9);
    a.eval("toggleEditedCard('ed_history-0'); renderThread({preserveScroll:true});");
    assert.equal(card.querySelectorAll('.edited-row').length, 3);
    rows.forEach(row => assert.equal(d.getElementById(row.id), row));
  } finally { a.close(); }
});

test('scroll following uses pre-render geometry, explicit preservation and latest queued state', () => {
  const a = app();
  try {
    seed(a);
    const { box, state } = scrollMetrics(a, 1000, 600, 350);
    a.w.grow = () => { state.height = 3000; };
    a.eval('const originalBlock = renderTurnBlock; renderTurnBlock = (...args) => { grow(); return originalBlock(...args); }; liveTurn.items[1].text += " grows"; renderLiveOnly();');
    a.flush();
    assert.equal(box.scrollTop, 3000, 'near-bottom captured before content grows');
    box.scrollTop = 200;
    a.eval('renderThread({preserveScroll:true})');
    assert.equal(box.scrollTop, 200);
    a.eval('renderThread({scrollBottom:true})');
    assert.equal(box.scrollTop, 3000);
    a.eval('renderLiveOnly(); currentThreadId="other"; currentThread={id:"other",turns:[]}; liveTurn=null; renderThread();');
    assert.equal(a.frames.size, 0, 'full render cancels queued stale work');
    assert.equal(a.w.document.getElementById('chat-live').children.length, 0);
    assert.equal(a.w.document.getElementById('chat-history').children.length, 0);
  } finally { a.close(); }
});

test('live nodes survive completion and a history-only refresh with an empty live placeholder', () => {
  const a = app();
  try {
    seed(a);
    const d = a.w.document;
    const row = d.getElementById('item-live-command');
    const body = row.querySelector('.shell-card-body');
    a.eval(`toggleRow('live-command'); currentThread.turns.push({...liveTurn,status:'completed',items:liveTurn.items.map(x=>({...x,status:'completed'}))}); liveTurn=null; activeTurnId=null; renderThread({preserveScroll:true});`);
    assert.equal(d.getElementById(row.id), row);
    assert.equal(row.querySelector('.shell-card-body'), body);
    assert.equal(row.classList.contains('open'), false);
    assert.ok(d.getElementById('chat-history').contains(row));
    a.eval(`liveTurn={id:'live-turn',items:[]}; renderThread({preserveScroll:true});`);
    assert.equal(d.getElementById(row.id), row, 'empty live placeholder must not hide stored history');
    a.eval(`liveTurn.items=currentThread.turns.at(-1).items; activeTurnId='live-turn'; renderThread({preserveScroll:true});`);
    assert.equal(d.getElementById(row.id), row, 'history to live transfer must reuse nodes');
  } finally { a.close(); }
});

test('unchanged live markdown is memoized while another item streams; missing IDs remain stable', () => {
  const a = app();
  try {
    seed(a);
    a.eval(`window.markdownCalls=0; const originalMarkdown=renderMarkdown; renderMarkdown=(...args)=>{markdownCalls++;return originalMarkdown(...args)};
      liveTurn.items.push({type:'plan',text:'- stable missing ID'}); renderLiveOnly();`);
    a.flush();
    const plan = a.w.document.querySelector('#chat-live [id*="-plan-"]');
    assert.ok(plan);
    a.eval('markdownCalls=0; liveTurn.items[0].aggregatedOutput += "more"; renderLiveOnly();');
    a.flush();
    assert.equal(a.w.markdownCalls, 0);
    assert.equal(a.w.document.getElementById(plan.id), plan);
  } finally { a.close(); }
});

test('unchanged live blocks skip DOM traversal and keep focus, image error state and text updates', () => {
  const a = app();
  try {
    seed(a);
    a.eval(`liveTurn.items.push({id:'image-message',type:'userMessage',content:[{type:'localImage',path:'C:/image.png'}]}); renderLiveOnly();`);
    a.flush();
    const d = a.w.document;
    const image = d.querySelector('#chat-live .msg-user-img');
    image.style.display = 'none';
    const block = image.closest('.msg-user-wrap');
    block.querySelector = () => { throw Error('unchanged subtree queried'); };
    Object.defineProperty(block, 'childNodes', { configurable:true, get() { throw Error('unchanged subtree walked'); } });
    const command = d.querySelector('#item-live-command .shell-card-body');
    command.setAttribute('tabindex', '-1');
    command.focus();
    a.eval(`liveTurn.items[0].aggregatedOutput += ' latest'; liveTurn.items[1].text += ' first'; renderLiveOnly();`);
    a.flush();
    assert.equal(d.activeElement, command);
    assert.equal(image.style.display, 'none');
    assert.match(d.querySelector('#chat-live .msg-assistant').textContent, /first$/);
    a.eval(`liveTurn.items[1].text += ' second'; renderLiveOnly();`);
    a.flush();
    assert.match(d.querySelector('#chat-live .msg-assistant').textContent, /first second$/);
    delete block.childNodes;
  } finally { a.close(); }
});
