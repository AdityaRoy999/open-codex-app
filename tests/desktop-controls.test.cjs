const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'static/desktop-controls.js'), 'utf8');

function createClassList() {
  const values = new Set();
  return {
    add(...names) { names.forEach((name) => values.add(name)); },
    remove(...names) { names.forEach((name) => values.delete(name)); },
    contains(name) { return values.has(name); },
  };
}

function parseMarkup(parent, html) {
  parent.children = [];
  const stack = [parent];
  const tokenPattern = /<\/?([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
  let match;
  while ((match = tokenPattern.exec(html))) {
    if (match[3]) {
      stack[stack.length - 1]._text += match[3];
      continue;
    }
    if (match[0].startsWith('</')) {
      stack.pop();
      continue;
    }
    const element = createElement(match[1]);
    const attributes = match[2] || '';
    const attributePattern = /([a-zA-Z0-9:_-]+)(?:=(["'])(.*?)\2)?/g;
    let attribute;
    while ((attribute = attributePattern.exec(attributes))) {
      element.setAttribute(attribute[1], attribute[3] || '');
    }
    stack[stack.length - 1].appendChild(element);
    if (!/\/\s*>$/.test(match[0]) &&
        !['input', 'br', 'hr', 'img', 'meta'].includes(element.tagName.toLowerCase())) {
      stack.push(element);
    }
  }
}

function matchesSimple(element, selector) {
  if (!element || !selector) return false;
  const withoutNot = selector.replace(/:not\(([^)]+)\)/g, '');
  const notParts = [...selector.matchAll(/:not\(([^)]+)\)/g)].map((match) => match[1]);
  if (notParts.some((part) => matchesSimple(element, part))) return false;
  const tag = withoutNot.match(/^[a-zA-Z0-9-]+/);
  if (tag && element.tagName.toLowerCase() !== tag[0].toLowerCase()) return false;
  const id = withoutNot.match(/#([a-zA-Z0-9_-]+)/);
  if (id && element.id !== id[1]) return false;
  const classes = [...withoutNot.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((match) => match[1]);
  if (classes.some((name) => !element.className.split(/\s+/).includes(name))) return false;
  const attributes = [...withoutNot.matchAll(/\[([^\]=]+)(?:=(["']?)(.*?)\2)?\]/g)];
  if (attributes.some((match) => {
    const name = match[1];
    if (!element.hasAttribute(name)) return true;
    return match[3] !== undefined && element.getAttribute(name) !== match[3];
  })) return false;
  return Boolean(tag || id || classes.length || attributes.length);
}

function matchesSelector(element, selector) {
  const parts = selector.trim().split(/\s+/);
  let current = element;
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (!current || !matchesSimple(current, parts[index])) return false;
    current = current.parentNode;
  }
  return true;
}

function createElement(tagName = 'div') {
  const listeners = new Map();
  const element = {
    tagName: tagName.toUpperCase(),
    nodeName: tagName.toUpperCase(),
    children: [],
    parentNode: null,
    dataset: {},
    attributes: {},
    className: '',
    classList: createClassList(),
    hidden: false,
    disabled: false,
    tabIndex: 0,
    value: '',
    _text: '',
    _innerHTML: '',
    appendChild(child) {
      child.parentNode = element;
      element.children.push(child);
      return child;
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    removeEventListener(type, handler) {
      listeners.set(type, (listeners.get(type) || []).filter((item) => item !== handler));
    },
    dispatchEvent(event) {
      if (!event.target) event.target = element;
      (listeners.get(event.type) || []).slice().forEach((handler) => handler.call(element, event));
      if (event.bubbles !== false && element.parentNode && !event.cancelBubble) element.parentNode.dispatchEvent(event);
      return true;
    },
    focus() { document.activeElement = element; },
    setAttribute(name, value) {
      const stringValue = String(value);
      element.attributes[name] = stringValue;
      if (name === 'id') element.id = stringValue;
      if (name === 'class') element.className = stringValue;
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
        element.dataset[key] = stringValue;
      }
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(element.attributes, name) ? element.attributes[name] : null;
    },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(element.attributes, name); },
    removeAttribute(name) { delete element.attributes[name]; },
    querySelector(selector) { return element.querySelectorAll(selector)[0] || null; },
    querySelectorAll(selector) {
      const result = [];
      const visit = (node) => {
        (node.children || []).forEach((child) => {
          if (selector.split(',').some((part) => matchesSelector(child, part.trim()))) result.push(child);
          visit(child);
        });
      };
      visit(element);
      return result;
    },
    closest(selector) {
      let current = element;
      while (current) {
        if (selector.split(',').some((part) => matchesSelector(current, part.trim()))) return current;
        current = current.parentNode;
      }
      return null;
    },
  };

  Object.defineProperty(element, 'innerHTML', {
    get() { return element._innerHTML; },
    set(value) {
      element._innerHTML = String(value);
      element._text = '';
      parseMarkup(element, element._innerHTML);
    },
  });
  Object.defineProperty(element, 'textContent', {
    get() { return element._text + element.children.map((child) => child.textContent).join(''); },
    set(value) {
      element._text = String(value);
      element.children = [];
      element._innerHTML = String(value);
    },
  });
  return element;
}

function createDocument() {
  const body = createElement('body');
  const listeners = new Map();
  return {
    body,
    activeElement: body,
    createElement,
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    removeEventListener(type, handler) {
      listeners.set(type, (listeners.get(type) || []).filter((item) => item !== handler));
    },
    dispatchEvent(event) {
      (listeners.get(event.type) || []).slice().forEach((handler) => handler.call(this, event));
    },
  };
}

function loadModule(overrides = {}) {
  const document = createDocument();
  const window = {
    document,
    api: {},
    CodexRemoteState: {},
    prompt: () => '',
    openModal: () => {},
    closeModal: () => {},
    solarSvg: () => '<span class="solar-icon" aria-hidden="true"></span>',
    ...overrides,
  };
  global.document = document;
  const context = vm.createContext({
    window,
    document,
    console,
    Promise,
    Set,
    Number,
    JSON,
    String,
    Array,
    setTimeout,
    clearTimeout,
    setImmediate,
  });
  vm.runInContext(SOURCE, context, { filename: 'desktop-controls.js' });
  window.DesktopControls.init(document.body);
  return { window, document };
}

function waitForMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('exports the module surface and honors host collaboration mode', () => {
  const { window } = loadModule({ CodexRemoteState: { planMode: 'custom' } });
  assert.equal(typeof window.DesktopControls.init, 'function');
  assert.equal(typeof window.DesktopControls.open, 'function');
  assert.equal(typeof window.DesktopControls.renderRequest, 'function');
  assert.equal(typeof window.DesktopControls.clearRequest, 'function');
  assert.equal(typeof window.DesktopControls.getCollaborationMode, 'function');
  assert.equal(window.DesktopControls.getCollaborationMode(), 'custom');
});

test('uses host modal hooks, solar icons, text Close, and focus isolation', () => {
  let opened = 0;
  let closed = 0;
  const { window, document } = loadModule({
    openModal: () => { opened += 1; },
    closeModal: () => { closed += 1; },
  });
  const page = createElement('main');
  document.body.appendChild(page);
  window.DesktopControls.open({ tab: 'chat' });
  const modal = document.body.querySelector('#desktop-controls-modal');
  assert.equal(opened, 1);
  assert.equal(modal.querySelector('.desktop-controls-close').textContent, 'Close');
  assert.equal(page.getAttribute('aria-hidden'), 'true');
  assert.equal(modal.querySelector('.solar-icon').tagName, 'SPAN');
  modal.querySelector('.desktop-controls-close').dispatchEvent({ type: 'click' });
  assert.equal(closed, 1);
  assert.equal(page.getAttribute('aria-hidden'), null);
});

test('escapes request content before rendering', () => {
  const { window, document } = loadModule();
  window.DesktopControls.renderRequest({
    id: 'request-1',
    action: 'permission',
    profile: { fileSystem: { read: true } },
    payload: { text: '<script>alert("xss")</script>' },
  });
  const card = document.body.querySelector('.desktop-controls-request-card');
  assert.ok(card);
  assert.match(card.textContent, /&lt;script&gt;/);
  assert.doesNotMatch(card.innerHTML, /<script>/);
});

test('ignores stale search responses after a tab change', async () => {
  let resolveSearch;
  const { window, document } = loadModule({
    api: { search: () => new Promise((resolve) => { resolveSearch = resolve; }) },
  });
  window.DesktopControls.open({ tab: 'search' });
  const modal = document.body.querySelector('#desktop-controls-modal');
  const input = modal.querySelector('#desktop-controls-search');
  input.value = 'old';
  const form = modal.querySelector('[data-action="search"]');
  form.dispatchEvent({ type: 'submit', target: form, preventDefault() {} });
  window.DesktopControls.open({ tab: 'chat' });
  resolveSearch([{ title: 'stale' }]);
  await waitForMicrotasks();
  assert.equal(document.body.querySelector('#desktop-controls-search-results').textContent, '');
});

test('locks duplicate permission resolution and preserves the next request', async () => {
  const calls = [];
  let resolveFirst;
  const { window, document } = loadModule({
    api: {
      resolveRequest: (payload) => {
        calls.push(payload);
        return new Promise((resolve) => { resolveFirst = resolve; });
      },
    },
  });
  const first = { id: 'request-1', action: 'permission', profile: { network: { allowed: true } } };
  const second = { id: 'request-2', action: 'permission', profile: { fileSystem: { read: true } } };
  window.DesktopControls.renderRequest(first);
  const grant = document.body.querySelector('[data-request-decision="grant"]');
  grant.dispatchEvent({ type: 'click', target: grant });
  grant.dispatchEvent({ type: 'click', target: grant });
  window.DesktopControls.renderRequest(second);
  resolveFirst({ message: 'done' });
  await waitForMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].requestId, 'request-1');
  assert.deepEqual(calls[0].profile, first.profile);
  assert.equal(document.body.querySelector('.desktop-controls-request-card').getAttribute('data-request-id'), 'request-2');
});

test('restores normal approval buttons after leaving a permission request', () => {
  const { window, document } = loadModule();
  const approve = createElement('button');
  approve.setAttribute('data-approval-action', 'approve');
  document.body.appendChild(approve);
  window.DesktopControls.renderRequest({ id: 'request-1', action: 'permission', profile: 'network' });
  assert.equal(approve.hidden, true);
  window.DesktopControls.renderRequest({ id: 'request-2', action: 'message' });
  assert.equal(approve.hidden, false);
  assert.equal(approve.disabled, false);
});

test('steers a real subagent id with current session ids', async () => {
  const calls = [];
  const { window, document } = loadModule({
    api: {
      listSubagents: () => [{ id: 'agent-17', name: 'Worker', status: 'running' }],
      steerSubagent: (payload) => { calls.push(payload); return Promise.resolve(); },
    },
    CodexRemoteState: {
      threadId: 'thread-9',
      activeTurnId: 'turn-2',
      activeSubagentId: 'agent-17',
    },
    prompt: () => 'continue with the task',
  });
  window.DesktopControls.open({ tab: 'subagents' });
  const modal = document.body.querySelector('#desktop-controls-modal');
  const listButton = modal.querySelector('[data-action="list-subagents"]');
  listButton.dispatchEvent({ type: 'click', target: listButton });
  await waitForMicrotasks();
  const steer = modal.querySelector('[data-steer-subagent-id]');
  steer.dispatchEvent({ type: 'click', target: steer });
  await waitForMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].subagentId, 'agent-17');
  assert.equal(calls[0].threadId, 'thread-9');
  assert.equal(calls[0].activeTurnId, 'turn-2');
});

test('does not invent collaboration mode in message payload', async () => {
  const calls = [];
  const { window, document } = loadModule({
    api: {
      sendMessage: (payload) => { calls.push(payload); return Promise.resolve(); },
    },
    CodexRemoteState: { threadId: 'thread-1', activeTurnId: 'turn-1' },
    prompt: () => 'hello',
  });
  window.DesktopControls.open({ tab: 'chat' });
  const form = document.body.querySelector('[data-action="send-message"]');
  form.dispatchEvent({ type: 'submit', target: form, preventDefault() {} });
  await waitForMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0], 'collaborationMode'), false);
});


