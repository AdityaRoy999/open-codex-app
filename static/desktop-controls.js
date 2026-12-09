(function desktopControlsModule(global) {
  'use strict';

  var IDS = {
    modal: 'desktop-controls-modal',
    searchInput: 'desktop-controls-search',
    searchResults: 'desktop-controls-search-results',
    subagents: 'desktop-controls-subagents',
    requestSlot: 'desktop-controls-request-slot',
    feedback: 'desktop-controls-feedback',
    contextOutput: 'desktop-controls-context-output',
    messageInput: 'desktop-controls-message',
    steerInput: 'desktop-controls-steer-message'
  };

  var TABS = ['chat', 'search', 'context', 'subagents'];
  var state = {
    root: null,
    modal: null,
    activeTab: 'chat',
    viewToken: 0,
    priorFocus: null,
    priorInert: null,
    inerted: [],
    request: null,
    resolvingRequests: new Set(),
    approvalButtons: [],
    approvalButtonsLocked: false,
    selectedMode: undefined,
    availableModes: null,
    initialized: false
  };

  function getDocument() {
    return global.document || (typeof document !== 'undefined' ? document : null);
  }

  function getApi() {
    return global.api;
  }

  function getRemoteState() {
    return global.CodexRemoteState || {};
  }

  function toText(value) {
    return value === undefined || value === null ? '' : String(value);
  }

  function escapeHtml(value) {
    return toText(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function icon(name) {
    if (typeof global.solarSvg !== 'function') return '';
    try {
      return global.solarSvg(name, 16, 'desktop-controls-icon');
    } catch (error) {
      return '';
    }
  }

  function readId(value) {
    if (!value || typeof value !== 'object') return null;
    return toText(
      value.id ||
      value.requestId ||
      value.request_id ||
      value.threadId ||
      value.thread_id ||
      value.turnId ||
      value.turn_id ||
      value.subagentId ||
      value.subagent_id ||
      value.runId ||
      value.run_id
    ) || null;
  }

  function getThreadId() {
    var remote = getRemoteState();
    return toText(remote.threadId || (state.modal && state.modal.dataset.threadId)) || null;
  }

  function getActiveTurnId() {
    var remote = getRemoteState();
    return toText(remote.activeTurnId || (state.modal && state.modal.dataset.activeTurnId)) || null;
  }

  function getCollaborationMode() {
    var remote = getRemoteState();
    if (typeof remote.planMode === 'boolean') {
      return remote.planMode ? 'plan' : state.selectedMode;
    }
    if (remote.planMode !== undefined && remote.planMode !== null && remote.planMode !== '') {
      return remote.planMode;
    }
    return state.selectedMode;
  }

  function setCollaborationMode(value) {
    var normalized = toText(value).trim();
    if (!normalized) return getCollaborationMode();
    state.selectedMode = normalized;
    var remote = getRemoteState();
    if (typeof remote.setCollaborationMode === 'function') {
      remote.setCollaborationMode.call(remote, normalized);
    }
    return normalized;
  }

  function getHook(names) {
    var api = getApi();
    for (var i = 0; i < names.length; i += 1) {
      if (api && typeof api[names[i]] === 'function') return api[names[i]].bind(api);
      if (typeof global[names[i]] === 'function') return global[names[i]].bind(global);
    }
    return null;
  }

  function apiPathFor(action, payload) {
    var threadId = encodeURIComponent(toText(payload && payload.threadId));
    if (action === 'capabilities') return '/api/desktop-controls';
    if (action === 'search') {
      return '/api/desktop-controls/search?q=' +
        encodeURIComponent(toText(payload && payload.query));
    }
    if (action === 'context') {
      return '/api/threads/' + threadId + '/desktop-context';
    }
    if (action === 'subagents') {
      return '/api/threads/' + threadId + '/subagents';
    }
    if (action === 'send' || action === 'steer') {
      return '/api/threads/' + threadId + '/send';
    }
    if (action === 'resolve') {
      return '/api/approvals/' +
        encodeURIComponent(toText(payload && (payload.requestId || payload.id)));
    }
    return null;
  }

  function inferRouteAction(names) {
    var joined = names.join('|');
    if (/search|find/.test(joined)) return 'search';
    if (/Context/.test(joined)) return 'context';
    if (/Subagents|Agents/.test(joined)) return 'subagents';
    if (/steerSubagent|sendSubagent/.test(joined)) return 'steer';
    if (/sendMessage|postMessage/.test(joined)) return 'send';
    if (/resolve|respondToRequest|handleRequest/.test(joined)) return 'resolve';
    return null;
  }

  function invokeHook(names, args, routeAction) {
    var api = getApi();
    var action = routeAction || inferRouteAction(names);
    var routeFirst = typeof api === 'function' && Boolean(action);
    var hook = routeFirst ? null : getHook(names);
    if (hook) {
      try {
        return Promise.resolve(hook.apply(null, args || []));
      } catch (error) {
        return Promise.reject(error);
      }
    }

    if (typeof api !== 'function' || !action) {
      return Promise.reject(new Error('The requested host action is unavailable.'));
    }

    var payload = action === 'search' ? ((args && args[1]) || {}) : ((args && args[0]) || {});
    var requestPayload = payload;
    var options;

    if (action === 'send' || action === 'steer') {
      requestPayload = Object.assign({}, payload, {
        text: payload.message || payload.text || ''
      });
      delete requestPayload.message;
      if (action === 'steer') requestPayload.steerOnly = true;
      options = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestPayload)
      };
    } else if (action === 'resolve') {
      var requested = payload.profile ||
        payload.permissionProfile ||
        (payload.request && payload.request.params &&
          payload.request.params.permissions);
      requestPayload = requested
        ? {
            permissions: payload.decision === 'grant' ? requested : {},
            scope: 'turn'
          }
        : {
            decision: payload.decision === 'dismiss'
              ? 'decline'
              : payload.decision === 'resolve'
                ? 'accept'
                : payload.decision
          };
      options = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestPayload)
      };
    }

    try {
      return Promise.resolve(api(apiPathFor(action, payload), options));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function formatError(error) {
    return toText(error && (error.message || error.error || error.reason)) ||
      'The request could not be completed.';
  }

  function requestKey(request) {
    if (!request) return null;
    if (request.id) return String(request.id);
    try {
      return JSON.stringify(request.raw || request);
    } catch (error) {
      return String(request.action || 'request');
    }
  }

  function normalizeRequest(input) {
    if (!input || typeof input !== 'object') return null;
    var source = input.request && typeof input.request === 'object' ? input.request : input;
    var params = source.params && typeof source.params === 'object' ? source.params : {};
    var payload = source.payload && typeof source.payload === 'object'
      ? source.payload
      : (Object.keys(params).length ? params : source);
    var profile = source.profile ||
      source.permissionProfile ||
      source.permission_profile ||
      source.permissions ||
      params.permissions ||
      params.profile ||
      null;
    return {
      id: readId(source) || toText(input.requestId || input.request_id || input.id) || null,
      action: toText(source.action || source.type || source.kind || source.method || 'request').toLowerCase(),
      profile: profile,
      payload: payload,
      raw: input
    };
  }

  function isPermissionRequest(request) {
    return Boolean(request && (
      request.profile ||
      /permission/.test(request.action)
    ));
  }

  function profileMarkup(profile) {
    if (!profile) return '';
    var label = typeof profile === 'string' ? profile : [
      profile.network ? 'network' : '',
      profile.fileSystem || profile.filesystem ? 'filesystem' : '',
      profile.process ? 'process' : '',
      profile.scope || ''
    ].filter(Boolean).join(', ');
    var serialized = typeof profile === 'string' ? profile : JSON.stringify(profile, null, 2);
    return [
      '<div class="desktop-controls-profile">',
      '<strong>Requested permissions</strong>',
      '<span>', escapeHtml(label || 'Exact permission profile'), '</span>',
      '<pre>', escapeHtml(serialized), '</pre>',
      '</div>'
    ].join('');
  }

  function query(selector, root) {
    var node = root || state.modal || state.root;
    return node && typeof node.querySelector === 'function' ? node.querySelector(selector) : null;
  }

  function queryAll(selector, root) {
    var node = root || state.modal || state.root;
    if (!node || typeof node.querySelectorAll !== 'function') return [];
    return Array.prototype.slice.call(node.querySelectorAll(selector));
  }

  function isModalOpen() {
    return Boolean(state.modal && !state.modal.hidden);
  }

  function focusableElements(modal) {
    return queryAll('button, [href], input, select, textarea, [tabindex]', modal).filter(function(element) {
      return !element.hidden &&
        !element.closest('[hidden], [inert]') &&
        !element.disabled &&
        element.getAttribute('aria-hidden') !== 'true' &&
        toText(element.getAttribute('tabindex')) !== '-1';
    });
  }

  function trapFocus(event) {
    if (!state.modal || event.key !== 'Tab') return;
    var elements = focusableElements(state.modal);
    if (!elements.length) {
      event.preventDefault();
      state.modal.focus({ preventScroll: true });
      return;
    }
    var documentObject = getDocument();
    var first = elements[0];
    var last = elements[elements.length - 1];
    if (event.shiftKey && documentObject.activeElement === first) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!event.shiftKey && documentObject.activeElement === last) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  }

  function rememberInertSiblings(modal) {
    var documentObject = getDocument();
    if (!documentObject || !documentObject.body) return;
    state.inerted = [];
    Array.prototype.slice.call(documentObject.body.children || []).forEach(function(sibling) {
      if (sibling === modal) return;
      state.inerted.push({
        element: sibling,
        ariaHidden: sibling.getAttribute('aria-hidden'),
        inertAttribute: sibling.getAttribute('inert'),
        hadInert: 'inert' in sibling ? Boolean(sibling.inert) : null
      });
      sibling.setAttribute('aria-hidden', 'true');
      sibling.setAttribute('inert', '');
      if ('inert' in sibling) sibling.inert = true;
    });
  }

  function restoreInertSiblings() {
    state.inerted.forEach(function(item) {
      if (item.ariaHidden === null || item.ariaHidden === undefined) {
        item.element.removeAttribute('aria-hidden');
      } else {
        item.element.setAttribute('aria-hidden', item.ariaHidden);
      }
      if ('inert' in item.element && item.hadInert !== null) {
        item.element.inert = item.hadInert;
      }
      if (item.inertAttribute === null) item.element.removeAttribute('inert');
      else item.element.setAttribute('inert', item.inertAttribute);
    });
    state.inerted = [];
  }

  function hostOpenModal(modal, options) {
    if (typeof global.openModal !== 'function') return;
    try {
      global.openModal(IDS.modal);
    } catch (error) {
      // The host hook is optional; the module keeps its dialog accessible.
    }
  }

  function hostCloseModal(modal) {
    if (typeof global.closeModal !== 'function') return;
    try {
      global.closeModal(IDS.modal);
    } catch (error) {
      // The module still restores its own modal state.
    }
  }

  function createModal() {
    var documentObject = getDocument();
    var modal = documentObject.createElement('div');
    modal.id = IDS.modal;
    modal.className = 'dialog-backdrop desktop-controls-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-hidden', 'true');
    modal.tabIndex = -1;
    modal.hidden = true;
    modal.innerHTML = [
      '<div class="modal-backdrop desktop-controls-backdrop" data-modal-close="true"></div>',
      '<div class="dialog-card desktop-controls-dialog" role="document">',
      '<header class="desktop-controls-dialog-header">',
      '<div><p class="desktop-controls-eyebrow">Desktop controls</p>',
      '<h2 class="desktop-controls-title"></h2></div>',
      '<button type="button" class="desktop-controls-close" data-modal-close="true" aria-label="Close">Close</button>',
      '</header>',
      '<div class="desktop-controls-dialog-body"></div>',
      '</div>'
    ].join('');
    return modal;
  }

  function setModalIsolation(modal) {
    var documentObject = getDocument();
    if (documentObject && documentObject.body && documentObject.body.classList) {
      documentObject.body.classList.add('modal-open');
    }
    rememberInertSiblings(modal);
  }

  function clearModalIsolation() {
    var documentObject = getDocument();
    if (documentObject && documentObject.body && documentObject.body.classList) {
      documentObject.body.classList.remove('modal-open');
    }
    restoreInertSiblings();
  }

  function closeControlsModal() {
    if (!state.modal) return;
    state.viewToken += 1;
    hostCloseModal(state.modal);
    state.modal.hidden = true;
    state.modal.setAttribute('aria-hidden', 'true');
    clearModalIsolation();
    if (state.priorInert !== null) state.modal.setAttribute('inert', state.priorInert);
    state.priorInert = null;
    if (state.priorFocus && typeof state.priorFocus.focus === 'function') {
      var editable = state.priorFocus.matches('input, textarea, select, [contenteditable="true"]');
      var coarsePointer = global.matchMedia && global.matchMedia('(pointer: coarse)').matches;
      if (!editable || !coarsePointer) state.priorFocus.focus({ preventScroll: true });
    }
    state.priorFocus = null;
  }

  function openControlsModal(options) {
    var documentObject = getDocument();
    if (!documentObject || !documentObject.body) {
      throw new Error('Desktop controls requires a document body.');
    }
    var settings = options || {};
    if (!state.modal) {
      state.modal = createModal();
      (state.root || documentObject.body).appendChild(state.modal);
    }
    if (!isModalOpen()) {
      state.priorFocus = documentObject.activeElement;
      state.priorInert = state.modal.getAttribute('inert');
      state.modal.removeAttribute('inert');
      setModalIsolation(state.modal);
    }
    state.viewToken += 1;
    if (TABS.indexOf(settings.tab) >= 0) state.activeTab = settings.tab;
    var title = settings.title || 'Desktop controls';
    query('.desktop-controls-title', state.modal).textContent = title;
    query('.desktop-controls-dialog-body', state.modal).innerHTML = renderBody();
    state.modal.hidden = false;
    state.modal.setAttribute('aria-hidden', 'false');
    state.modal.dataset.title = title;
    bindModalEvents();
    queryAll('form', state.modal).forEach(function(form) {
      form.addEventListener('submit', function(event) {
        if (event.__desktopControlsHandled) return;
        event.__desktopControlsHandled = true;
        event.preventDefault();
        if (form.dataset.action === 'search') runSearch();
        else if (form.dataset.action === 'send-message') sendMessage();
        else if (form.dataset.action === 'steer-subagent') steerSubagent(getRemoteState().activeSubagentId || getRemoteState().subagentId);
      });
    });
    renderTabs();
    renderModeSelect();
    renderRequestCard();
    hostOpenModal(state.modal, settings);
    loadCapabilities();
    var first = focusableElements(state.modal)[0];
    if (first) first.focus({ preventScroll: true });
    else state.modal.focus({ preventScroll: true });
    return state.modal;
  }

  function renderTabs() {
    queryAll('[data-desktop-tab]', state.modal).forEach(function(button) {
      var selected = button.dataset.desktopTab === state.activeTab;
      button.setAttribute('aria-selected', selected ? 'true' : 'false');
      button.tabIndex = selected ? 0 : -1;
    });
    queryAll('[data-desktop-panel]', state.modal).forEach(function(panel) {
      panel.hidden = panel.dataset.desktopPanel !== state.activeTab;
    });
  }

  function availableModes() {
    var remote = getRemoteState();
    var configured = remote.collaborationModes || remote.availableModes || state.availableModes;
    var modes = Array.isArray(configured)
      ? configured.map(function(mode) {
          return mode && typeof mode === 'object' ? mode.mode : mode;
        })
      : [];
    var current = getCollaborationMode();
    if (current && modes.indexOf(current) < 0) modes.unshift(current);
    return modes.filter(function(mode) { return toText(mode).trim(); });
  }

  function renderModeSelect() {
    var select = query('#desktop-controls-mode-select', state.modal);
    if (!select) return;
    var current = getCollaborationMode();
    select.innerHTML = [
      '<option value="">Host mode</option>',
      availableModes().map(function(mode) {
        var value = toText(mode);
        return '<option value="' + escapeHtml(value) + '">' + escapeHtml(value) + '</option>';
      }).join('')
    ].join('');
    select.value = current ? toText(current) : '';
  }

  async function loadCapabilities() {
    var remote = getRemoteState();
    if (remote.collaborationModes || remote.availableModes || typeof getApi() !== 'function') {
      return;
    }
    var token = state.viewToken;
    try {
      var result = await invokeHook([], [{}], 'capabilities');
      var modes = result && result.collaboration && result.collaboration.modes;
      if (!isCurrentView(token) || !Array.isArray(modes)) {
        return;
      }
      state.availableModes = modes.map(function(item) {
        return item && typeof item === 'object' ? item.mode : item;
      }).filter(Boolean);
      renderModeSelect();
    } catch (error) {
      // Capability discovery is optional.
    }
  }
  function renderBody() {
    return [
      '<nav class="desktop-controls-tabs" role="tablist" aria-label="Desktop controls">',
      TABS.map(function(tab) {
        return '<button type="button" role="tab" data-desktop-tab="' + tab +
          '" aria-controls="desktop-controls-panel-' + tab + '">' +
          tab.charAt(0).toUpperCase() + tab.slice(1) + '</button>';
      }).join(''),
      '</nav>',
      '<section id="desktop-controls-panel-chat" role="tabpanel" data-desktop-panel="chat" tabindex="0">',
      '<div class="desktop-controls-mode">',
      '<label for="desktop-controls-mode-select">Collaboration mode</label>',
      '<select id="desktop-controls-mode-select"></select>',
      '</div>',
      '<form class="desktop-controls-message-form" data-action="send-message">',
      '<label for="desktop-controls-message">Message the active thread</label>',
      '<div class="desktop-controls-input-row">',
      '<textarea id="desktop-controls-message" rows="3"></textarea>',
      '<button type="submit">', icon('forward', 'Send'), 'Send</button>',
      '</div>',
      '</form>',
      '<div class="desktop-controls-chat-actions">',
      '<button type="button" data-action="open-thread">', icon('chat', 'Chat'), 'Open thread</button>',
      '</div>',
      '<div id="', IDS.requestSlot, '" data-request-slot></div>',
      '<div id="', IDS.feedback, '" class="desktop-controls-feedback" role="status" aria-live="polite" hidden></div>',
      '</section>',
      '<section id="desktop-controls-panel-search" role="tabpanel" data-desktop-panel="search" tabindex="0">',
      '<form class="desktop-controls-search-form" data-action="search">',
      '<label for="', IDS.searchInput, '">Search threads and context</label>',
      '<div class="desktop-controls-input-row">',
      '<input id="', IDS.searchInput, '" type="search" autocomplete="off">',
      '<button type="submit">Search</button>',
      '</div>',
      '</form>',
      '<div id="', IDS.searchResults, '" class="desktop-controls-search-results" aria-live="polite"></div>',
      '</section>',
      '<section id="desktop-controls-panel-context" role="tabpanel" data-desktop-panel="context" tabindex="0">',
      '<div class="desktop-controls-context-actions">',
      '<button type="button" data-action="refresh-context">Refresh context</button>',
      '</div>',
      '<pre id="', IDS.contextOutput, '" class="desktop-controls-context" aria-live="polite"></pre>',
      '</section>',
      '<section id="desktop-controls-panel-subagents" role="tabpanel" data-desktop-panel="subagents" tabindex="0">',
      '<div class="desktop-controls-subagent-actions">',
      '<button type="button" data-action="list-subagents">List subagents</button>',
      '</div>',
      '<form class="desktop-controls-steer-form" data-action="steer-subagent">',
      '<label for="', IDS.steerInput, '">Message the selected subagent</label>',
      '<div class="desktop-controls-input-row">',
      '<input id="', IDS.steerInput, '" type="text" autocomplete="off">',
      '<button type="submit">Steer selected</button>',
      '</div>',
      '</form>',
      '<div id="', IDS.subagents, '" class="desktop-controls-subagents" aria-live="polite"></div>',
      '</section>'
    ].join('');
  }

  function setFeedback(message, tone) {
    var feedback = query('#' + IDS.feedback, state.modal);
    if (!feedback) return;
    feedback.textContent = toText(message);
    feedback.dataset.tone = tone || 'info';
    feedback.hidden = !message;
  }

  function bindModalEvents() {
    if (!state.modal || state.modal.dataset.bound === 'true') return;
    state.modal.dataset.bound = 'true';
    state.modal.addEventListener('click', function(event) {
      var target = event.target;
      var close = target && target.closest ? target.closest('[data-modal-close]') : null;
      if (close) {
        closeControlsModal();
        return;
      }
      var tabButton = target && target.closest ? target.closest('[data-desktop-tab]') : null;
      if (tabButton) {
        switchTab(tabButton.dataset.desktopTab);
        return;
      }
      var actionButton = target && target.closest ? target.closest('[data-action]') : null;
      if (actionButton && actionButton.dataset.action !== 'search' &&
          actionButton.dataset.action !== 'send-message' &&
          actionButton.dataset.action !== 'steer-subagent') {
        handleAction(actionButton.dataset.action);
        return;
      }
      var decisionButton = target && target.closest ? target.closest('[data-request-decision]') : null;
      if (decisionButton) {
        resolveRequest(decisionButton.dataset.requestDecision);
        return;
      }
      var resultButton = target && target.closest ? target.closest('[data-search-result-index]') : null;
      if (resultButton) {
        openSearchResult(Number(resultButton.dataset.searchResultIndex));
        return;
      }
      var steerButton = target && target.closest ? target.closest('[data-steer-subagent-id]') : null;
      if (steerButton) steerSubagent(steerButton.dataset.steerSubagentId);
    });
    state.modal.addEventListener('change', function(event) {
      if (event.target && event.target.id === 'desktop-controls-mode-select' && event.target.value) {
        setCollaborationMode(event.target.value);
      }
    });
    state.modal.addEventListener('submit', function(event) {
      if (event.__desktopControlsHandled) return;
      event.__desktopControlsHandled = true;
      var form = event.target;
      if (!form || !form.dataset) return;
      if (form.dataset.action === 'search') {
        event.preventDefault();
        runSearch();
      } else if (form.dataset.action === 'send-message') {
        event.preventDefault();
        sendMessage();
      } else if (form.dataset.action === 'steer-subagent') {
        event.preventDefault();
        steerSubagent(getRemoteState().activeSubagentId || getRemoteState().subagentId);
      }
    });
  }

  function switchTab(tab) {
    if (TABS.indexOf(tab) < 0) return;
    state.activeTab = tab;
    state.viewToken += 1;
    renderTabs();
    if (tab === 'context') refreshContext();
    else if (tab === 'subagents') listSubagents();
  }

  function isCurrentView(token) {
    return token === state.viewToken && isModalOpen();
  }

  function normalizeSearchResults(value) {
    var candidates = Array.isArray(value)
      ? value
      : value && (value.results || value.items || value.matches || value.data || value.searchResults);
    if (!Array.isArray(candidates)) return [];
    return candidates.filter(function(item) {
      return item && typeof item === 'object' && !Array.isArray(item);
    }).map(function(item) {
      return {
        id: readId(item),
        title: toText(item.title || item.name || item.label || item.path || item.url),
        snippet: toText(item.snippet || item.excerpt || item.description || item.text),
        url: toText(item.url || item.href || item.path)
      };
    }).filter(function(item) {
      return Boolean(item.id || item.title || item.snippet || item.url);
    });
  }

  function renderSearchResults(results) {
    var region = query('#' + IDS.searchResults, state.modal);
    if (!region) return;
    if (!results.length) {
      region.innerHTML = '<p class="desktop-controls-muted">No results.</p>';
      return;
    }
    region.innerHTML = results.map(function(result, index) {
      return [
        '<button type="button" class="desktop-controls-result" data-search-result-index="', index, '">',
        '<strong>', escapeHtml(result.title || result.id || 'Result'), '</strong>',
        result.snippet ? '<span>' + escapeHtml(result.snippet) + '</span>' : '',
        '</button>'
      ].join('');
    }).join('');
    results.forEach(function(result, index) {
      var button = query('[data-search-result-index="' + index + '"]', region);
      if (button) button.dataset.searchResultValue = result.url || result.id || result.title;
    });
  }

  function openSearchResult(index) {
    var region = query('#' + IDS.searchResults, state.modal);
    var button = region && query('[data-search-result-index="' + index + '"]', region);
    var open = getHook(['openSearchResult', 'openDocument', 'openFile', 'openThread']);
    if (open && button && button.dataset.searchResultValue) {
      open(button.dataset.searchResultValue);
    }
  }

  async function runSearch() {
    var input = query('#' + IDS.searchInput, state.modal);
    var value = toText(input && input.value).trim();
    if (!value) {
      setFeedback('Enter a search term.', 'error');
      if (input) input.focus({ preventScroll: true });
      return;
    }
    var token = state.viewToken;
    setFeedback('Searching…', 'info');
    try {
      var result = await invokeHook(
        ['search', 'searchThreads', 'searchContext', 'find'],
        [value, {
          query: value,
          threadId: getThreadId(),
          activeTurnId: getActiveTurnId()
        }],
        'search'
      );
      if (!isCurrentView(token)) return;
      var normalized = normalizeSearchResults(result);
      renderSearchResults(normalized);
      setFeedback(normalized.length + ' result' + (normalized.length === 1 ? '' : 's') + '.', 'info');
    } catch (error) {
      if (isCurrentView(token)) setFeedback(formatError(error), 'error');
    }
  }

  function renderContextValue(value) {
    var output = query('#' + IDS.contextOutput, state.modal);
    if (!output) return;
    try {
      output.textContent = JSON.stringify(value, null, 2);
    } catch (error) {
      output.textContent = toText(value);
    }
  }

  async function refreshContext() {
    var token = state.viewToken;
    renderContextValue({
      threadId: getThreadId(),
      activeTurnId: getActiveTurnId(),
      collaborationMode: getCollaborationMode()
    });
    try {
      var result = await invokeHook(
        ['getContext', 'getThreadContext', 'readContext'],
        [{ threadId: getThreadId(), activeTurnId: getActiveTurnId() }],
        'context'
      );
      if (isCurrentView(token)) renderContextValue(result);
    } catch (error) {
      if (isCurrentView(token)) setFeedback(formatError(error), 'error');
    }
  }

  function normalizeSubagents(value) {
    var candidates = Array.isArray(value)
      ? value
      : value && (value.subagents || value.agents || value.items || value.results);
    if (!Array.isArray(candidates)) return [];
    return candidates.filter(function(item) {
      return item && typeof item === 'object' && !Array.isArray(item);
    }).map(function(item) {
      return {
        id: readId(item),
        name: toText(item.name || item.title || item.label || readId(item) || 'Subagent'),
        status: toText(item.status || item.state || 'unknown'),
        task: toText(item.task || item.prompt || item.description)
      };
    }).filter(function(item) {
      return Boolean(item.id || item.name);
    });
  }

  function renderSubagents(items) {
    var region = query('#' + IDS.subagents, state.modal);
    if (!region) return;
    if (!items.length) {
      region.innerHTML = '<p class="desktop-controls-muted">No subagents found.</p>';
      return;
    }
    region.innerHTML = items.map(function(item) {
      return [
        '<article class="desktop-controls-subagent">',
        '<div><strong>', escapeHtml(item.name), '</strong>',
        '<span>', escapeHtml(item.status), '</span></div>',
        item.task ? '<p>' + escapeHtml(item.task) + '</p>' : '',
        item.id ? '<button type="button" data-steer-subagent-id="' + escapeHtml(item.id) + '">Steer</button>' : '',
        '</article>'
      ].join('');
    }).join('');
  }

  async function listSubagents() {
    var token = state.viewToken;
    try {
      var result = await invokeHook(
        ['listSubagents', 'getSubagents', 'listAgents'],
        [{ threadId: getThreadId(), activeTurnId: getActiveTurnId() }],
        'subagents'
      );
      if (!isCurrentView(token)) return;
      var items = normalizeSubagents(result);
      renderSubagents(items);
      setFeedback(items.length + ' subagent' + (items.length === 1 ? '' : 's') + '.', 'info');
    } catch (error) {
      if (isCurrentView(token)) setFeedback(formatError(error), 'error');
    }
  }

  async function steerSubagent(subagentId) {
    var id = toText(subagentId).trim();
    if (!id) {
      setFeedback('Select a subagent with a real id.', 'error');
      return;
    }
    var input = query('#' + IDS.steerInput, state.modal);
    var message = toText(input && input.value).trim();
    if (!message && typeof global.prompt === 'function') {
      message = toText(global.prompt('Message for the subagent')).trim();
    }
    if (!message) {
      setFeedback('Enter a message for the subagent.', 'error');
      return;
    }
    try {
      await invokeHook(
        ['steerSubagent', 'sendSubagentMessage', 'sendMessageToSubagent'],
        [{
          subagentId: id,
          id: id,
          threadId: getThreadId(),
          activeTurnId: getActiveTurnId(),
          message: message
        }],
        'steer'
      );
      if (input) input.value = '';
      setFeedback('Subagent message sent.', 'success');
    } catch (error) {
      setFeedback(formatError(error), 'error');
    }
  }

  function openThread() {
    var threadId = getThreadId();
    if (!threadId) {
      setFeedback('No active thread is available.', 'error');
      return;
    }
    var open = typeof global.openThread === 'function'
      ? global.openThread.bind(global)
      : getHook(['openThread', 'openChat']);
    if (!open) {
      setFeedback('Opening the active thread is unavailable in this host.', 'error');
      return;
    }
    open(threadId);
  }

  async function sendMessage() {
    var input = query('#' + IDS.messageInput, state.modal);
    var message = toText(input && input.value).trim();
    if (!message && typeof global.prompt === 'function') {
      message = toText(global.prompt('Message for the active thread')).trim();
    }
    if (!message) {
      setFeedback('Enter a message.', 'error');
      return;
    }
    var payload = {
      threadId: getThreadId(),
      activeTurnId: getActiveTurnId(),
      message: message
    };
    var mode = getCollaborationMode();
    if (mode !== undefined && mode !== null && mode !== '') payload.collaborationMode = mode;
    try {
      await invokeHook(['sendThreadMessage'], [payload], 'send');
      if (input) input.value = '';
      setFeedback('Message sent.', 'success');
    } catch (error) {
      setFeedback(formatError(error), 'error');
    }
  }

  function setBusy(buttons, busy) {
    buttons.forEach(function(button) {
      button.disabled = Boolean(busy);
      button.setAttribute('aria-busy', busy ? 'true' : 'false');
    });
  }

  function restoreApprovalButtons() {
    state.approvalButtons.forEach(function(item) {
      item.element.hidden = item.hidden;
      item.element.disabled = item.disabled;
      if (item.ariaDisabled === null || item.ariaDisabled === undefined) {
        item.element.removeAttribute('aria-disabled');
      } else {
        item.element.setAttribute('aria-disabled', item.ariaDisabled);
      }
    });
    state.approvalButtons = [];
    state.approvalButtonsLocked = false;
  }

  function lockApprovalButtons() {
    if (state.approvalButtonsLocked) return;
    var selectors = [
      '[data-approval-action]',
      '[data-action="approve"]',
      '[data-action="deny"]',
      '[data-action="reject"]',
      '[data-permission-approval]',
      '#approval-actions'
    ].join(',');
    state.approvalButtons = queryAll(selectors, state.root || getDocument().body).map(function(button) {
      return {
        element: button,
        hidden: Boolean(button.hidden),
        disabled: Boolean(button.disabled),
        ariaDisabled: button.getAttribute('aria-disabled')
      };
    });
    state.approvalButtons.forEach(function(item) {
      item.element.hidden = true;
      item.element.disabled = true;
      item.element.setAttribute('aria-disabled', 'true');
    });
    state.approvalButtonsLocked = true;
  }

  function requestCardMarkup(request) {
    var permission = isPermissionRequest(request);
    var key = requestKey(request);
    var title = permission ? 'Permission request' : 'Request';
    var decisionButtons = permission
      ? '<button type="button" data-request-decision="grant">Grant exact profile</button>' +
        '<button type="button" data-request-decision="deny">Deny</button>'
      : '<button type="button" data-request-decision="resolve">Resolve</button>' +
        '<button type="button" data-request-decision="dismiss">Dismiss</button>';
    return [
      '<article class="desktop-controls-request-card" data-request-id="',
      escapeHtml(request.id || ''), '" data-request-key="', escapeHtml(key || ''), '">',
      '<p class="desktop-controls-eyebrow">', escapeHtml(request.action), '</p>',
      '<h3>', title, '</h3>',
      profileMarkup(request.profile),
      '<pre>', escapeHtml(JSON.stringify(request.payload || request.raw, null, 2)), '</pre>',
      '<div class="desktop-controls-request-actions">',
      decisionButtons,
      '</div>',
      '</article>'
    ].join('');
  }

  function renderRequestCard() {
    var slot = query('#' + IDS.requestSlot, state.modal);
    if (!slot) return;
    if (!state.request) {
      slot.innerHTML = '';
      return;
    }
    slot.innerHTML = requestCardMarkup(state.request);
    setBusy(
      queryAll('[data-request-decision]', slot),
      state.resolvingRequests.has(requestKey(state.request))
    );
  }

  async function resolveRequest(decision) {
    var request = state.request;
    if (!request) return;
    var key = requestKey(request);
    if (!key || state.resolvingRequests.has(key)) return;
    state.resolvingRequests.add(key);
    setBusy(queryAll('[data-request-decision]', state.modal), true);
    var profile = request.profile;
    var payload = {
      requestId: request.id,
      id: request.id,
      decision: decision,
      profile: profile,
      permissionProfile: profile,
      threadId: getThreadId(),
      activeTurnId: getActiveTurnId(),
      request: request.raw
    };
    try {
      var result = await invokeHook(
        ['resolvePermission', 'resolveRequest', 'respondToRequest', 'handleRequest'],
        [payload],
        'resolve'
      );
      if (state.request && requestKey(state.request) === key) {
        clearRequest();
        setFeedback(result && result.message ? result.message : 'Request resolved.', 'success');
      }
    } catch (error) {
      if (state.request && requestKey(state.request) === key) {
        setFeedback(formatError(error), 'error');
        setBusy(queryAll('[data-request-decision]', state.modal), false);
      }
    } finally {
      state.resolvingRequests.delete(key);
    }
  }

  function renderRequest(input) {
    var request = normalizeRequest(input);
    if (!request) {
      clearRequest();
      return null;
    }
    state.request = request;
    if (isPermissionRequest(request)) lockApprovalButtons();
    else restoreApprovalButtons();
    if (!isModalOpen()) {
      openControlsModal({
        tab: 'chat',
        title: isPermissionRequest(request) ? 'Permission request' : 'Request'
      });
    } else {
      state.activeTab = 'chat';
      state.viewToken += 1;
      renderTabs();
    }
    renderRequestCard();
    return request;
  }

  function clearRequest() {
    state.request = null;
    restoreApprovalButtons();
    renderRequestCard();
  }

  function handleAction(action) {
    if (action === 'open-thread') openThread();
    else if (action === 'refresh-context') refreshContext();
    else if (action === 'list-subagents') listSubagents();
  }

  function init(root) {
    var documentObject = getDocument();
    state.root = root || (documentObject && documentObject.body);
    if (!state.root) throw new Error('Desktop controls requires a root element.');
    if (state.initialized) return apiSurface;
    state.initialized = true;
    documentObject.addEventListener('keydown', function(event) {
      if (event.defaultPrevented) return;
      if (!isModalOpen() || state.modal.hasAttribute('inert')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeControlsModal();
      } else {
        trapFocus(event);
      }
    });
    state.root.addEventListener('click', function(event) {
      var trigger = event.target && event.target.closest
        ? event.target.closest('[data-desktop-controls]')
        : null;
      if (!trigger) return;
      event.preventDefault();
      openControlsModal({
        tab: trigger.dataset.desktopTab || 'chat',
        title: trigger.dataset.desktopControlsTitle || 'Desktop controls'
      });
    });
    state.root.addEventListener('desktop-tab-change', function(event) {
      switchTab(event.detail && event.detail.tab);
    });
    return apiSurface;
  }

  var apiSurface = {
    init: init,
    open: openControlsModal,
    renderRequest: renderRequest,
    clearRequest: clearRequest,
    getCollaborationMode: getCollaborationMode
  };

  global.DesktopControls = apiSurface;
  global.CodexDesktopControls = apiSurface;
  global.desktopControls = apiSurface;
})(window);

