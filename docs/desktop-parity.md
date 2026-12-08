# Desktop controls parity

The desktop controls module is a host driven surface for the active remote session. It owns the accessible modal presentation and dispatches real actions through the existing host API. The host remains responsible for transport, session state, permissions and the canonical thread UI.

## Public module surface

The module exposes window.DesktopControls, window.CodexDesktopControls, and window.desktopControls with:

- init(root)
- open(options)
- renderRequest(request)
- clearRequest()
- getCollaborationMode()

The open options may include tab: chat, search, context, or subagents, plus an optional title.

## Host integration

The parent must load static/desktop-controls.css and static/desktop-controls.js, call DesktopControls.init(document.body) after api, openModal, closeModal, solarSvg, and openThread are available, and route incoming approval_request events to DesktopControls.renderRequest(request). Call DesktopControls.clearRequest() when an approval is resolved or cancelled outside the module.

The module uses named hooks on window.api or window when available. Otherwise it uses the existing callable api(path, options) client with these routes:

- GET /api/desktop-controls for advertised collaboration modes
- GET /api/desktop-controls/search?q=...
- GET /api/threads/{threadId}/desktop-context
- GET /api/threads/{threadId}/subagents
- POST /api/threads/{threadId}/send
- POST /api/approvals/{requestId}

Async results are ignored after the modal closes or the user changes tabs.

## Session modes

The module reads window.CodexRemoteState.threadId, activeTurnId, planMode, collaborationModes or availableModes, and setCollaborationMode(value). Boolean planMode values are represented as plan or default when the host exposes that property. An absent or unsupported mode remains absent, so messages do not receive a forced collaborationMode default. Server advertised modes are loaded from /api/desktop-controls when available.

## Permission requests

renderRequest accepts a request object or a wrapped request object. It recognizes id or requestId, action/type/kind/method, profile or permissionProfile, params.permissions, and payload. Permission requests hide page approval controls marked by data-approval-action, data-action approve/deny/reject, data-permission-approval, or the existing #approval-actions container until the request is cleared or replaced by a normal approval request.

For callable api fallback, grant sends {permissions: exactProfile, scope: 'turn'} and deny sends {permissions: {}, scope: 'turn'} to /api/approvals/{requestId}. Named resolver hooks receive requestId, id, decision, profile, permissionProfile, threadId, activeTurnId, and request.

Each request id can be resolved once at a time. If a second request arrives while the first request is awaiting the host, the first response is scoped to the first id and cannot clear or overwrite the second request.

## Search and subagent result shapes

Search accepts an array or an object containing results, items, matches, data, or searchResults. Only object entries are accepted and values are escaped before DOM insertion. Subagent results accept an array or an object containing subagents, agents, items, or results. The module sends the real subagent id, current threadId, activeTurnId, message, and steerOnly through the server send route.

## Modal behavior

The modal uses the existing dialog-backdrop and dialog-card classes, adds the desktop-controls classes and spring animation, keeps focus inside the dialog, closes with Escape, the text Close button, or the backdrop, and restores focus to the opener. Body siblings receive aria-hidden and inert where supported and are restored on close. solarSvg is used only for action icons; the close control is text Close.

## Validation

Run:

    node --test tests/desktop-controls.test.cjs

The focused tests cover the module surface, host modal hooks, escaping, stale asynchronous tab responses, exact permission grants, duplicate locking, next-request preservation, approval restoration, real subagent steering, server route payloads, and unsupported collaboration-mode preservation.

## Parent-owned integration note

The parent owns index.html, including the existing syntax corruption caused by escaped newline sequences being replaced with actual LF characters. This module does not edit or repair index.html.

