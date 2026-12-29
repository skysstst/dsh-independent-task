# Changelog

All notable changes to this plugin are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.0] - 2026-12-30

### Breaking Changes

- **DeepSeek Harness 0.4.x only.** Tightened `engines.dsh` from
  `>=0.2.2-rc.3` to `^0.4.0-rc.2` (covers npm `latest` `0.4.0-rc.2` through
  `0.4.x`, including `0.4.1-alpha.1`, and excludes `<0.4.0-rc.2` and
  `>=0.5.0-0`). Removed compatibility with the pre-v3 `Workspace.path` field
  and the removed `connection.requestRejection` API.

### Fixed

- **Workspace environment directory lookup (DSH 0.4+).** DeepSeek Harness
  `0.4.0-alpha.1` moved the `workspace` storage domain to v3 and removed
  `Workspace.path` in favor of `defaultEnvironmentId`. Added a single
  `workspaceDirectory()` helper backed by
  `ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`
  and updated `resolveParent()` (default task root),
  `ownedWorkspaceForSession()` (cold-path title sync after reload), and the
  cleanup route.
- **Dangling environment fallback.** Guarded the `workspaces[0]` fallback in
  `resolveParent()` so a workspace with a missing environment falls back to
  `dirname(process.cwd())` instead of failing `/create` or `/config`.
- **Owner-peer HTTP route authentication.** All three plugin HTTP routes now
  register with explicit `auth: 'required'` and check the admitted owner `Peer`
  (`peer?.principal?.kind === 'owner' && peer.signal?.aborted !== true`),
  replacing the removed `connection.requestRejection` check and its
  loopback-only fallback (which wrongly blocked authorized remote
  `trustedHosts` access).
- **Updated composer intent selectors.** Replaced removed `[data-reference]` and
  `[data-command]` selectors with DSH 0.4's `[data-composer-chip]`,
  `[data-composer-quote]`, `[data-composer-text-ref]`, and
  `[data-composer-command]` attributes alongside `[data-lexical-decorator]`.

### Tests

- Added `test/host-compat.test.mjs` covering the `engines.dsh` fence,
  `resolveParent()` with `defaultEnvironmentId` and dangling environments,
  cold-path `session/title` syncing, `auth: 'required'` + owner `Peer` gating
  (including non-loopback `Host` acceptance), and cleanup route safety checks.

## [1.3.1] - 2026-12-22

### Fixed

- **Manual pinning now works in activity-grouping mode.** DeepSeek Harness
  0.3.0 stores manually pinned sessions (`置顶会话`) in the workspace store's
  `pinnedSessionIds`, but the activity view sorted every row only by last
  activity and ignored that state. Pinned sessions are now lifted out of
  their activity folders into a top **Pinned** (`已置顶`) folder, sorted
  newest-active first and shown only when at least one pin exists.
- **Pin toggle directly on activity rows.** Hovering a session row in activity
  mode now reveals a pin button (`置顶会话` / `取消置顶`) that calls the
  native `uiWorkspace.pinSession` / `unpinSession` APIs, so it stays in sync
  with the native view and the persisted workspace state. Pinned rows keep a
  filled blue pin visible. The native `...` menu, right-click menu and the
  "取消置顶" menu item continue to work alongside it.
- **New pins never land in a collapsed folder.** Pinning a session
  auto-expands the `Pinned` folder if it was collapsed; the expansion choice
  is remembered like the other folders.

### Tests

- Extended `test/activity-grouping.test.mjs` with four pinning scenarios:
  pinned sessions from different activity buckets are lifted and de-duplicated
  (archived / subagent / stale IDs ignored); pinned and unpinned rows expose
  the right `取消置顶` / `置顶会话` button with `aria-pressed`; clicking pin and
  unpin moves the row between folders without opening the session and expands
  a previously collapsed `Pinned` folder on a new pin; a manual collapse is
  remembered until a new pin arrives.

## [1.3.0] - 2026-11-25

### Added

- **Activity-based sidebar session grouping.** Automatically organizes all
  sidebar sessions into three collapsible activity folders — **Active in 1 day**
  (`最近 1 天`), **Active 2–7 days** (`最近 2~7 天`), and **Inactive**
  (`不活跃`) — with persisted expand/collapse state and newest-first dynamic
  sorting.
- **Auto-jump to top on new activity.** Newly created sessions or previously
  inactive sessions that receive a new turn automatically jump to the top of
  `Active in 1 day` and expand the folder if it was collapsed.
- **DS Bot session filtering (`Hidden (Bot)` / `隐藏会话 (Bot)`).**
  Automatically filters DS Bot / IM sessions (`.dsh/bot/workspace`, `.dsh/im`,
  or `DS Bot` workspace) out of the normal activity timeline into a dedicated
  collapsed `Hidden (Bot)` section separated by a divider.
- **Native context menu & hover actions.** Right-clicking any non-blank session
  row (or clicking the hover `...` button / pressing `ContextMenu` or
  `Shift+F10`) opens the full native DeepSeek Harness session context menu.
- **One-click header toggle & search pass-through.** Adds a compact clock-icon
  toggle in the workspace header to switch between activity grouping and the
  native workspace view anytime, and automatically yields to native search
  results while typing in the sidebar search box.
- **Unit tests.** Added `test/activity-grouping.test.mjs` covering 24h/7d
  boundaries, DS Bot filtering, running/blank-session promotion, and workspace
  subtitle rules.

## [1.2.0] - 2026-11-19

### Added

- **Empty tasks clean themselves up.** A task created and left without any user
  intent is archived, its workspace row is removed, and its timestamp folder is
  deleted from disk. Nothing to clean out by hand any more.
- **User intent keeps a task alive.** Typing text, pasting, attaching an image or
  a file, quoting a message or invoking a command all count as intent: the
  session stops being a disposable trial and is never auto-deleted, even if you
  switch to another conversation before sending.
- **Typed-but-unsent drafts survive navigation.** A plugin-created session whose
  session row would otherwise be hidden by Harness (blank sessions disappear off
  focus) now stays in the sidebar once you have typed something into it.
- New Host route `POST /api/dsh-independent-task/cleanup`, guarded by the same
  loopback trust fence as the create route.

### Changed

- The cleanup route **fails closed**. The Host's own connection authority is the
  only authority: a rejection from it is final for this route too, because the
  route deletes directories. When that service is absent the plugin's own fence
  requires a same-authority `Origin`, rejects `Sec-Fetch-Site: cross-site`, and
  accepts only loopback sockets and loopback `Host` headers.
- Cleanup deletes the folder **first** and unregisters the workspace only after
  the folder is really gone, so a failed delete leaves a working row instead of
  an orphan folder with no UI entry. Failures are retried a few times with
  backoff before the plugin gives up and says so in the console.
- Ownership is proved, not asserted: the folder name must be a timestamp this
  plugin could have minted, the marker's recorded `name` must match the folder,
  the workspace must point at the same real path, and the session must belong to
  that workspace. A copied marker file no longer makes an arbitrary folder
  deletable.
- A session whose surface cannot be read is treated as busy, not as empty.

### Notes

- The plugin only ever **reads** DSH's per-session draft storage
  (`dsh.conversation.*`); it never writes it. Harness already persists each
  session's draft, so mirroring it a second time is redundant and was the source
  of drafts reappearing after a send in some development builds. No such build
  was ever published, so there is nothing to fix for users of 1.1.0.

## [1.1.0] - 2026-11-11

### Added

- **Task-folder menu folded into the sidebar button** (no separate settings entry):
  - The sidebar control is now a split button: `[ 📁 │ ▾ ] New independent task`.
  - The small **▾** opens a dropdown holding the folder settings: **Choose task
    folder…** and **Reset to default**, with the root currently in use shown in
    the header.
  - **Choose task folder…** opens the native OS folder picker; the picked folder
    is saved as the remembered root **and** a new task is created there
    immediately, in one step.
  - The remembered root persists across restarts, so plain clicks on the main
    button keep using the last choice until it is changed again.
- New Host config route `POST/GET /api/dsh-independent-task/config` plus disk
  persistence in `~/.dsh/dsh-independent-task.json` (the Settings → parent path
  field edits the same value).
- `parentPath` can now be passed explicitly with a create request; it wins over
  the remembered folder (used by the ▾ menu right after picking).

### Removed

- The separate "Task folder settings" sidebar row and its modal dialog.
- The `alwaysPrompt` config flag (memory is now the default behaviour).

## [1.0.0] - 2026-11-11

### Added

- **New independent task** entry at the top of the sidebar, immediately under
  the native "New session" button (registered in `sidebar.panellist` with a
  negative `order`; the native button is untouched).
- Slash command `/new-independent-task` and an authenticated loopback HTTP
  route, both running the same core operation.
- Timestamped workspace folder creation (`YYYY-MM-DD_HHmmss`), Workspace
  registration, and new-session creation in one click; the Client opens the
  minted session directly via `uiWorkspace.openSession()`.
- Workspace **display-title** sync from the generated session title, scoped to
  folders carrying the `.dsh-independent-task.json` marker. `Workspace.path`
  and the on-disk folder name are never changed.
- `parentPath` setting (`Settings → Independent tasks`), blank = parent of the
  current workspace.

### Reliability

- Same-second clicks wait for the clock to advance and re-stamp instead of
  appending `_2`/`_3`, keeping folder names clean (5 s deadline).
- Failed workspace registration or session creation rolls back the fresh
  folder and any half-registered workspace.
- In-memory cache of plugin-owned Workspace ids keeps the title listener off
  the filesystem for unrelated sessions.
- Strict loopback trust fence on the HTTP route (exact `Host`, no cross-site).
- All registrations go through `ctx.effect`, so unloading disposes cleanly.

### Notes

- Requires DeepSeek Harness `>= 0.2.2-rc.1`.
- `@deepseek-ai/schemastery` and `@deepseek-ai/cosmokit` are vendored (MIT) and
  imported by relative path, so a linked local install stays self-contained.
