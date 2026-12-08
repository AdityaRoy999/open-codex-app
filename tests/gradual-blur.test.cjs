const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '../static/gradual-blur.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../static/gradual-blur.css'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../static/index.html'), 'utf8');

test('chat has transparent viewport, larger composer radius, and both edge blur bands', () => {
  assert.match(html, /\.chat-viewport\s*\{[^}]*background:\s*transparent/s);
  assert.match(html, /\.chat-scroll\s*\{[^}]*background:\s*transparent/s);
  assert.match(html, /\.composer-dock\s*\{[^}]*background:\s*transparent/s);
  assert.match(html, /\.codex-pill\s*\{[^}]*border-radius:\s*28px/s);
  assert.match(html, /\.codex-pill\s*\{[^}]*border-radius:\s*44px/s);
  assert.match(html, /id="chat-blur-top" class="gradual-blur" data-gradual-blur="top"/);
  assert.match(html, /id="chat-blur-bottom" class="gradual-blur" data-gradual-blur="bottom"/);
  assert.match(html, /static\/gradual-blur\.css/);
  assert.match(html, /static\/gradual-blur\.js/);
  assert.match(css, /\.gradual-blur\s*\{[^}]*pointer-events:\s*none/s);
});

test('GradualBlur layers are non-interactive and auto-hide independently at scroll edges', () => {
  const dom = new JSDOM('<!doctype html><div id="scroller"><div style="height:1000px"></div></div><div id="top"></div><div id="bottom"></div>', {
    url: 'http://localhost', runScripts: 'dangerously', pretendToBeVisual: true
  });
  const { window } = dom;
  const scroller = window.document.getElementById('scroller');
  Object.defineProperties(scroller, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 500 }
  });
  for (const id of ['top', 'bottom']) {
    window.document.getElementById(id).getBoundingClientRect = () => ({ height: 96 });
  }
  vm.runInContext(source, dom.getInternalVMContext());
  const top = window.GradualBlur({ root: window.document.getElementById('top'), position: 'top', layers: 8, autoHide: true, container: scroller });
  const bottom = window.GradualBlur({ root: window.document.getElementById('bottom'), position: 'bottom', layers: 8, autoHide: true, container: scroller });
  try {
    assert.equal(window.document.querySelectorAll('.gradual-blur__layer').length, 16);
    assert.equal(window.document.getElementById('top').style.getPropertyValue('--gradual-blur-reveal'), '0.000');
    assert.equal(window.document.getElementById('bottom').style.getPropertyValue('--gradual-blur-reveal'), '1.000');
    scroller.scrollTop = 40;
    scroller.dispatchEvent(new window.Event('scroll'));
    assert.equal(window.document.getElementById('top').style.getPropertyValue('--gradual-blur-reveal'), '0.417');
    assert.equal(window.document.getElementById('bottom').style.getPropertyValue('--gradual-blur-reveal'), '1.000');
    scroller.scrollTop = 500;
    scroller.dispatchEvent(new window.Event('scroll'));
    assert.equal(window.document.getElementById('bottom').style.getPropertyValue('--gradual-blur-reveal'), '0.000');
  } finally {
    top(); bottom(); dom.window.close();
  }
});
