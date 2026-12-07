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
  const dom = new JSDOM(html.replace(/<script>[\s\S]*?<\/script>/, ''), { url: 'http://localhost:8787', runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window;
  const revoked = [];
  w.setInterval = () => 0;
  w.matchMedia = query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
  w.URL.createObjectURL = file => `blob:${file.name}`;
  w.URL.revokeObjectURL = url => revoked.push(url);
  const context = dom.getInternalVMContext();
  vm.runInContext(source, context);
  return { w, revoked, close: () => w.close(), eval: code => vm.runInContext(code, context) };
}

test('image has immediate thumbnail, upload status, full preview and ready state', async () => {
  const a = app();
  try {
    a.w.file = new a.w.File(['image bytes'], 'photo.png', { type: 'image/png' });
    a.eval('api = async () => ({path: "C:/uploads/photo.png", name: "photo.png"})');
    const pending = a.eval('handlePhotoUpload({files: [file], value: "chosen"})');
    assert.equal(a.w.document.querySelector('.att-image-preview img').src, 'blob:photo.png');
    assert.match(a.w.document.querySelector('.att-image-status').textContent, /Uploading/);
    assert.equal(a.w.document.getElementById('action-circle-btn').disabled, true);
    a.w.document.querySelector('.att-image-preview').click();
    assert.equal(a.w.document.getElementById('lightbox-img').src, 'blob:photo.png');
    await pending;
    assert.equal(a.w.document.querySelector('.att-image-status'), null);
    assert.equal(a.w.document.getElementById('action-circle-btn').disabled, false);
    assert.equal(a.eval('pendingAttachments[0].path'), 'C:/uploads/photo.png');
  } finally { a.close(); }
});

test('removing an uploading image cannot restore it after the upload finishes', async () => {
  const a = app();
  try {
    a.w.file = new a.w.File(['image'], 'remove.png', { type: 'image/png' });
    a.eval('api = () => new Promise(resolve => window.completeUpload = resolve)');
    const pending = a.eval('handlePhotoUpload({files:[file], value:""})');
    await new Promise(resolve => a.w.setTimeout(resolve, 20));
    a.eval('removeAttachment(0)');
    a.w.completeUpload?.({ path: 'C:/uploads/remove.png', name: 'remove.png' });
    await pending;
    assert.equal(a.eval('pendingAttachments.length'), 0);
    assert.equal(a.w.document.querySelector('.att-image'), null);
    assert.deepEqual(a.revoked, ['blob:remove.png']);
  } finally { a.close(); }
});

test('multiple images survive partial upload failure and retry', async () => {
  const a = app();
  try {
    a.w.files = ['one.png', 'two.png'].map(name => new a.w.File(['image'], name, { type:'image/png' }));
    a.eval('let tries=0; api=async (path, opts) => { const name=JSON.parse(opts.body).filename; if(name==="two.png" && ++tries===1) throw new Error("offline"); return {path:"C:/uploads/"+name,name}; }');
    await a.eval('handlePhotoUpload({files, value:""})');
    assert.equal(a.w.document.querySelectorAll('.att-image').length, 2);
    assert.equal(a.w.document.querySelectorAll('.att-image-retry').length, 1);
    assert.equal(a.w.document.getElementById('action-circle-btn').disabled, true);
    await a.eval('uploadImageAttachment(pendingAttachments[1])');
    assert.equal(a.w.document.querySelector('.att-image-retry'), null);
    assert.equal(a.w.document.getElementById('action-circle-btn').disabled, false);
  } finally { a.close(); }
});

test('image-only active-run send steers once with clean API payload and visible sent image', async () => {
  const a = app();
  try {
    a.eval(`currentThreadId='test'; currentThread={id:'test', turns:[]}; activeTurnId='running';
      pendingAttachments=[{type:'localImage',name:'photo.png',path:'C:/uploads/photo.png',previewUrl:'blob:photo.png',file:{private:'local only'}}];
      window.sent=[]; api=(path,opts)=>{sent.push({path,body:JSON.parse(opts.body)});return new Promise(resolve=>window.completeSend=resolve)};
      renderAttachments(); onCircleAction(); onCircleAction();`);
    assert.equal(a.w.sent.length, 1);
    const body = a.w.sent[0].body;
    assert.deepEqual(Object.keys(body.attachments[0]).sort(), ['name','path','type']);
    assert.equal(body.activeTurnId, 'running');
    // Flush a scheduled live render if rendering is batched to animation frames.
    await new Promise(resolve => a.w.requestAnimationFrame(resolve));
    assert.equal(a.w.document.querySelectorAll('.msg-user-img').length, 1);
    a.w.completeSend({turn:{id:'next'}});
    await new Promise(resolve => a.w.setTimeout(resolve, 0));
    assert.equal(a.eval('sendingMessage'), false);
    assert.deepEqual(a.revoked, ['blob:photo.png']);
  } finally { a.close(); }
});

test('failed send restores the image preview and permits retry', async () => {
  const a = app();
  try {
    a.eval(`currentThreadId='test'; currentThread={id:'test',turns:[]};
      pendingAttachments=[{type:'localImage',name:'photo.png',path:'C:/uploads/photo.png',previewUrl:'blob:photo.png'}];
      api=async()=>{throw new Error('offline')};`);
    await a.eval('sendMessage()');
    assert.equal(a.eval('pendingAttachments.length'), 1);
    assert.equal(a.w.document.querySelector('.att-image-preview img').src, 'blob:photo.png');
    assert.equal(a.eval('sendingMessage'), false);
    assert.deepEqual(a.revoked, []);
  } finally { a.close(); }
});

test('mobile actions retain settings, refresh, open, pairing and native host recovery', () => {
  const a = app();
  try {
    a.eval("toggleCodexMenu('mobile-actions-popover')");
    assert.equal(a.w.document.getElementById('mobile-actions-btn').getAttribute('aria-expanded'), 'true');
    const menu = a.w.document.getElementById('mobile-actions-popover');
    for (const label of ['Settings and features', 'Refresh chat', 'Open app / workspace', 'Pair a device', 'Change host server']) {
      assert.ok(menu.textContent.includes(label));
    }
    a.eval('closeCodexMenus()');
    assert.equal(a.w.document.getElementById('mobile-actions-btn').getAttribute('aria-expanded'), 'false');
    assert.ok(!menu.classList.contains('show'));
  } finally { a.close(); }
});

test('reconnecting fetches a fresh snapshot without scrolling away from older content', async () => {
  const a = app();
  try {
    a.w.WebSocket = class {
      constructor() { this.readyState = 0; }
      send() {}
    };
    a.eval(`currentThreadId='existing'; window.refreshes=[];
      loadStatus=async()=>refreshes.push('status'); loadThreads=async()=>refreshes.push('threads');
      openThread=async(id, opts)=>refreshes.push({id, opts});
      connectWs(); ws.readyState=1; ws.onopen();`);
    assert.equal(a.w.refreshes.length, 0);
    a.eval('ws.readyState=3; connectWs(); ws.readyState=1; ws.onopen();');
    await new Promise(resolve => a.w.setTimeout(resolve, 0));
    assert.deepEqual(JSON.parse(JSON.stringify(a.w.refreshes)), ['status', {id:'existing', opts:{preserveScroll:true}}, 'threads']);
  } finally { a.close(); }
});
