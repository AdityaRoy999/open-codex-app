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
  const dom = new JSDOM(html.replace(/<script>[\s\S]*?<\/script>/, ''), {
    url: 'http://localhost:8787', runScripts: 'outside-only', pretendToBeVisual: true
  });
  const w = dom.window;
  w.setInterval = () => 0;
  w.matchMedia = () => ({ matches: false });
  vm.runInContext(source, dom.getInternalVMContext());
  return { w, eval: code => vm.runInContext(code, dom.getInternalVMContext()), close: () => dom.window.close() };
}

test('dialogs isolate the conversation, trap focus, dismiss with Escape and restore the trigger without scrolling', () => {
  const a = app();
  try {
    const d = a.w.document;
    const trigger = d.querySelector('.topbar button');
    trigger.focus();
    const scroll = d.getElementById('chat-scroll');
    scroll.scrollTop = 270;
    a.w.openModal('control-modal');
    const modal = d.getElementById('control-modal');
    assert.equal(modal.contains(d.activeElement), true);
    assert.equal(d.activeElement, modal.querySelector('.dialog-card'), 'opening does not focus a keyboard field');
    assert.equal(d.querySelector('.root-frame').hasAttribute('inert'), true);
    const items = a.w.modalFocusables(modal);
    items.at(-1).focus();
    const key = new a.w.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    d.dispatchEvent(key);
    assert.equal(key.defaultPrevented, true);
    assert.equal(d.activeElement, items[0]);
    d.dispatchEvent(new a.w.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    assert.equal(d.activeElement, items.at(-1));
    trigger.focus();
    assert.equal(modal.contains(d.activeElement), true, 'background focus returns to the active window');
    d.dispatchEvent(new a.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(modal.classList.contains('show'), false);
    assert.equal(d.querySelector('.root-frame').hasAttribute('inert'), false);
    assert.equal(d.activeElement, trigger);
    assert.equal(scroll.scrollTop, 270);
  } finally { a.close(); }
});

test('nested dialogs restore their parent, and mobile close does not reopen the composer keyboard', () => {
  const a = app();
  try {
    const d = a.w.document;
    const composer = d.getElementById('msg-input');
    a.w.matchMedia = query => ({ matches: query.includes('pointer: coarse') });
    composer.focus();
    a.w.openModal('files-modal');
    const parent = d.getElementById('files-modal');
    const closeButton = parent.querySelector('button');
    closeButton.focus();
    a.w.openModal('file-preview-modal');
    const child = d.getElementById('file-preview-modal');
    assert.equal(parent.hasAttribute('inert'), true);
    assert.equal(child.hasAttribute('inert'), false, 'opening removes isolation from the new active dialog');
    assert.equal(child.contains(d.activeElement), true);
    a.w.closeModal(child.id);
    assert.equal(parent.hasAttribute('inert'), false);
    assert.equal(d.activeElement, closeButton);
    let refocused = false;
    composer.focus = () => { refocused = true; };
    a.w.closeModal(parent.id);
    assert.equal(d.querySelector('.root-frame').hasAttribute('inert'), false);
    assert.equal(child.hasAttribute('inert'), false);
    assert.equal(refocused, false);
  } finally { a.close(); }
});

test('the icon-only new chat action closes the sidebar and opens its centered form', () => {
  const a = app();
  try {
    const d = a.w.document;
    const button = d.getElementById('new-chat-btn');
    assert.equal(button.getAttribute('aria-label'), 'New chat');
    assert.equal(button.textContent.trim(), '');
    assert.ok(button.querySelector('[data-solar="add-circle-linear"]'));
    a.w.toggleDrawer(true);
    button.focus();
    a.w.openNewChat();
    assert.equal(d.getElementById('drawer').classList.contains('open'), false);
    assert.equal(d.getElementById('new-chat-modal').contains(d.activeElement), true);
    a.w.closeModal('new-chat-modal');
    assert.equal(d.activeElement, d.querySelector('.topbar button[aria-label="Threads"]'));
  } finally { a.close(); }
});

test('control tabs switch in place without changing the focused tab or the dialog shell', () => {
  const a = app();
  try {
    const d = a.w.document;
    a.eval('controlData = {config:{}, features:[], skills:[], plugins:[], mcps:[], archived:[]};');
    a.w.openModal('control-modal');
    const card = d.querySelector('#control-modal .dialog-card');
    const tabs = d.getElementById('cc-tabs');
    const button = d.getElementById('ctab-btn-features');
    button.focus();
    a.w.switchControlTab('features');
    assert.equal(d.activeElement, button);
    assert.equal(d.querySelector('#control-modal .dialog-card'), card);
    assert.equal(d.getElementById('cc-tabs'), tabs);
    assert.equal(button.classList.contains('active'), true);
    assert.equal(tabs.querySelectorAll('.active').length, 1);
    assert.equal(d.querySelector('.seg-slider, .tab-anim-left, .tab-anim-right'), null);
  } finally { a.close(); }
});

test('settings refresh preserves the selected control and scroll position without dismissing the dialog', () => {
  const a = app();
  try {
    const d = a.w.document;
    a.eval('controlData = {config:{}};');
    a.w.openModal('control-modal');
    a.w.renderControlTab();
    const body = d.getElementById('control-modal-body');
    const trigger = d.getElementById('ddbtn-cc_effort');
    trigger.focus();
    body.scrollTop = 115;
    a.w.renderControlTab();
    assert.notEqual(d.activeElement, trigger, 'the refreshed control is a new element');
    assert.equal(d.activeElement.id, 'ddbtn-cc_effort');
    assert.equal(body.scrollTop, 115);
    assert.equal(d.getElementById('control-modal').classList.contains('show'), true);
  } finally { a.close(); }
});

test('desktop controls keep their focus lifecycle when opened over settings repeatedly', () => {
  const a = app();
  try {
    const d = a.w.document;
    a.eval('api = async () => ({});');
    const moduleSource = fs.readFileSync(path.join(__dirname, '../static/desktop-controls.js'), 'utf8');
    a.w.eval(moduleSource);
    a.w.DesktopControls.init(d.body);
    for (let i = 0; i < 2; i++) {
      a.w.openModal('control-modal');
      a.w.DesktopControls.open({ tab: 'chat' });
      const desktop = d.getElementById('desktop-controls-modal');
      assert.equal(desktop.hasAttribute('inert'), false);
      assert.equal(desktop.contains(d.activeElement), true);
      d.dispatchEvent(new a.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      assert.equal(desktop.hidden, true);
      assert.equal(d.getElementById('control-modal').classList.contains('show'), true);
      a.w.closeModal('control-modal');
    }
  } finally { a.close(); }
});

test('keyboard viewport size and offset track the visible area while intentional pinch zoom stays available', () => {
  const a = app();
  try {
    const viewport = { height: 520, width: 430, offsetTop: 68, offsetLeft: 0, scale: 1 };
    Object.defineProperty(a.w, 'visualViewport', { configurable: true, value: viewport });
    const style = a.w.document.documentElement.style;
    a.w.syncAppViewport();
    assert.equal(style.getPropertyValue('--app-height'), '520px');
    assert.equal(style.getPropertyValue('--viewport-top'), '68px');
    viewport.scale = 2;
    viewport.height = 260;
    a.w.syncAppViewport();
    assert.equal(style.getPropertyValue('--app-height'), '520px', 'pinching does not shrink the app layout');
    assert.doesNotMatch(a.w.document.querySelector('meta[name="viewport"]').content, /user-scalable=no|maximum-scale=1/);
    viewport.scale = 1;
    viewport.height = 932;
    viewport.offsetTop = 0;
    a.w.syncAppViewport();
    assert.equal(style.getPropertyValue('--app-height'), '932px');
    assert.equal(style.getPropertyValue('--viewport-top'), '0px');
  } finally { a.close(); }
});

test('dropdown stays within the visible mobile viewport and Escape closes it before the dialog', () => {
  const a = app();
  try {
    const d = a.w.document;
    Object.defineProperty(a.w, 'visualViewport', { configurable: true, value: { height: 420, width: 320, offsetTop: 70, offsetLeft: 0, scale: 1 } });
    a.w.openModal('control-modal');
    const body = d.getElementById('control-modal-body');
    body.innerHTML = a.w.renderCustomDropdown('test-menu', Array.from({ length: 12 }, (_, i) => ({ value: String(i), label: 'Option ' + i })), '0', '', true);
    d.getElementById('ddbtn-test-menu').getBoundingClientRect = () => ({ left: 270, top: 360, bottom: 404, width: 300 });
    a.w.toggleCxDd('test-menu');
    const menu = d.getElementById('cx-dd-portal');
    const left = parseFloat(menu.style.left), top = parseFloat(menu.style.top);
    assert.ok(left >= 12);
    assert.ok(left + parseFloat(menu.style.width) <= 308);
    assert.ok(top >= 82);
    assert.ok(top + parseFloat(menu.style.maxHeight) <= 478);
    d.dispatchEvent(new a.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(menu.classList.contains('show'), false);
    assert.equal(d.getElementById('control-modal').classList.contains('show'), true);
  } finally { a.close(); }
});
