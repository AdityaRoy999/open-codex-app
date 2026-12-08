const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '../static/index.html'), 'utf8');
const styleText = html.match(/<style>([\s\S]*?)<\/style>/)[1];
const source = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  .replace(/\(async \(\) => \{\s*const ok = await handlePairingOrAuth\(\);[\s\S]*?\}\)\(\);/, '');

function specificity(selector) {
  const withoutStrings = selector.replace(/"[^"]*"|'[^']*'/g, '');
  return [
    (withoutStrings.match(/#[\w-]+/g) || []).length,
    (withoutStrings.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+(?:\([^)]*\))?/g) || []).length,
    (withoutStrings.match(/(?:^|[\s>+~])(?:[a-z][\w-]*|::[\w-]+)/gi) || []).length
  ];
}

function mobileCascadeValue(window, element, property) {
  let winner = null;
  let order = 0;
  function visit(rules, inMobile = false) {
    for (const rule of rules) {
      order++;
      if (rule.cssRules) {
        const mobile = inMobile || /max-width\s*:\s*767px/i.test(rule.conditionText || rule.media?.mediaText || '');
        if (mobile && (!rule.conditionText || window.matchMedia(rule.conditionText).matches)) visit(rule.cssRules, true);
        continue;
      }
      if (rule.parentRule?.conditionText && !window.matchMedia(rule.parentRule.conditionText).matches) continue;
      if (!rule.selectorText || !rule.style) continue;
      for (const selector of rule.selectorText.split(',')) {
        let matches = false;
        try { matches = element.matches(selector.trim()); } catch {}
        if (!matches) continue;
        const value = rule.style.getPropertyValue(property);
        if (!value) continue;
        const next = { value: value.trim(), specificity: specificity(selector), order };
        if (!winner || compareSpecificity(next, winner) >= 0) winner = next;
      }
    }
  }
  visit(window.document.styleSheets[0].cssRules);
  const inline = element.style.getPropertyValue(property);
  return inline ? inline.trim() : winner?.value || '';
}

function compareSpecificity(a, b) {
  for (let i = 0; i < 3; i++) if (a.specificity[i] !== b.specificity[i]) return a.specificity[i] - b.specificity[i];
  return a.order - b.order;
}

function app() {
  const dom = new JSDOM(html.replace(/<script>[\s\S]*?<\/script>/, ''), {
    url: 'http://localhost:8787', runScripts: 'outside-only', pretendToBeVisual: true
  });
  const w = dom.window;
  w.setInterval = () => 0;
  w.matchMedia = () => ({ matches: false });
  const context = dom.getInternalVMContext();
  vm.runInContext(source, context);
  return { w, eval: code => vm.runInContext(code, context), close: () => w.close() };
}

test('mobile Actions menu wins the popover cascade with fixed header-relative viewport anchors', () => {
  const a = app();
  try {
    const { document } = a.w;
    a.w.matchMedia = query => ({ matches: /max-width\s*:\s*767px/.test(query) });
    const menu = document.getElementById('mobile-actions-popover');
    const header = document.querySelector('.topbar');
    assert.equal(menu.closest('.app-shell'), null, 'fixed menu must escape the clipped app shell');
    assert.equal(menu.parentElement, document.body, 'menu should be portaled at the document root');
    header.getBoundingClientRect = () => ({ bottom: 72 });
    a.eval("toggleCodexMenu('mobile-actions-popover')");
    assert.equal(menu.style.getPropertyValue('--header-menu-top'), '78px');
    assert.equal(mobileCascadeValue(a.w, menu, 'position'), 'fixed');
    assert.match(mobileCascadeValue(a.w, menu, 'top'), /var\(--header-menu-top/);
    assert.equal(mobileCascadeValue(a.w, menu, 'bottom'), 'auto');
    assert.equal(mobileCascadeValue(a.w, menu, 'left'), 'auto');
    assert.equal(mobileCascadeValue(a.w, menu, 'right'), '12px');
    assert.ok(Number(mobileCascadeValue(a.w, menu, 'z-index')) > 315, 'menu should stack over the header backdrop');
    assert.match(mobileCascadeValue(a.w, menu, 'width'), /280px/);
  } finally { a.close(); }
});

test('Actions menu opens and closes through toggle and backdrop with synchronized accessible state', () => {
  const a = app();
  try {
    const menu = a.w.document.getElementById('mobile-actions-popover');
    const button = a.w.document.getElementById('mobile-actions-btn');
    const backdrop = a.w.document.getElementById('popover-backdrop');
    a.eval("toggleCodexMenu('mobile-actions-popover')");
    assert.equal(menu.classList.contains('show'), true);
    assert.equal(backdrop.classList.contains('show'), true);
    assert.equal(button.getAttribute('aria-expanded'), 'true');
    assert.equal(button.getAttribute('aria-controls'), menu.id);
    a.eval("toggleCodexMenu('mobile-actions-popover')");
    assert.equal(menu.classList.contains('show'), false);
    assert.equal(backdrop.classList.contains('show'), false);
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    a.eval("toggleCodexMenu('mobile-actions-popover'); closeCodexMenus()");
    assert.equal(menu.classList.contains('show'), false);
    assert.equal(button.getAttribute('aria-expanded'), 'false');
  } finally { a.close(); }
});

test('mobile menu backdrop intercepts taps outside the menu, including the composer', () => {
  const a = app();
  try {
    const menu = a.w.document.getElementById('mobile-actions-popover');
    const backdrop = a.w.document.getElementById('popover-backdrop');
    const composer = a.w.document.querySelector('.composer-dock');
    a.eval("toggleCodexMenu('mobile-actions-popover')");
    const backdropZ = Number(mobileCascadeValue(a.w, backdrop, 'z-index'));
    const composerZ = Number(mobileCascadeValue(a.w, composer, 'z-index'));
    const menuZ = Number(mobileCascadeValue(a.w, menu, 'z-index'));
    assert.ok(backdropZ > composerZ, 'backdrop should intercept taps that would otherwise activate the composer underneath');
    assert.ok(menuZ > backdropZ, 'menu must remain clickable above its backdrop');
    a.eval("closeCodexMenus(); toggleCodexMenu('plus-popover')");
    assert.ok(Number(mobileCascadeValue(a.w, backdrop, 'z-index')) < composerZ, 'composer popovers remain above their backdrop within their stacking context');
  } finally { a.close(); }
});

test('Escape dismisses Actions menu without relying on the composer or slash-command state', () => {
  const a = app();
  try {
    const menu = a.w.document.getElementById('mobile-actions-popover');
    const button = a.w.document.getElementById('mobile-actions-btn');
    a.eval("toggleCodexMenu('mobile-actions-popover')");
    a.w.document.dispatchEvent(new a.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(menu.classList.contains('show'), false);
    assert.equal(button.getAttribute('aria-expanded'), 'false');
  } finally { a.close(); }
});

test('spring disclosure measures only the target and does not run a per-frame JS layout loop', () => {
  const toggle = source.match(/function smoothToggleEl\([\s\S]*?(?=\n\s*function toggleRow\()/)?.[0];
  assert.ok(toggle, 'accordion toggle implementation should be present');
  assert.doesNotMatch(toggle, /scrollHeight|offsetHeight|requestAnimationFrame|setInterval/);
  assert.equal((toggle.match(/getBoundingClientRect/g)||[]).length,2);
  assert.match(toggle, /body\.animate\(frames/);
  assert.match(toggle, /springProgress/);
  assert.match(toggle, /body\._accAnim !== animation/);
});

test('mobile Actions rows retain a 44px touch target', () => {
  assert.match(styleText, /@media\s*\(max-width:\s*767px\)[\s\S]*?\.mobile-actions-popover\s+\.pop-item\s*\{[^}]*min-height:\s*44px/s);
});
