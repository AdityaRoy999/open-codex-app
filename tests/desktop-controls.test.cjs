const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { test } = require('node:test');

const SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'static', 'desktop-controls.js'),
  'utf8',
);

function loadModule(overrides = {}) {
  const dom = new JSDOM('<!doctype html><body><main id="host"></main></body>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'http://localhost:8787',
  });
  const { window } = dom;
  Object.assign(window, {
    api: async () => ({}),
    CodexRemoteState: { collaborationModes: [] },
    prompt: () => '',
    openModal: () => {},
    closeModal: () => {},
    solarSvg: (name, size, className) =>
      '<svg class="' + className + '" data-name="' + name + '" width="' + size + '"></svg>',
  }, overrides);
  vm.runInContext(SOURCE, dom.getInternalVMContext(), { filename: 'desktop-controls.js' });
  window.DesktopControls.init(window.document.body);
  return { dom, window, document: window.document };
}

function waitForTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('exports the module surface and honors host collaboration mode', () => {
  const { window } = loadModule({ CodexRemoteState: { planMode: 'custom' } });
  assert.equal(typeof window.DesktopControls.init, 'function');
  assert.equal(typeof window.DesktopControls.open, 'function');
  assert.equal(typeof window.DesktopControls.renderRequest, 'function');
  assert.equal(typeof window.DesktopControls.clearRequest, 'function');
  assert.equal(typeof window.DesktopControls.getCollaborationMode, 'function');
  assert.equal(window.CodexDesktopControls, window.DesktopControls);
  assert.equal(window.DesktopControls.getCollaborationMode(), 'custom');
});

test('uses host modal hooks, solar icons, text Close, and focus isolation', () => {
  const calls = [];
  const { window, document } = loadModule({
    openModal: (id) => calls.push(['open', id]),
    closeModal: (id) => calls.push(['close', id]),
  });
  const page = document.querySelector('#host');
  window.DesktopControls.open({ tab: 'chat' });
  const modal = document.querySelector('#desktop-controls-modal');
  assert.deepEqual(calls, [['open', 'desktop-controls-modal']]);
  assert.equal(modal.querySelector('.desktop-controls-close').textContent, 'Close');
  assert.equal(page.getAttribute('aria-hidden'), 'true');
  assert.equal(modal.querySelector('.desktop-controls-icon').tagName, 'svg');
  modal.querySelector('.desktop-controls-close').click();
  assert.deepEqual(calls, [
    ['open', 'desktop-controls-modal'],
    ['close', 'desktop-controls-modal'],
  ]);
  assert.equal(page.getAttribute('aria-hidden'), null);
});

test('escapes request content before rendering', () => {
  const { window, document } = loadModule();
  window.DesktopControls.renderRequest({
    id: 'request-1',
    method: 'item/permissions/requestApproval',
    params: { permissions: { network: { enabled: true } } },
    payload: { text: '<script>alert("xss")</script>' },
  });
  const card = document.querySelector('.desktop-controls-request-card');
  assert.ok(card);
  assert.equal(card.dataset.requestId, 'request-1');
  assert.match(card.innerHTML, /&lt;script&gt;/);
  assert.doesNotMatch(card.innerHTML, /<script>/);
});

test('ignores stale search responses after a tab change', async () => {
  let resolveSearch;
  const requests = [];
  const { window, document } = loadModule({
    api: (url) => {
      requests.push(url);
      if (url === '/api/desktop-controls/search?q=old') {
        return new Promise((resolve) => { resolveSearch = resolve; });
      }
      return Promise.resolve({});
    },
  });
  window.DesktopControls.open({ tab: 'search' });
  const modal = document.querySelector('#desktop-controls-modal');
  const input = modal.querySelector('#desktop-controls-search');
  input.value = 'old';
  modal.querySelector('[data-action="search"]').dispatchEvent(
    new window.Event('submit', { bubbles: true, cancelable: true }),
  );
  assert.ok(requests.includes('/api/desktop-controls/search?q=old'));
  window.DesktopControls.open({ tab: 'chat' });
  resolveSearch([{ title: 'stale' }]);
  await waitForTurn();
  assert.equal(document.querySelector('#desktop-controls-search-results').textContent, '');
});

test('uses exact permission profile, locks duplicates, and preserves the next request', async () => {
  const requests = [];
  let resolveFirst;
  const { window, document } = loadModule({
    api: (url, options) => {
      requests.push({ url, options });
      return new Promise((resolve) => { resolveFirst = resolve; });
    },
  });
  const first = {
    id: 'request-1',
    method: 'item/permissions/requestApproval',
    params: { permissions: { network: { enabled: true } } },
  };
  const second = {
    id: 'request-2',
    method: 'item/permissions/requestApproval',
    params: { permissions: { fileSystem: { read: ['/tmp'] } } },
  };
  window.DesktopControls.renderRequest(first);
  const grant = document.querySelector('[data-request-decision="grant"]');
  grant.click();
  grant.click();
  window.DesktopControls.renderRequest(second);
  resolveFirst({ message: 'done' });
  await waitForTurn();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/approvals/request-1');
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    permissions: first.params.permissions,
    scope: 'turn',
  });
  assert.equal(document.querySelector('.desktop-controls-request-card').dataset.requestId, 'request-2');
});

test('restores normal approval buttons after leaving a permission request', () => {
  const { window, document } = loadModule();
  const approve = document.createElement('button');
  approve.id = 'approval-actions';
  document.body.appendChild(approve);
  window.DesktopControls.renderRequest({
    id: 'request-1',
    method: 'item/permissions/requestApproval',
    params: { permissions: { network: { enabled: true } } },
  });
  assert.equal(approve.hidden, true);
  window.DesktopControls.renderRequest({
    id: 'request-2',
    method: 'item/commandExecution/requestApproval',
    params: {},
  });
  assert.equal(approve.hidden, false);
  assert.equal(approve.disabled, false);
});

test('steers a real subagent id through the server send route', async () => {
  const requests = [];
  const { window, document } = loadModule({
    api: (url, options) => {
      requests.push({ url, options });
      if (url.endsWith('/subagents')) {
        return Promise.resolve({
          subagents: [{ id: 'agent-17', agentPath: '/root/worker', live: true }],
        });
      }
      return Promise.resolve({});
    },
    CodexRemoteState: {
      collaborationModes: [],
      threadId: 'thread-9',
      activeTurnId: 'turn-2',
      activeSubagentId: 'agent-17',
    },
    prompt: () => 'continue with the task',
  });
  window.DesktopControls.open({ tab: 'subagents' });
  const modal = document.querySelector('#desktop-controls-modal');
  modal.querySelector('[data-action="list-subagents"]').click();
  await waitForTurn();
  modal.querySelector('[data-steer-subagent-id]').click();
  await waitForTurn();
  const send = requests.find((item) => item.url === '/api/threads/thread-9/send');
  assert.ok(send);
  assert.deepEqual(JSON.parse(send.options.body), {
    subagentId: 'agent-17',
    id: 'agent-17',
    threadId: 'thread-9',
    activeTurnId: 'turn-2',
    text: 'continue with the task',
    steerOnly: true,
  });
});

test('does not invent collaboration mode in message payload', async () => {
  const requests = [];
  const { window, document } = loadModule({
    api: (url, options) => {
      requests.push({ url, options });
      return Promise.resolve({});
    },
    CodexRemoteState: {
      collaborationModes: [],
      threadId: 'thread-1',
      activeTurnId: 'turn-1',
    },
    prompt: () => 'hello',
  });
  window.DesktopControls.open({ tab: 'chat' });
  document.querySelector('#desktop-controls-message').value = 'hello';
  document.querySelector('[data-action="send-message"]').dispatchEvent(
    new window.Event('submit', { bubbles: true, cancelable: true }),
  );
  await waitForTurn();
  const send = requests.find((item) => item.url === '/api/threads/thread-1/send');
  assert.ok(send);
  const body = JSON.parse(send.options.body);
  assert.equal(body.text, 'hello');
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'collaborationMode'), false);
});

test('loads advertised collaboration modes without inventing a default', async () => {
  const requests = [];
  const { window, document } = loadModule({
    api: (url) => {
      requests.push(url);
      return Promise.resolve({
        collaboration: { modes: [{ mode: 'default' }, { mode: 'plan' }] },
      });
    },
    CodexRemoteState: {},
  });
  window.DesktopControls.open({ tab: 'chat' });
  await waitForTurn();
  const select = document.querySelector('#desktop-controls-mode-select');
  assert.deepEqual(
    Array.from(select.options).map((option) => option.value),
    ['', 'default', 'plan'],
  );
  assert.equal(select.value, '');
  assert.equal(requests[0], '/api/desktop-controls');
});

