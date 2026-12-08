# Desktop controls parity

The desktop controls module is a host driven surface for the active remote session. It owns the accessible modal presentation and sends actions through the existing host hooks. The host remains responsible for transport, session state, permissions and the canonical thread UI.

## Public module surface

The module exposes window.DesktopControls and window.desktopControls with:

- init(root)
- open(options)
- renderRequest(request)
- clearRequest()
- getCollaborationMode()

The open options may include tab: chat, search, context, or subagents, plus an optional title.

## Host hooks

The module reads window.api first and then the corresponding window hook:

- search, searchThreads, searchContext, or find
- getContext, getThreadContext, or readContext
- listSubagents, getSubagents, or listAgents
- steerSubagent, sendSubagentMessage, or sendMessageToSubagent
- resolvePermission, resolveRequest, respondToRequest, or handleRequest
- sendMessage, sendThreadMessage, or postMessage
- window.openThread for opening the active thread, with openThread or openChat as a fallback
- openSearchResult, openDocument, or openFile for a search result

Search, context, subagent, message, and resolution actions receive the current threadId and activeTurnId where the action accepts them. Host hooks may return a Promise or a plain value. Async results are ignored after the modal closes or the user changes tabs.

The parent must load static/desktop-controls.css and static/desktop-controls.js, call DesktopControls.init(document.body) after api, openModal, closeModal, solarSvg, and openThread are available, and route incoming request events to DesktopControls.renderRequest(request). Call DesktopControls.clearRequest() when a request is resolved or cancelled outside the module.

## Session modes

The module reads window.CodexRemoteState.threadId, activeTurnId, planMode, collaborationModes or availableModes, and setCollaborationMode(value). getCollaborationMode() returns the host planMode when present and otherwise the last mode selected in the control. A message includes collaborationMode only when a real host or user selected value exists, so an unsupported or absent host mode is not replaced with a default.

## Permission requests

renderRequest accepts a request object or a wrapped request object. It recognizes id or requestId, action/type/kind, profile or permissionProfile, and payload. Permission-like requests hide page approval controls marked by data-approval-action, data-action approve/deny/reject, or data-permission-approval until the request is cleared or replaced by a normal request.

The permission actions send the exact request id and profile:

    {
      requestId,
      id,
      decision: 'grant' | 'deny',
      profile,
      permissionProfile: profile,
      threadId,
      activeTurnId,
      request
    }

Each request id can be resolved once at a time. If the first request is still awaiting the host and a second request arrives, the first response is scoped to the first id and cannot clear or overwrite the second request.

## Search result schema

The server may return an array or an object containing results, items, matches, data, or searchResults. Only object entries are accepted. The module reads id, threadId, turnId, runId, title, name, label, path, url, href, snippet, excerpt, description, and text. Invalid top-level shapes and non-object entries are ignored. Values are escaped before insertion into the DOM.

## Modal and visual behavior

The modal keeps focus inside the dialog, closes with Escape, the text Close button, or the backdrop, and restores focus to the element that opened it. Body siblings receive aria-hidden and inert where supported and are restored when the modal closes. The markup uses the host dialog and modal classes and includes a short spring animation. solarSvg is used only for action icons; the close control is text Close without an emoji or fallback glyph.

## Validation

Run:

    node --test tests/desktop-controls.test.cjs

The focused tests cover the public surface, host modal hooks, escaping, stale asynchronous tab responses, permission duplicate locking and next-request preservation, approval restoration, real subagent ids, and absent collaboration-mode preservation.

## Parent-owned integration note

The parent owns index.html, including the existing syntax corruption caused by escaped newline sequences being replaced with actual LF characters. This module does not edit or repair index.html. Host integration still requires the stylesheet and script to load, DesktopControls.init(document.body) to run after the host globals exist, and incoming request events to call renderRequest or clearRequest.

