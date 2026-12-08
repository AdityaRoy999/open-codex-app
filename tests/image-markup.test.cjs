const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '../static/image-markup.js'), 'utf8');

function editor(options = {}) {
  const dom = new JSDOM('<!doctype html><body style="overflow:auto"><main><button id="launch">Mark up</button><input id="outside"></main><aside aria-hidden="false" inert="existing"></aside></body>', {
    url: 'http://localhost:8787/', runScripts: 'outside-only', pretendToBeVisual: true
  });
  const w = dom.window;
  let stage = { width: 600, height: 400 };
  const contexts = new Map();
  const exports = [];
  const images = [];
  const resizeObservers = [];
  let pendingExport;
  const frames = new Map();
  let frameId = 0;
  w.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
  w.cancelAnimationFrame = id => frames.delete(id);
  w.ResizeObserver = class {
    constructor(callback) { this.callback = callback; resizeObservers.push(this); }
    observe() {}
    disconnect() {}
  };
  Object.defineProperty(w, 'devicePixelRatio', { configurable: true, value: options.dpr || 2 });
  if (options.solarSvg) w.solarSvg = options.solarSvg;
  w.Image = class {
    constructor() {
      this.naturalWidth = options.width || 1200;
      this.naturalHeight = options.height || 800;
      images.push(this);
    }
    set src(value) {
      this.url = value;
      if (value && !options.manualLoad) Promise.resolve().then(() => options.failLoad ? this.onerror?.() : this.onload?.());
    }
    get src() { return this.url; }
  };
  const originalRect = w.HTMLElement.prototype.getBoundingClientRect;
  w.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.classList.contains('cim-stage')) return { ...stage, left: 0, top: 0 };
    if (this.classList.contains('cim-canvas')) {
      return { width: parseFloat(this.parentElement.style.width), height: parseFloat(this.parentElement.style.height), left: 10, top: 20 };
    }
    return originalRect.call(this);
  };
  w.HTMLCanvasElement.prototype.setPointerCapture = function (id) { this.capture = id; };
  w.HTMLCanvasElement.prototype.releasePointerCapture = function () { this.capture = null; };
  w.HTMLCanvasElement.prototype.getContext = function () {
    if (options.noCanvas) return null;
    if (!contexts.has(this)) {
      const ctx = { operations: [], globalAlpha: 1, lineWidth: 1, stack: [] };
      const record = name => (...args) => ctx.operations.push({ name, args, color: ctx.strokeStyle, alpha: ctx.globalAlpha, width: ctx.lineWidth });
      for (const name of ['clearRect', 'drawImage', 'beginPath', 'moveTo', 'lineTo', 'stroke', 'strokeRect', 'arc', 'fill']) ctx[name] = record(name);
      ctx.save = () => ctx.stack.push({ globalAlpha: ctx.globalAlpha, lineWidth: ctx.lineWidth, strokeStyle: ctx.strokeStyle });
      ctx.restore = () => Object.assign(ctx, ctx.stack.pop());
      contexts.set(this, ctx);
    }
    return contexts.get(this);
  };
  w.HTMLCanvasElement.prototype.toBlob = function (callback, type) {
    const record = { width: this.width, height: this.height, type, operations: this.getContext('2d').operations.slice() };
    exports.push(record);
    if (options.exportError) throw new w.DOMException('Tainted canvas', 'SecurityError');
    const finish = () => callback(options.nullBlob ? null : new w.Blob(['png data'], { type }));
    if (options.manualExport) pendingExport = finish;
    else finish();
  };
  vm.runInContext(source, dom.getInternalVMContext());
  const query = selector => w.document.querySelector(selector);
  const action = name => query('[data-action="' + name + '"]');
  const launch = query('#launch');
  launch.focus();
  const a = {
    w, query, action, launch, images, exports, contexts,
    canvas: () => query('.cim-canvas'),
    open: overrides => w.CodexImageMarkup.open({ url: '/uploads/photo.jpg', name: 'photo.jpg', onSave: async () => {}, ...overrides }),
    flush() {
      const callbacks = Array.from(frames.values());
      frames.clear();
      callbacks.forEach(callback => callback(0));
    },
    resize(width, height, dpr = w.devicePixelRatio) {
      stage = { width, height };
      Object.defineProperty(w, 'devicePixelRatio', { configurable: true, value: dpr });
      resizeObservers.forEach(observer => observer.callback());
      a.flush();
    },
    pointer(type, x, y, extra = {}) {
      const event = new w.Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { pointerId: 1, isPrimary: true, pointerType: 'touch', button: 0, clientX: 10 + x, clientY: 20 + y, ...extra });
      a.canvas().dispatchEvent(event);
      return event;
    },
    draw(tool = 'pen') {
      action(tool).click();
      a.pointer('pointerdown', 60, 80);
      a.pointer('pointermove', 180, 160);
      a.pointer('pointerup', 300, 240);
      a.flush();
    },
    finishExport: () => pendingExport(),
    close: () => { if (action('cancel') && !action('cancel').disabled) action('cancel').click(); w.close(); }
  };
  return a;
}

async function tick() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

test('opening reuses one modal, fits source aspect at retina resolution, and restores focus and background on Escape', async () => {
  const a = editor();
  try {
    assert.equal(await a.open(), true);
    assert.equal(a.canvas().width, 1200);
    assert.equal(a.canvas().height, 800);
    assert.equal(a.query('.cim-image').style.width, '600px');
    assert.equal(a.query('.cim-image').style.height, '400px');
    assert.equal(a.w.document.activeElement, a.action('cancel'));
    assert.equal(a.query('main').hasAttribute('inert'), true);
    assert.equal(a.w.document.body.style.overflow, 'hidden');
    a.w.document.dispatchEvent(new a.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(a.query('.cim-overlay').hidden, true);
    assert.equal(a.w.document.activeElement, a.launch);
    assert.equal(a.query('main').hasAttribute('inert'), false);
    assert.equal(a.query('main').hasAttribute('aria-hidden'), false);
    assert.equal(a.query('aside').getAttribute('inert'), 'existing');
    assert.equal(a.query('aside').getAttribute('aria-hidden'), 'false');
    assert.equal(a.w.document.body.style.overflow, 'auto');
    await a.open({ url: 'blob:http://localhost:8787/local-image' });
    assert.equal(a.w.document.querySelectorAll('.cim-overlay').length, 1);
    assert.equal(a.action('undo').disabled, true);
  } finally { a.close(); }
});

test('drawing exports the original plus normalized strokes at source resolution after orientation and DPR changes', async () => {
  const a = editor({ width: 2400, height: 1600 });
  let saved;
  try {
    await a.open({ onSave: async result => { saved = result; } });
    a.draw();
    a.resize(300, 700, 3);
    assert.equal(a.canvas().width, 900);
    assert.equal(a.canvas().height, 600);
    a.action('save').click();
    await tick();
    assert.equal(saved.name, 'photo-annotated.png');
    assert.equal(saved.blob.type, 'image/png');
    assert.ok(saved.blob instanceof a.w.Blob);
    const output = a.exports[0];
    assert.deepEqual([output.width, output.height], [2400, 1600]);
    assert.equal(output.operations[0].name, 'drawImage');
    assert.equal(output.operations[0].args[0], a.images[0]);
    assert.deepEqual(output.operations[0].args.slice(1), [0, 0, 2400, 1600]);
    assert.deepEqual(output.operations.find(op => op.name === 'moveTo').args, [240, 320]);
    const lines = output.operations.filter(op => op.name === 'lineTo');
    assert.deepEqual(lines.at(-1).args, [1200, 960]);
    assert.equal(lines[0].width, 16);
    assert.equal(a.query('.cim-overlay').hidden, true);
  } finally { a.close(); }
});

test('arrow and reversed rectangle endpoints survive clear, undo, redo, and branching history', async () => {
  const a = editor();
  try {
    await a.open();
    a.draw('arrow');
    a.action('rectangle').click();
    a.pointer('pointerdown', 300, 240);
    a.pointer('pointerup', 60, 80);
    assert.equal(a.action('undo').disabled, false);
    a.action('clear').click();
    assert.equal(a.action('clear').disabled, true);
    a.action('undo').click();
    assert.equal(a.action('clear').disabled, false);
    a.action('redo').click();
    assert.equal(a.action('clear').disabled, true);
    a.action('undo').click();
    a.action('undo').click();
    a.action('redo').click();
    a.action('save').click();
    await tick();
    const operations = a.exports[0].operations;
    assert.equal(operations.filter(op => op.name === 'stroke').length, 1);
    assert.deepEqual(operations.find(op => op.name === 'strokeRect').args, [120, 160, 480, 320]);
    assert.equal(operations.filter(op => op.name === 'lineTo').length, 3);
    await a.open();
    a.draw();
    a.action('undo').click();
    assert.equal(a.action('redo').disabled, false);
    a.draw('rectangle');
    assert.equal(a.action('redo').disabled, true);
  } finally { a.close(); }
});

test('coalesced pointer input includes the final event, clamps to image, and ignores secondary or canceled pointers', async () => {
  const a = editor();
  try {
    await a.open();
    a.pointer('pointerdown', 60, 80, { isPrimary: false, pointerId: 2 });
    a.pointer('pointerup', 60, 80, { pointerId: 2 });
    assert.equal(a.action('undo').disabled, true);
    a.pointer('pointerdown', 60, 80);
    a.pointer('pointercancel', 60, 80);
    assert.equal(a.action('undo').disabled, true);
    a.pointer('pointerdown', 60, 80, { button: 2 });
    assert.equal(a.canvas().capture, null);
    const down = a.pointer('pointerdown', 60, 80);
    assert.equal(down.defaultPrevented, true);
    a.pointer('pointermove', 600, 400, { pointerId: 9 });
    a.pointer('pointermove', 180, 160, { getCoalescedEvents: () => [{ clientX: 130, clientY: 140 }] });
    a.pointer('pointerup', 800, -50);
    a.action('save').click();
    await tick();
    const operations = a.exports[0].operations;
    assert.deepEqual(operations.filter(op => op.name === 'lineTo').map(op => op.args), [[240, 240], [360, 320], [1200, 0]]);
  } finally { a.close(); }
});

test('highlighter uses one translucent path and retains chosen ink and brush width on export', async () => {
  const a = editor();
  try {
    await a.open();
    a.query('[data-color="#3b82f6"]').click();
    a.query('select').value = '8';
    a.query('select').dispatchEvent(new a.w.Event('change'));
    a.draw('highlighter');
    a.action('save').click();
    await tick();
    const strokes = a.exports[0].operations.filter(op => op.name === 'stroke');
    assert.equal(strokes.length, 1);
    assert.equal(strokes[0].color, '#3b82f6');
    assert.equal(strokes[0].alpha, 0.28);
    assert.equal(strokes[0].width, 64);
  } finally { a.close(); }
});

test('PNG export is capped at 4096, handles portrait sources, and never upscales small images', async () => {
  for (const [width, height, expected] of [[12000, 8000, [4096, 2731]], [4000, 8000, [2048, 4096]], [90, 60, [90, 60]]]) {
    const a = editor({ width, height });
    try {
      await a.open();
      a.action('save').click();
      await tick();
      assert.deepEqual([a.exports[0].width, a.exports[0].height], expected);
    } finally { a.close(); }
  }
});

test('save is locked through PNG encoding and awaited callback; a failed upload keeps drawing available for retry', async () => {
  const a = editor({ manualExport: true });
  let rejectUpload;
  let calls = 0;
  try {
    await a.open({ onSave: () => { calls++; return calls === 1 ? new Promise((_, reject) => { rejectUpload = reject; }) : Promise.resolve(); } });
    a.draw();
    a.action('save').click();
    assert.equal(a.action('cancel').disabled, true);
    assert.equal(a.action('save').disabled, true);
    assert.equal(a.query('select').disabled, true);
    assert.equal(a.action('pen').disabled, true);
    a.action('save').click();
    a.w.document.dispatchEvent(new a.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(a.query('.cim-overlay').hidden, false);
    await assert.rejects(a.open(), /already being saved/);
    a.finishExport();
    await tick();
    assert.equal(calls, 1);
    assert.equal(a.action('cancel').disabled, true);
    rejectUpload(new Error('upload offline'));
    await tick();
    assert.match(a.query('.cim-error').textContent, /drawing is still here/);
    assert.equal(a.action('cancel').disabled, false);
    assert.equal(a.action('undo').disabled, false);
    assert.equal(a.w.document.activeElement, a.action('save'));
    a.action('save').click();
    a.finishExport();
    await tick();
    assert.equal(calls, 2);
    assert.equal(a.query('.cim-overlay').hidden, true);
    assert.equal(a.exports[1].operations.filter(op => op.name === 'stroke').length, 1);
  } finally { a.close(); }
});

test('cancel after drawing never calls onSave and does not revoke parent-owned image URLs', async () => {
  const a = editor();
  let calls = 0;
  try {
    a.w.URL.revokeObjectURL = () => { throw new Error('Parent owns this URL'); };
    await a.open({ url: 'blob:http://localhost:8787/attached', onSave: () => { calls++; } });
    a.draw();
    a.action('clear').click();
    a.action('cancel').click();
    assert.equal(calls, 0);
    assert.equal(a.exports.length, 0);
    assert.equal(a.query('.cim-overlay').hidden, true);
    await a.open();
    assert.equal(a.action('undo').disabled, true);
  } finally { a.close(); }
});

test('load/CORS and canvas failures are visible, cancelable, and never call onSave', async () => {
  for (const options of [{ failLoad: true }, { noCanvas: true }]) {
    const a = editor(options);
    let calls = 0;
    try {
      assert.equal(await a.open({ url: 'https://images.example/photo.png', onSave: () => { calls++; } }), false);
      assert.equal(a.images[0].crossOrigin, 'anonymous');
      assert.equal(a.query('.cim-error').hidden, false);
      assert.match(a.query('.cim-error').textContent, /load this image|drawing canvas/);
      assert.equal(a.action('save').disabled, true);
      assert.equal(a.action('cancel').disabled, false);
      assert.equal(a.query('.cim-dialog').getAttribute('aria-busy'), 'false');
      a.action('cancel').click();
      assert.equal(calls, 0);
    } finally { a.close(); }
  }
});

test('late image loads cannot replace a newer editing session; retry can recover without recreating the modal', async () => {
  const a = editor({ manualLoad: true });
  try {
    const first = a.open({ name: 'first.jpg' });
    const staleLoad = a.images[0].onload;
    const second = a.open({ name: 'second.jpg' });
    staleLoad();
    assert.equal(await first, false);
    a.images[1].onerror();
    assert.equal(await second, false);
    assert.equal(a.action('retry').hidden, false);
    a.action('retry').click();
    a.images[2].onload();
    await tick();
    assert.equal(a.action('save').disabled, false);
    assert.equal(a.query('.cim-filename').textContent, 'second.jpg');
    a.action('save').click();
    await tick();
    assert.equal(a.exports[0].operations[0].args[0], a.images[2]);
  } finally { a.close(); }
});

test('tainted and empty PNG exports leave the drawing open and never invoke parent upload', async () => {
  for (const options of [{ exportError: true }, { nullBlob: true }]) {
    const a = editor(options);
    let calls = 0;
    try {
      await a.open({ onSave: () => { calls++; } });
      a.draw();
      a.action('save').click();
      await tick();
      assert.equal(calls, 0);
      assert.equal(a.query('.cim-overlay').hidden, false);
      assert.equal(a.query('.cim-error').hidden, false);
      assert.match(a.query('.cim-error').textContent, options.exportError ? /cannot be exported/ : /create the PNG/);
      assert.equal(a.action('undo').disabled, false);
      assert.equal(a.action('save').disabled, false);
    } finally { a.close(); }
  }
});

test('keyboard focus stays in the dialog; shortcuts undo and redo without triggering the host', async () => {
  const a = editor();
  try {
    await a.open();
    a.draw();
    a.canvas().dispatchEvent(new a.w.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    assert.equal(a.action('clear').disabled, true);
    a.canvas().dispatchEvent(new a.w.KeyboardEvent('keydown', { key: 'Z', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    assert.equal(a.action('clear').disabled, false);
    const last = a.query('select');
    last.focus();
    const tab = new a.w.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    last.dispatchEvent(tab);
    assert.equal(tab.defaultPrevented, true);
    assert.equal(a.w.document.activeElement, a.action('cancel'));
    a.action('cancel').dispatchEvent(new a.w.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    assert.equal(a.w.document.activeElement, last);
    a.query('#outside').focus();
    assert.equal(a.w.document.activeElement, a.query('.cim-dialog'));
  } finally { a.close(); }
});

test('optional Solar icons keep text fallbacks and all tools have accessible selected states', async () => {
  for (const solarSvg of [undefined, () => '', () => '<svg viewBox="0 0 24 24"></svg>']) {
    const a = editor({ solarSvg });
    try {
      await a.open();
      for (const tool of ['pen', 'highlighter', 'arrow', 'rectangle']) {
        const el = a.action(tool);
        assert.ok(el.getAttribute('aria-label'));
        assert.ok(el.textContent.trim());
        el.click();
        assert.equal(el.getAttribute('aria-pressed'), 'true');
      }
      a.query('.cim-colors button').click();
      assert.equal(a.query('.cim-colors button').getAttribute('aria-pressed'), 'true');
    } finally { a.close(); }
  }
});

test('invalid contracts reject before opening; image names are safe PNG basenames', async () => {
  const a = editor();
  let saved;
  try {
    await assert.rejects(a.w.CodexImageMarkup.open({ url: '/image' }), /onSave/);
    await assert.rejects(a.open({ url: 'file:///private/image.jpg' }), /HTTP, blob/);
    assert.equal(a.query('.cim-overlay'), null);
    await a.open({ name: 'C:\\folder\\unsafe<script>.jpeg', onSave: result => { saved = result; } });
    assert.equal(a.query('.cim-filename script'), null);
    a.action('save').click();
    await tick();
    assert.equal(saved.name, 'unsafescript-annotated.png');
  } finally { a.close(); }
});
