# Workflow collaboration: live cursors and shared edits — design

Status: phases 0–3 implemented 2026-11-15 on feat/workflow-collab — see §8.1 (presence), §8.2 (shared edits) and §8.3 (guests and the tunnel). Container editions only (individual and corporate); the hosted
service (`GPT_EDITION` unset) is out of scope and must take no new code path.

## 1. Goal

Two people work on the same workflow at the same time in the workflow editor. Each sees the other's mouse,
selection and every change (nodes added, moved, deleted, connected, configured) as it happens, and both can follow
the same run with Monitoring.

- **Corporate edition:** both people are users of the same intranet install. They open the same workflow and are in
  the same session.
- **Individual edition:** each person has their own install. The **host** shares one workflow through an invite
  link; the **guest** opens it through a **tunnel** to the host's machine and edits the host's workflow with the
  host's resources. v1 connects only through a tunnel; a relay may come later (§9).

Not goals for v1: more than a handful of people per workflow, offline editing, typing shown letter by letter,
sharing anything other than one workflow, the hosted service.

## 2. What exists today (facts this design builds on)

| Area | Today | Where |
|---|---|---|
| Canvas | Drawflow, one `WorkflowEditor` class (~25k lines) | `frontend/assets/js/workflow-editor.js` |
| Save | Whole document; `PUT /workflows/{id}` with `definition {nodes, edges}`; the backend deletes and re-inserts every `workflow_nodes` / `workflow_edges` row; no version check, last save wins | `_saveWorkflowImpl` (~:13968); PHP `WorkflowController::update` |
| Mutations | No central path: Drawflow events (`nodeCreated`, `nodeRemoved`, `connectionCreated`, `connectionRemoved`), per-type `add*` methods, direct writes to `editor.drawflow.drawflow.Home.data` (multi-drag ~:3178), property modals setting `_workflowDirty` | `setupEditorEvents` (~:2618) and others |
| Realtime | SSE-style `GET /workflows/{id}/live` (Monitoring), served by PHP in the container; no WebSocket | `backend/src/routes.php:431` |
| Auth | JWT HS256 (`iss: gpt-chat`, `type: access`, `sub` = user id), checked by `AuthMiddleware` on every non-public route; app keys `uak_…` | `backend/src/Middleware/AuthMiddleware.php` |
| Access | `workflowRepository->canUserAccess($userId, $workflowId, $robot)` | `WorkflowController.php:367` |
| Individual auto-login | Done **in the browser**: the entrypoint appends the admin email and password to `frontend/assets/js/config.js`, which signs in on page load | `docker/web/entrypoint.sh` (~:193) |
| Container | `web` = php:8.3-apache (API + static), `worker`, `mcps` (Python), `db`; only `rewrite` and `headers` modules enabled | `compose.yaml`, `docker/web/Dockerfile` |

**Consequence for individual sharing:** anyone who can load `/gpt/` from an individual install is signed in as its
owner, and `config.js` holds the owner's password in plain text. **The tunnel must never point at Apache (8080).**
It points only at the collab service, which serves its own guest page and forwards a fixed list of API calls (§6).

## 3. Architecture

A new **`collab`** service in the compose stack (Python, same style as `mcps`):

```
            corporate / host's own browser                guest's browser (individual)
                     │  wss /gpt/collab/ws                     │ https://<tunnel>/  (guest page, ws, API allowlist)
                     ▼                                          ▼
   Apache (web:80) ──proxy /gpt/collab/──► collab:8791 ◄── cloudflared (profile "share")
        │                                    │   rooms in memory, one per workflow
        │ /gpt/backend/api/v1 (PHP)          │   presence, ordered ops, soft locks
        └────────────────────────────────────┤   saves through PHP's PUT /workflows/{id}
                                             └── db: collab_invites (individual only)
```

- **One process, rooms in memory**, keyed by workflow id. No Redis in v1 (one collab container per install).
- **PHP stays the only writer of workflows.** The collab service saves the room's document through the existing
  `PUT /workflows/{id}`, so ownership, robot locks (`_lockedGuard`, 423) and validation keep working.
- **Secrets:** it mounts `gpt-secrets` read-only (as `backend-python` does) to check JWTs and to mint short-lived
  access tokens for its own calls to PHP. It never mounts `gpt-mcps`.
- **Ports:** `8791` is published on `127.0.0.1` only, as the tunnel's target. The local and corporate path is through
  Apache at `/gpt/collab/`.
- **Apache:** `a2enmod proxy proxy_http proxy_wstunnel`; in `apache-gpt.conf`:
  `ProxyPass /gpt/collab/ws ws://collab:8791/ws` and `ProxyPass /gpt/collab/ http://collab:8791/`.
- **Frontend switch:** the entrypoint adds `window.APP_CONFIG.COLLAB_URL = '/gpt/collab/'` to the container-generated
  `config.js` section. With no `COLLAB_URL` (the hosted service) the editor loads no collab code.
- Dev on the Mac (XAMPP): the same service runs by hand or under launchd on 8791; XAMPP's Apache gets the same proxy
  lines.

## 4. Protocol (WebSocket, JSON text frames)

Connect: `wss://…/ws?workflow={id}` then the first frame `{"t":"hello","token":"<JWT or guest token>","client":"<uuid per tab>","name":"<display name>"}`.
The token is sent in a frame, not in the URL, so it never lands in proxy or tunnel logs.

Server → client on join: `{"t":"welcome","you":{client,color,role},"peers":[…],"seq":N,"doc":{nodes,edges},"idBase":B,"locks":{…}}`.

| Frame | Direction | Content | Notes |
|---|---|---|---|
| `cursor` | c→s→others | `{x,y}` in **canvas** coordinates | sent at most every 40 ms; not stored |
| `select` | c→s→others | `{nodes:[ids]}` | |
| `view` | c→s→others | `{x,y,zoom}` | only used by the later "follow" feature; optional |
| `op` | c→s→**all** | `{op:{…}, opId}` → server adds `seq`, `by` | applied by everyone, sender included, in `seq` order |
| `lock` / `unlock` | c→s→all | `{node}` | soft lock while a property modal is open (§5.3) |
| `peer-join` / `peer-leave` | s→all | `{client,name,color}` | |
| `saved` / `save-failed` | s→all | `{seq, error?}` | |
| `ping` / `pong` | both | | every 20 s; a peer missing 2 is dropped and its locks released |

Ops:

| `op.type` | Fields |
|---|---|
| `node.add` | `id, name, inputs, outputs, x, y, class, html_key, data` |
| `node.move` | `id, x, y` (sent on drag end, plus throttled every 100 ms while dragging) |
| `node.remove` | `id` |
| `node.update` | `id, data` (the whole node data object, on modal confirm) |
| `node.replace` | `id, data, outputs, edges` (compound port/edge rewiring, §5.2) |

`id` in ops is the node's permanent `uid` (§5.2), never the Drawflow id.
| `edge.add` / `edge.remove` | `from, fromPort, to, toPort` |
| `meta.update` | `{name?, description?, …}` (workflow-level fields) |

## 5. Editor changes

### 5.1 Presence (phase 1)

- `CollabClient` (new file `frontend/assets/js/workflow-collab.js`) owns the socket, reconnects with backoff, and
  re-syncs from `welcome` after a reconnect.
- **Cursors:** `mousemove` on the canvas → canvas coordinates
  `((clientX - rect.left) - editor.canvas_x) / editor.zoom` (same for y) → throttled `cursor` frame. Remote cursors are
  absolutely positioned elements inside Drawflow's `.drawflow` layer, so they pan and zoom with the canvas; label =
  name, colour assigned by the server from a fixed palette. Hidden after 10 s without movement.
- **Selection:** outline in the peer's colour on its selected nodes.
- **Who's here:** avatars (initials + colour) in the editor toolbar.

### 5.2 Shared edits (phase 2)

- **One mutation path.** Add `WorkflowEditor._emitOp(op)` and call it from the Drawflow event handlers and from the
  places that write Drawflow data directly (multi-drag, `removeConnectionFromDrawflowData`, property modals).
  Phase 0 (§8) lists every such place; a test asserts each one emits.
- **Applying remote ops:** `_applyRemoteOp(op)` calls the Drawflow API (`addNode`, `removeNodeId`,
  `addConnection`, `removeSingleConnection`, position update + `updateConnectionNodes`) inside a
  `this._applyingRemote = true` guard, so the event handlers it triggers do not emit again.
- **Own ops** are applied locally at once (optimistic) and confirmed when they come back with a `seq`. If the server
  rejects one (e.g. node already removed), the client reloads `doc` from the next `welcome`/resync.
- **Node ids (revised after Phase 0):** Drawflow ids cannot name a node across clients: they come from a per-tab
  counter, and every save ends in `_reloadAfterSave`, which clears the canvas and re-adds every node with **new**
  Drawflow ids. Each node therefore gets a permanent `uid` (UUID v4) in its `node.data`. Node `config` is the raw
  `node.data` (§12.3), so the `uid` is saved and reloaded with no backend change; nodes without one get it on load.
  Ops name nodes by `uid`; each client keeps its own `uid ↔ Drawflow id` map. The `idBase` blocks are dropped.
- **Saving:** while in a room, the editor does not call `PUT` itself; `_saveWorkflowImpl` and `_persistIfDirty` send
  `{"t":"save"}` instead, and `_reloadAfterSave` does not run. The server saves its copy (§5.4). The Save button still
  works and shows the `saved` result.
- **Compound sites** (`_applyStartPorts`, `_applyCodeNodeConfig`: remove links, resize ports, re-add links, replace
  data) emit one `node.replace {uid, data, outputs, edges}` instead of their inner steps; the inner Drawflow events
  are muted with the same `_applyingRemote`-style guard.

### 5.3 Soft locks

- Opening a node's property modal sends `lock {node}`; closing it sends `unlock`. Others see a badge
  "<name> is editing…" on that node and its modal opens read-only for them.
- Locks are advisory and expire when the holder disconnects. Moves and connections are never locked: for those the
  later `seq` wins.

### 5.4 Server-side document and save

- The room keeps the document (`nodes`, `edges`, meta), loaded from PHP's `GET /workflows/{id}` when the first person
  joins, and applies each op before broadcasting it.
- It saves through `PUT /workflows/{id}`: 3 s after the last op, on an explicit `save`, and when the last person
  leaves. One save at a time per room.
- **Version check (container only):** new column `agent_workflows.version INT NOT NULL DEFAULT 0`, added by
  `docker/schema-sync.php` only (not `backend/schema/chatbot.sql`, which the hosted install also uses). `PUT` reads
  and increments `version` **only when the request carries `expected_version` and `Edition::current($config) !== ''`**;
  when they differ it answers 409. Every other update runs the current SQL unchanged, so a hosted database without
  the column keeps working and needs no migration. Only the collab service sends `expected_version`; on 409 it
  reloads, re-applies the pending ops and tells the room.
- Robot-locked workflows (423): the room opens read-only for everyone, as the editor does today.

### 5.5 Monitoring

No change: each person turns Monitoring on and follows the same run through `/live`. For a guest, `/live` is in the
allowlist (§6.3).

## 6. Individual edition: invites and the tunnel

### 6.1 Invites

- **Share** button in the editor (individual edition, collab enabled) → `POST /gpt/collab/invites {workflow_id, ttl}`
  with the host's JWT. The collab service checks access through PHP (`GET /workflows/{id}` with that
  JWT), then stores a row:

  `collab_invites(id, token_hash CHAR(64), workflow_id, created_by, created_at, expires_at, revoked_at NULL,
  last_used_at NULL)`

  Only the SHA-256 of the token is stored. The token (32 random bytes, base64url, prefix `cgi_`) appears once, in
  the link.
- Link: `https://<tunnel-host>/#cgi_…`. The token is in the **fragment**, so the browser never sends it in a request
  line or `Referer`; the guest page reads it and sends it in the `hello` frame and in an `X-Collab-Invite` header.
- Default TTL 24 h; choices 1 h / 24 h / 7 days. The Share dialog lists active invites with **Revoke**; revoking
  closes the guest's socket at once.
- The guest types a display name the first time (kept in the guest's `localStorage`).

### 6.2 The guest page

Served by the collab service at `/` on 8791 (never through Apache's `/gpt/`).

**Revised after Phase 0:** the editor cannot run on a stripped page. `index.html` loads ~60 scripts before it, and it
calls `StartOptions`, `RobotOwner`, `PlaybookCollection`, `CodeComponents` and `CodeNode` unguarded on load and edit
(§12.2). So the guest gets the **normal app page**, and the security boundary is the API allowlist (§6.3), not the
page:

- The collab service serves `frontend/` from `web` (static files only: `.html .js .mjs .css .py .json .png .svg .woff2
  .wasm`, plus `vendor/pyodide/`), **except** `assets/js/config.js` and `voice/config.json`, which it replaces with
  generated guest versions (`API_BASE_URL` = `/api/v1`, `COLLAB_URL` = `/`, `GPT_EDITION` = `'guest'`, no
  auto-login). Every PHP path and every dotfile is 404.
- `index.html` gets a guest boot: with `GPT_EDITION === 'guest'` it opens the workflow editor on the invite's
  workflow instead of the chat (`loadWorkflow(id)` is the only entry point; there is no URL parameter today).
- **Guest mode hides** the workflow list, new / Save As / duplicate / rename / delete / owner, compile and export,
  package import, Promote to skill, schedules, settings, and agent / playbook / code-component / schema create,
  edit and delete. These are also refused by the allowlist; hiding them only avoids error toasts.
- **Guest mode never contacts the local runner** (`_langgraphRunnerBase` returns null): `127.0.0.1:8765` would be
  the *guest's* own machine.
- `init()` calls `GET /workflows` (the list) on every start; in guest mode it is skipped.

### 6.3 API allowlist (guest calls)

Guest API calls go to `/api/v1/*` on the collab service. It checks the invite, then forwards an allowed call to PHP
with a 60-second access JWT it mints for the invite's `created_by` user. Anything not on the list gets 403.

**Revised after Phase 0 (§12.4).** Every path not in this table is 403. `{id}` must be the invite's workflow.

| Allowed (GET unless noted) | Filter applied to the response |
|---|---|
| `/workflows/{id}` | the room's **guest view** of the document: node `config.connection` values whose field is a secret are replaced by the sentinel `"••••"`; `documents[].path` / `fullPath` and top-level `output_folder`, `user_id`, `workspace_id` removed. On save, the room keeps the host's stored value wherever a guest op carries the sentinel. |
| `/workflows/{id}/schedules`, `/workflows/{id}/active`, `/workflows/active` | only rows for `{id}` |
| `/workflows/{id}/live`, `/workflows/runs/{runId}/events` (run of `{id}`), `/workflows/{id}/executions` | none |
| `/agents` (and `/teams` fallback), `/tools`, `/workflow-schemas`, `/models/catalog`, `/providers`, `/playbooks`, `/code-components` | none of these return credentials (§12.4); `/agents` and `/skills` drop `owner_id` / `owner_name` / `user_id` |
| `/me/mcp-servers` | `url` replaced by `"(host)"` (the JS only needs it truthy; the proxy uses `server_id`) |
| `/mcp/servers/all-tools` | `server_url`, `server_user_id` removed |
| POST `/mcp/proxy` | only `method: tools/list` **with** a `server_id`; `server_url` stripped from the request; never `tools/call` |
| `/dispatch/providers` | `default_url`, `key_env`, `url_env`, `legacy_env` removed |
| `/robot` | none |
| `/skills`, `/skills/store` | `owner_id`, `owner_name` removed; no `/skills/file` |

**Never** (even filtered): `/mcp/servers` (decoded private `headers`), `/admin/llm-settings` (raw `api_key`),
`/settings/keys` (key tails, base URLs, system prompts), `/mcp/host/*`, `/genesis/*`, every compile / export /
generate route, every write except through the room.

**Runs (revised): a guest cannot start a run in v1.** Runs are executed **in the browser** that presses Run: one
`POST /chat` per agent-node round, code nodes in Pyodide in that browser, plus `/dispatch/route`,
`/workflows/playbook-node/run` and `/workflows/code-node/tool-call` (§12.2). A guest pressing Run would spend the
host's keys from the guest's browser and call the guest's own local runner. The guest instead **watches** the host's
runs with Monitoring (`/live`, `/runs/{id}/events`). `allow_run` is removed from the invite; a host-side
"run on my machine on behalf of the guest" is §9 later work.

**Agent and playbook definitions** (`POST/PUT /agents`, `/playbooks`, `/code-components`) are the host's library, not
the workflow: the guest can place, connect and configure nodes that use them, but their edit forms open read-only.

### 6.4 The tunnel (v1 way in)

- New optional compose service `tunnel` with profile `share`:
  `cloudflare/cloudflared:<pinned version>` running `tunnel --no-autoupdate --metrics 0.0.0.0:2000 --url http://collab:8791`.
  This is a Cloudflare **quick tunnel**: no account, random `*.trycloudflare.com` hostname, HTTPS and WebSockets.
- The collab service reads the public hostname from cloudflared's metrics endpoint (`/quicktunnel` on port 2000) and
  puts it in the invite link. If it can't (another tunnel tool, or the endpoint is missing), the Share dialog asks the
  host to paste the public URL.
- Start/stop sharing: `docker compose --profile share up -d tunnel` / `docker compose stop tunnel`. The Share dialog
  shows whether a tunnel is up and the command to start it. A later version may start it from the dialog.
- Other tunnels (Tailscale Funnel, ngrok, a named Cloudflare tunnel) work if they point at `127.0.0.1:8791`; the
  README documents this and warns **never to point a tunnel at 8080**.
- The quick-tunnel hostname changes each time the tunnel restarts. Existing invites then stop working, and the
  dialog says so.

### 6.5 Abuse limits

- Only the guest page, `/ws` and the allowlist are reachable through 8791; everything else is 404.
- Rate limits per invite: 50 frames/s on the socket, 10 API calls/s; at most 5 connections per invite; frames over
  256 KB are refused.
- 5 bad invite tokens from one IP in a minute → that IP is refused for 10 minutes.
- Each guest action is logged with the invite id (`collab.log` in the container).

## 7. Editions

| | Individual | Corporate |
|---|---|---|
| Who is in a room | The owner (any number of tabs and devices on the LAN), plus guests by invite | Any signed-in users with access to the workflow |
| Names and colours | The owner's account name; guests type a name | Login names |
| Way in | Owner: Apache `/gpt/collab/`; guest: the tunnel to 8791 | Apache `/gpt/collab/` |
| Invites | Yes | Not in v1; may be added for outside partners |
| Tunnel | `share` profile | Not used |

Who may share: individual: the owner. Corporate: n/a in v1.

### 7.1 Container or hosted server: how the code tells

The existing switches, nothing new:

- **Backend:** `Edition::current($config)` (`backend/src/Services/Edition.php`) is `'individual'`, `'corporate'` or
  `''` (hosted), from `GPT_EDITION`, which only the compose files set.
- **Frontend:** `window.APP_CONFIG.GPT_EDITION`, written by the entrypoint into the container-generated section of
  `config.js`; absent on the hosted server (as `auth.js` and `backend-health.js` already test).

| New piece | Container | Hosted server (`GPT_EDITION` unset) |
|---|---|---|
| `collab` service, `tunnel` profile | in the compose stack | does not exist |
| Apache proxy `/gpt/collab/` | `docker/web/apache-gpt.conf` | not added to the hosted Apache |
| `workflow-collab.js` | loaded when `APP_CONFIG.COLLAB_URL` is set (entrypoint only) | never loaded; no Share button, no avatars |
| `agent_workflows.version` | added by `docker/schema-sync.php` | no column; PHP never touches it (§5.4) |
| `collab_invites` table | created by the collab service / schema-sync | not created |
| `expected_version` in `PUT` | sent by the collab service only | never sent; current code path |

Test: `docker/tests/edition-test.sh` asserts the hosted `config.js` is byte-identical; a PHP test runs `update`
with an empty edition against a table without `version`.

## 8. Phases

0. **Inventory (no behaviour change).** List every place in `workflow-editor.js` that changes nodes, edges or node data;
   every API endpoint and static file the editor needs to open and edit one workflow; the picker responses and their
   fields. Output: an appendix to this spec, and a test page that loads the editor with only those files.
1. **Presence.** `collab` service with rooms, `hello`/`welcome`, cursors, selections, avatars; Apache proxy;
   `COLLAB_URL` in the container config; compose service. Done when two browsers (two corporate users, or the owner
   in two windows) see each other's cursors and selections.
2. **Shared edits.** `_emitOp` / `_applyRemoteOp`, id blocks, soft locks, server-side document and save,
   `agent_workflows.version`. Done when two people can build a workflow together and the saved result in the database
   matches both screens.
3. **Guests and the tunnel.** Invites, guest page, static and API allowlists, filtered pickers, guest boot in `index.html`, `tunnel`
   profile, Share dialog, abuse limits, README section. Done when a second machine, through a quick tunnel, edits the
   host's workflow and cannot reach `config.js`, other workflows or unfiltered resource data.

### 8.1 Phase 1 as built (2026-11-15)

- `docker/collab/` (standard library only, like `mcps`): `collab/ws.py` (RFC 6455), `collab/rooms.py`,
  `collab/backend.py`, `collab/server.py`, `main.py`; tests in `docker/collab/tests/` (`python3 -m unittest discover
  -s tests -t .` from `docker/collab`).
- **No secret in the collab container in phase 1:** the token is checked with PHP's `POST /auth {action: verify}`
  (user id) and access with `GET /workflows/{id}`. `gpt-secrets` is mounted only when phase 3 mints tokens.
- **Origin check:** the WebSocket's `Origin` must match the `Host` the browser used (Apache forwards it with
  `ProxyPreserveHost On`) or be listed in `COLLAB_ORIGINS`.
- **Display names are sent by the client** (`authManager.user`, capped at 40 characters); the user id next to them
  comes from PHP. In the corporate edition a user could show another name, not act as another user.
- **Selections are named by database node id** (the editor's `dbNodeToDrawflowMap`; code nodes don't carry
  `db_node_id` in their data). A node added since the last save has none and is not shown to others until phase 2's
  `uid`.
- `workflow-collab.js` is loaded by `index.html` everywhere but does nothing without `APP_CONFIG.COLLAB_URL`, which
  only the container entrypoint writes (`COLLAB_URL` in compose, default `/gpt/collab/`; empty turns it off).
- Editor hooks: `loadWorkflow` → `WorkflowCollab.opened(this)`; `clearWorkflow` → `closed` except for the reload
  after a Save of the same workflow (`keepSession`), so peers don't see a leave/join on every save.
- `window.COLLAB_DEBUG = true` logs every message received.
- Checked in Docker (individual edition, two tabs on workflow 2): avatars, cursor with label at the right canvas
  position, selection outline, leave on tab close. A modal over the canvas (e.g. a node's settings) hides the cursor
  for others, as leaving the canvas does.

### 8.2 Phase 2 as built (2026-11-15) — differs from §5.2–5.4

- **Ops are found by comparing, not by instrumenting.** `frontend/assets/js/workflow-collab-ops.js` snapshots the
  canvas (nodes by `uid`: name, class, position, port counts, data without `db_node_id`; edges; the workflow fields
  in `META_FIELDS`) and diffs it with the last snapshot after each user action (mouseup, keyup, input, change, click,
  the Drawflow events), every 100 ms while dragging, and every second. That catches the sites of §12.1 that fire no
  event without touching them. Ops: `node.add` (with the node's HTML), `node.remove`, `node.move`, `node.update`
  (data and the node's HTML), `node.ports`, `edge.add`, `edge.remove`, `meta.update`, sent as one batch per diff.
- **The room keeps no document.** It numbers batches (`seq`), sends each to everyone including the sender, and keeps
  the numbers not yet saved. The editors hold the document.
- **The earliest person in the room saves** (`save-request`): 3 s after the last batch, when someone joins a room
  with unsaved batches, and when the leader leaves with some. The save is the editor's own `saveWorkflow()` (silent:
  no toast, errors reported as `save-failed`), so the PHP format and validation stay in one place. A save started
  by anyone (Save button, leaving the workflow) tells the room which batches it contained (`saved {seq}`).
- **No reload after a save in a room.** `_reloadAfterSave` asks `WorkflowCollab.handlesReload`; on every `saved`
  each editor fetches `GET /workflows/{id}` and remaps the new database ids by `config.uid` (`db_node_id`,
  `dbNodeToDrawflowMap`).
- **uids:** `importGraphFromBackend` restores `node.data.uid` from the saved config for every node type; a node
  saved before uids existed gets `db-<database id>`, the same for everyone loading that version. New nodes get a
  UUID. Non-ingestion nodes save their whole `node.data`, so the uid persists from the first save.
- **Newcomers catch up:** a `welcome` with `seq > 0` means the room has history, so the newcomer reloads from the
  database once it is current (after the `saved` that its arrival triggered), then applies the batches it buffered
  meanwhile that are newer than that save. Replays are safe: `node.add` of a known uid updates it, an existing edge
  is not added twice, a missing node is skipped.
- **Concurrent edits:** my edit not yet numbered wins over an older remote op on the same node, edge or field (the
  room will number mine later, so it wins everywhere); a removal always applies.
- **Presence selections now use uids** (a node added since the last save is shown too).
- Ingestion workflows: presence only (open question 4).

Checked in Docker on a duplicate of workflow 2 with two tabs: a drag in either tab moves the node in the other; a
node added through `addOutputNode`, a renamed workflow, a new connection and a Delete all reach the other tab; each
batch is saved about 3 s later by the leader; a tab joining late catches up; at the end the database, tab A and
tab B held the same 5 nodes, positions and 5 edges.

**Deferred from phase 2:**
- Soft locks on a node's settings dialog (§5.3): two people editing the same node's settings at once — the later
  confirm wins the whole node data.
- `agent_workflows.version` (§5.4): one leader saves, so concurrent room saves don't happen; a save from outside a
  room (an editor without collab) can still overwrite.
- Edits made while disconnected are dropped by the catch-up reload on reconnect.
- A node whose HTML is replaced by a remote `node.update` loses listeners bound directly on its elements (realtime
  nodes); the editor's delegated handlers keep working.
- Closing the tab within 3 s of an edit, as the last person in the room, loses that edit (leaving the workflow in
  the app saves it).

### 8.3 Phase 3 as built (2026-11-15) — differs from §6

- **Invites live in SQLite**, not MySQL: `/data/collab.sqlite` on the `gpt-collab` volume (`collab/invites.py`).
  Only the collab service reads them, Python's standard library has SQLite and no MySQL driver, and the hosted
  database never gets the table. Same columns as §6.1; only the SHA-256 of a `cgi_` token is stored.
- **Secret:** the collab container mounts `gpt-collab-secret`, which holds `JWT_SECRET` alone (web's entrypoint writes
  it, `root:1000 0440`, as it does for mcps). It never mounts `gpt-secrets`, which also holds the individual edition's
  admin password. With it the service signs 60-second access tokens for the invite's creator (`collab/tokens.py`).
- **Paths:** the guest page is served at the app's own paths, so nothing in the frontend needs a guest base URL:
  `/` → `/gpt/frontend/index.html`; `/gpt/frontend/*` static (folders `assets/ vendor/ voice/` plus `index.html`,
  `sw.js`, the manifest; fixed extensions; no dotfiles); `/gpt/backend/api/v1/*` the allowlist (`collab/filters.py`);
  `/gpt/collab/ws` and `/gpt/collab/guest` (the invite's workflow id). `config.js` and `voice/config.json` are built
  from the `.example` files; `index.html` gets the guest flags and `collab-guest.js` injected before `api-config.js`.
  Upstream calls to web are HTTP/1.0, so streams (`/live`, run events) pass through as they come.
- **The owner's routes** go through Apache: `/gpt/collab/share` (GET status; POST a pasted public address, https, or
  http on 127.0.0.1 / localhost for local tests) and `/gpt/collab/invites` (GET list, POST create, DELETE `/{id}`
  revoke). They need a session JWT; an invite token is refused there.
- **Guests in a room:** peers carry `role` (`member` / `guest`). The leader that saves is the earliest **member**;
  a guest never saves. A guest's ops are refused (`ops-refused`, `reason: host-away`) while no member is in the room,
  and its editor is read-only with a banner. When the last member leaves, unsaved batches are dropped and the guests
  get `host-away` and reload what the database has. Ops sent to a guest have node data masked (connection secrets →
  `••••`, documents' `path`/`fullPath` removed) and `outputFolder` left out of `meta.update`; a guest may not set
  `outputFolder`. The owner's editor puts back what a guest was never sent (`WorkflowCollabOps.restoreMasked`).
- **Guest page:** `collab-guest.js` reads the token from the fragment, keeps it in `sessionStorage`, removes it from
  the address bar, asks for a display name, and opens the workflow; `auth.js` treats the token as the session (no
  login page, no verification call); no service worker; no setup wizard; no workflow list; Save, Compile, Promote,
  New/Import/Export hidden; `runWorkflow` / `executeWorkflow` refused; `_langgraphRunnerBase` is null.
- **Limits:** a call without a token is not counted as a bad token (the app makes some, e.g. `/models/catalog`, which
  a guest therefore does not get). A refused call does not count against the 10 calls/s.
- **Tunnel:** `cloudflare/cloudflared:2025.8.1`; the address is read from `http://tunnel:2000/quicktunnel` every 10 s.
  The token does not depend on the address, so links survive a tunnel restart if the owner re-copies them with the
  new address (the dialog shows the current one); §6.4's "existing invites stop working" no longer holds.
- **Tested** in the Docker stack with the guest page at `http://127.0.0.1:8791` (a second origin, no tunnel): guest
  drag seen by the owner and saved by the owner's tab (database = owner's canvas); guest refused on other workflows,
  the workflow list, PUT, `/mcp/servers`, `/admin/llm-settings`, `/settings/keys`, `/chat`, `/auth`, PHP files; guest
  `config.js` without credentials; revoke closes the guest at once; the owner leaving pauses the guest. **Not yet
  tested: a real quick tunnel and a second machine** (§11 q2).

## 9. Later

- Relay service (both sides connect outbound; end-to-end encrypted with the key in the link fragment) instead of the
  tunnel, for one-click sharing.
- "Follow" button (lock your view to a peer's `view`).
- Invites in the corporate edition for outside partners.
- Yjs if more editors at once or offline editing is ever needed.

## 10. Tests

- collab service (pytest): auth (JWT, invite, revoked, expired), access check through a fake PHP, op ordering,
  id blocks, locks released on disconnect, save debounce and 409 retry, allowlist (every non-listed path → 403;
  `config.js` → 404), picker filtering, rate limits.
- Editor: every mutation site found in Phase 0 emits exactly one op; remote ops do not echo; two editors in one page
  driven by a fake socket converge to the same document.
- Docker: `docker/tests/collab-test.sh` — stack up, two clients join, ops round-trip, save visible in MySQL; with
  `share` profile, 8080 is not reachable through the tunnel target and `/frontend/assets/js/config.js` returns 404 on
  8791.
- Hosted service: with `GPT_EDITION` unset, `config.js` is byte-identical and the editor loads no collab code
  (extend `docker/tests/edition-test.sh`).

## 11. Open questions

1. ~~Can the editor load without the app shell?~~ No (§12.2); the guest gets the normal page (§6.2).
2. Is the `/quicktunnel` metrics endpoint available in the pinned cloudflared version? If not, the host pastes the URL.
3. Should a guest be able to add a node that uses one of the host's MCP servers (yes in this draft, through the
   filtered pickers), or only rearrange and edit existing nodes?
4. Ingestion and realtime (audio) workflows: in scope for presence; for shared edits and guests, v1 covers agent,
   playbook and code workflows only. Ingestion's 800 ms auto-save and its per-node runs need their own pass.

## 12. Appendix: Phase 0 inventory (2026-11-15)

Line numbers are `frontend/assets/js/workflow-editor.js` at commit `5575a5f7` unless a file is named.

### 12.1 Where the document changes (each needs `_emitOp`)

Drawflow handlers today (`setupEditorEvents`): `connectionCreated` 2627, `connectionRemoved` 2654, `nodeRemoved` 2673,
`nodeCreated` 2689. **No handler** for `nodeMoved`, `nodeDataChanged` or `import`. `_scheduleStructureSave` (13537)
acts only for ingestion workflows.

| Op | Sites |
|---|---|
| `node.add` | `addStartNode` 13554, `addOutputNode` 13569, `addAgentNode` 13597, `addAgentTemplateNode` 9907, `addIngestionNode` 9963, `addPlaybookNode` 10038, `addCodeNode` 10081, `addRealtime{Start,Agent,End}Node` 8324/8397/8703; palette `onDrop` 9771–9869; auto Start in `setupRealtimeCanvas` 8207 |
| `node.remove` | Delete/Backspace 2776 (no confirm, no save), `deleteWorkflowNode` 23321, `deleteNodeById` 23345 |
| `node.move` | single drag: Drawflow `nodeMoved` (unhandled); multi-select drag writes `pos_x/pos_y` directly 3193–3194 (no event) |
| `node.update` via `updateNodeDataFromId` | realtime agent form 8684, documents 9360/9432/9456/9594, code component 10680, Start args 11162, ingestion config 12803, playbook Validate 22172, `saveAgent` fallback 22969; `_stampProviderOnStartNode` 8352 runs **inside** the save |
| `node.update` via direct `.data` writes (no event) | Start prompt 3887, `saveAgent` 22966 / 23025, `syncTemplateToWorkflowNodes` 23275/23283/23294 (bulk over linked nodes) |
| `node.replace` | `_applyStartPorts` 11053 (from `_setStartTrigger`, `_switchStart`, `_refreshStartOption`), `_applyCodeNodeConfig` 11298 (from `showCodeNodeModal`, `_refreshLinkedCodeNodes` — bulk) |
| `edge.add` | user drag (`connectionCreated`); programmatic 11062, 11308; load 14571 |
| `edge.remove` | `removeConnectionProperly` 2494 (dbl-click 2713, Delete 2766); fallback direct `connections.splice` 2521/2533 (no event); invalid ingestion edge auto-removed 2634; rewiring 11056/11303; ports 11061/11307; implicit in `removeNodeId` |
| `meta.update` | name/description 1583/1587 and audio 1823/1826, schedule flag 1595, orchestration 1630, MLflow 1644, audio provider 1829, storage 7650–7651; most set no dirty flag |
| bulk (not ops; a full `doc` resync) | `loadWorkflow` 14159 → `clearWorkflow` (`editor.clear()` 18896, no event) → `importGraphFromBackend` 14345; `_applyImportedWorkflow` 7439; `_reloadAfterSave` 3449 after **every** save |

DOM-only changes (not in the document, so nothing to send): variant re-renders 7686/7720/7753, `updateAgentNodeVisual`
23207, `.node-disabled` 12811/22993. Writes to `getNodeFromId` copies that change nothing: 9537, 14604–14605,
19030–19040 (existing no-ops, left as they are).

No undo/redo, copy-paste or auto-layout exists.

### 12.2 What the editor needs to run

- Loaded by `frontend/index.html` (editor at line 4471) after ~60 scripts: Drawflow (CDN), `api-config.js`,
  `account-store.js`, `auth.js`, `config.js`, `i18n.js`, `mcp-client.js`, `start-options.js`, `robot-owner.js`,
  `playbook-collection.js`, `code-node.js`, `code-components.js`, `decision-routing.js`, `workflow-package*.js`,
  CodeMirror, Pyodide (`assets/js/pyodide.worker.js`, `vendor/pyodide/v0.27.7/`), and more.
- **Unguarded on open/edit:** `Drawflow`, `APP_CONFIG.API_BASE_URL`, `authManager.token` (only auth source,
  `getAuthHeaders` 23385), `StartOptions` (3705 via `_reattachCompiled`), `RobotOwner` (2025 via `_applyRobotLock`),
  `PlaybookCollection` (14339), `CodeComponents` (auth through `chatApp.getAuthHeaders`, code-components.js:72),
  `CodeNode`.
- `init()` calls `GET /agents` (→ `/teams`), `GET /tools`, `GET /workflows` (the list). `loadWorkflow` adds
  `GET /workflows/{id}`, `/robot`, `/workflows/{id}/schedules`, `/workflows/active` (polled every 15 s), and when
  present `/playbooks`, `/mcp/servers*`, `/dispatch/providers`, `/automations`, `/code-components`.
- **Other origins:** the local runner `127.0.0.1:8765` (`_reattachCompiled` on every load; start/stop/health/run-file),
  compiled run servers (URLs from the runner), `/universalfs/` (same origin, outside `/gpt`), voice providers.
- **Runs are browser-driven:** `POST /chat` per agent round (15434), `/workflows/playbook-node/run` (15747),
  `/dispatch/route` (17419), `/workflows/tool-result` (17080), code nodes in Pyodide calling back
  `/workflows/code-node/tool-call` (pyodide.worker.js:638).
- Entry point: `new WorkflowEditor('workflow-canvas','workflow-agents-panel')` + `init()`; a workflow is opened only by
  `loadWorkflow(id)` (no URL parameter exists).

### 12.3 What `GET /workflows/{id}` returns

`WorkflowController::show` → `Workflow::toArray` + `WorkflowGraphRepository::getGraphForFrontend` (438). Node `config`
is the **raw `node.data`, unfiltered**. Sensitive content found:

- vector-store nodes: `config.connection`, including password/mask fields, stored in plain JSON;
- attached documents: `documents[].path` / `fullPath` (storage paths with the user's folder);
- loader `config.path`, top-level `output_folder`, `user_id`, `workspace_id`;
- code nodes: full `code` (may hold inline secrets — the guest edits it anyway, so it stays);
- Start nodes: `start_args` (values typed for the watch tool).

MCP server URLs and headers are **not** in node config (servers are referenced by name/id).

### 12.4 Picker endpoints and sensitive fields

| Endpoint | Sensitive in response | Guest rule (§6.3) |
|---|---|---|
| `/tools` | none | pass |
| `/agents` | others' public/workspace agents with full `instructions` (corporate) | pass; drop owner ids |
| `/me/mcp-servers` | raw `url` (JS needs it truthy; shown as text in the agent MCP tab) | `url` → `"(host)"` |
| POST `/mcp/proxy` | accepts `tools/call` with any arguments | `tools/list` + `server_id` only |
| `/mcp/servers/all-tools` | `server_url`, `server_user_id` | strip |
| `/mcp/servers` | decoded private `headers` (credentials), `url` | never (runner-sync only) |
| `/admin/llm-settings` | raw `api_key` | never (runner-sync only) |
| `/settings/keys` | `masked_key` (last 4), `endpoints`, `system_prompts` | never |
| `/dispatch/providers` | `default_url`, env var names | strip |
| `/providers`, `/models/catalog`, `/workflow-schemas`, `/playbooks` | none | pass |
| `/code-components` | full `code`, `start_trigger.watch.args` | pass (read-only) |
| `/skills` | `owner_name` (others' name or email), `owner_id` | strip |
| `/mcp/host/*` | server `.env` field values | never |

`_syncRunnerEnv` (4047) is the only caller of `/mcp/servers` and `/admin/llm-settings`; it runs on compile/run, which
guests don't have.

### 12.5 Existing bugs found (fixed in `5575a5f7`)

- `updateOutputNodeDisplay` replaced the Output node's data with `{}` on every storage-settings save.
- Both Delete handlers for an unsaved workflow called `clearCanvas()`, which does not exist.

Still open, not fixed (behaviour, not crashes): node moves never mark the workflow dirty; node add/remove/connect on
non-ingestion workflows set no dirty flag; name/description/storage edits set none either. They are saved only by an
explicit Save. Shared edits (phase 2) make the room the saver, which covers them.
