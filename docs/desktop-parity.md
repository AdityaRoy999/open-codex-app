# Native desktop parity map

The native app exposes host-backed controls where the remote API has a concrete contract. It does not claim to reproduce every desktop-only control.

## Settings, hosts, and projects

- Settings tabs: model and config, experimental features, skills and installed plugins, MCP status, and archived chats.
- Settings reads `/api/settings` and `/api/capabilities`. Config writes use the server's `/api/settings` payloads for `config`, `feature`, `skill`, and `reloadMcp`; archived restore uses `unarchive`.
- Device preferences, including notification opt-in, remain local. Settings imports the platform notification facade so browser builds use browser permissions and native builds retain native notification behavior.
- Hosts uses `/api/status`, `/api/auth/login`, `/api/auth/rotate-pin`, `/api/tunnel/start`, and `/api/tunnel/stop`. The pairing QR is generated from the authenticated `/api/qr` response and rendered with native SVG; stale host-code text is not used.
- Projects use the supported `/api/projects`, `/api/projects/{id}`, and `/api/projects/{id}/delete` endpoints. Removing a project detaches chats from that project; it does not delete workspace files.

## Inspector

The route `/inspector/{id}` supports `tab=changes`, `subagents`, `run`, or `search`.

- Changes reads `/api/threads/{id}/changes`, opens `/files/{id}?path=...`, and sends only the supported Git actions: `stage`, `unstage`, `revert`, `stageAll`, `unstageAll`, and `commit`. Destructive file reverts, stage-all, commits, rollback, and other mutations require confirmation where applicable.
- Subagents reads `/api/threads/{id}/subagents`, opens the selected chat, steers through the provider send path after opening the agent thread, and interrupts through `/api/threads/{id}/interrupt` with the active turn ID.
- Run reads `/api/threads/{id}/desktop-context` and `/goal`, supports goal set/clear, shell execution, review targets (`uncommittedChanges`, `baseBranch`, `commit`, and `custom`), compact, release, direct send/steer, stop, and `/revert` rollback.
- Search calls `/api/desktop-controls/search?q=...&archived=...`, displays returned snippets, fences stale responses, and opens results with a chat ID.
- Loading, mutation-busy, and host failure states are shown explicitly. Diff expansion and tab changes respect the device reduced-motion setting.

## Backend features intentionally not represented as native controls

- Desktop modal plumbing, browser DOM focus/inert management, HTML/WebView rendering, desktop approval-request modal actions, and desktop collaboration-mode selection remain desktop concerns.
- Plugin installation, marketplace management, desktop MCP editing, and host-side controls without a server endpoint are shown as unavailable or read-only rather than simulated.
- The native app does not invent Git branch, pull, push, checkout, or branch-creation actions because the current backend Git endpoint does not support them.
- Search pagination beyond the first server response is not exposed because the native screen has no cursor contract in its current API surface.
