# Workflow collaboration: live cursors and shared edits — design

Status: draft (2026-11-14), not implemented. Container editions only (individual and corporate); the hosted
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
- **Node ids:** Drawflow numbers nodes from a per-tab counter, so two tabs would both create node 12. On join the
  server gives each client a block (`idBase`, 1,000 ids, above the highest id in the document) and the client sets
  `editor.nodeId` to it.
- **Saving:** while in a room, the editor does not call `PUT` itself; `_saveWorkflowImpl` and `_persistIfDirty` send
  `{"t":"save"}` instead. The server saves its copy (§5.4). The Save button still works and shows the `saved` result.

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

- **Share** button in the editor (individual edition, collab enabled) → `POST /gpt/collab/invites {workflow_id, ttl,
  allow_run}` with the host's JWT. The collab service checks access through PHP (`GET /workflows/{id}` with that
  JWT), then stores a row:

  `collab_invites(id, token_hash CHAR(64), workflow_id, created_by, created_at, expires_at, revoked_at NULL,
  allow_run TINYINT, last_used_at NULL)`

  Only the SHA-256 of the token is stored. The token (32 random bytes, base64url, prefix `cgi_`) appears once, in
  the link.
- Link: `https://<tunnel-host>/#cgi_…`. The token is in the **fragment**, so the browser never sends it in a request
  line or `Referer`; the guest page reads it and sends it in the `hello` frame and in an `X-Collab-Invite` header.
- Default TTL 24 h; choices 1 h / 24 h / 7 days. The Share dialog lists active invites with **Revoke**; revoking
  closes the guest's socket at once.
- The guest types a display name the first time (kept in the guest's `localStorage`).

### 6.2 The guest page

Served by the collab service at `/` on 8791 (never through Apache's `/gpt/`):

- `guest.html` loads the editor's own scripts and styles, which the collab service fetches from `web` and serves
  from an **allowlist of static paths** (`frontend/assets/js/workflow-editor.js`, Drawflow, its CSS, the files the
  editor imports — listed in Phase 0). It **never** serves `frontend/assets/js/config.js` or anything outside the
  allowlist; it serves a generated `guest-config.js` instead (`API_BASE_URL` = `/api/v1`, `COLLAB_URL` = `/`,
  `GPT_EDITION` = `'guest'`, no auto-login).
- The editor opens in **guest mode**: only that workflow; no workflow list, no new/duplicate/delete/export/compile,
  no settings, no MCP import.

### 6.3 API allowlist (guest calls)

Guest API calls go to `/api/v1/*` on the collab service. It checks the invite, then forwards an allowed call to PHP
with a 60-second access JWT it mints for the invite's `created_by` user. Anything not on the list gets 403.

| Allowed | Rule |
|---|---|
| `GET /workflows/{id}` | `{id}` = the invite's workflow |
| `GET /workflows/{id}/live`, `GET /workflows/runs/{runId}/events`, `GET /workflows/{id}/executions` | same workflow |
| `POST /workflows/{id}/run-stream`, `POST /workflows/{id}/run` | only when `allow_run`; runs spend the host's keys/credits and use the host's tools (e.g. send mail) |
| Picker lists the editor needs (MCP servers, agents, agent templates, code components, Start options) | **read-only, and the response is filtered to the fields the pickers show** (id, name, description, tool names); no URLs, headers, env, keys |
| `PUT /workflows/{id}` | never from the guest: saves go through the room |

The exact list of picker endpoints and the fields to keep come from Phase 0. Guest edits are still checked by PHP
when the room saves them, with the host's rights.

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
3. **Guests and the tunnel.** Invites, guest page, static and API allowlists, filtered pickers, `allow_run`, `tunnel`
   profile, Share dialog, abuse limits, README section. Done when a second machine, through a quick tunnel, edits the
   host's workflow and cannot reach `config.js`, other workflows or unfiltered resource data.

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

1. Can `workflow-editor.js` be loaded without the rest of the app shell (chat, account store, `mcpClient`)? Phase 0
   answers this; if not, guest mode needs a small shim for what it expects on `window`.
2. Is the `/quicktunnel` metrics endpoint available in the pinned cloudflared version? If not, the host pastes the URL.
3. Should a guest be able to add a node that uses one of the host's MCP servers (yes in this draft, through the
   filtered pickers), or only rearrange and edit existing nodes?
