# New Generation AI Studio

**Design an agent workflow once, debug it live, then compile it for the agent framework you choose:
LangGraph, Google ADK, Microsoft Agent Framework or NVIDIA OO Agents.**

GPT is a self-hostable AI platform built around a **harness**. The harness is the runtime that sits
between people, models and tools: it picks the provider, keeps the keys, calls the tools, runs the
agents and records what happened. Most agent builders *are* one harness: the workflow you draw only
runs inside their engine. GPT works differently. You design and debug in its own interpreter, then a
**compiler** turns the same canvas into ordinary, self-contained Python for one of **four
production frameworks**. You can read that code, keep it and run it without this app.

It brings together:

- 🧠 **A multi-provider harness.** **Claude, OpenAI, Gemini, Grok, DeepSeek, Kimi, GLM** and
  self-hosted OpenAI-compatible models (vLLM, Gemma) behind one API. It adds streaming, tool calling,
  MCP, memory, agents and workflows. Provider keys and endpoints are managed per organisation and per
  user. The same API comes in three implementations: PHP (the reference), TypeScript and Python.
- 🛠️ **A workflow compiler.** A visual editor with an in-browser interpreter, live monitoring and
  four code generators (see [Workflows](#workflows-interpret-to-design-compile-to-ship)).
- 🗣️ **A human‑AI interface.** Chat with compare and verify modes, an artifact pane, realtime
  voice, and a workflow editor where a run's questions and approvals appear in the conversation.
- 📦 **Packaged know‑how.** Skills (Python that runs in your browser), MCP connectors, reusable
  code components, playbooks and automations that tie a workflow to ServiceNow, Outlook or SharePoint.

---

## Contents

- [Three ways to use it](#three-ways-to-use-it)
- [Conversations: one place to talk to every model](#conversations-one-place-to-talk-to-every-model)
- [Workflows: interpret to design, compile to ship](#workflows-interpret-to-design-compile-to-ship)
  - [Single harness vs. compiled harness](#single-harness-vs-compiled-harness)
  - [Design and debug in the interpreter](#design-and-debug-in-the-interpreter)
  - [The building blocks](#the-building-blocks)
  - [Compile to four frameworks](#compile-to-four-frameworks)
- [Model connections](#model-connections)
- [What else it does](#what-else-it-does)
- [Architecture](#architecture)
- [Installation](#installation)
  - [The setup wizard](#the-setup-wizard)
  - [Individual install (Docker)](#individual-install-docker)
  - [Share a workflow with someone else (individual edition)](#share-a-workflow-with-someone-else-individual-edition)
  - [Using Rancher Desktop](#using-rancher-desktop)
  - [Corporate install (Docker on your intranet)](#corporate-install-docker-on-your-intranet)
  - [What the containers leave out, on purpose](#what-the-containers-leave-out-on-purpose)
  - [Manual install (Apache + PHP)](#manual-install-apache--php)
  - [No Apache? Install XAMPP](#no-apache-install-xampp)
  - [1. Backend dependencies](#1-backend-dependencies)
  - [2. Databases](#2-databases)
  - [3. Backend secrets](#3-backend-secrets)
  - [4. Frontend config](#4-frontend-config)
  - [5. First run](#5-first-run)
  - [Other backends (optional)](#other-backends-optional)
- [Security](#security)
  - [What every package does](#what-every-package-does)
  - [Individual package (Docker)](#individual-package-docker)
  - [Corporate package (Docker on your intranet)](#corporate-package-docker-on-your-intranet)
  - [Web-based package (Apache + PHP)](#web-based-package-apache--php)
  - [How skill scripts run: the browser sandbox](#how-skill-scripts-run-the-browser-sandbox)
- [Documentation](#documentation)
- [Tech stack](#tech-stack)
  - [External services depend on the package](#external-services-depend-on-the-package)
- [License](#license)

---

## Three ways to use it

| | **Individual** | **Corporate** | **Hosted service** |
|---|---|---|---|
| **Who it's for** | One person, noncommercial use | A company and its staff | Us, or anyone running a classic web host |
| **How it's delivered** | Docker container on your own machine | Docker container on the company intranet | Apache + PHP + MySQL, no container |
| **LLM access** | Your own provider keys | The company's own provider keys, shared by all staff | Keys configured by whoever runs the server; on our hosted service, a subscription |
| **Admin app** | Not included | Included: manage users, roles, LLM settings, MCP servers and usage | — |
| **Sign-in** | Your own account on your own machine | One account per person, with a single sign-in shared by the app and the admin app | — |
| **What you set up** | Docker, then the [setup wizard](#the-setup-wizard) | Docker on an intranet server, then the same [setup wizard](#the-setup-wizard) | The manual install |
| **Install guide** | [Individual install](#individual-install-docker) | [Corporate install](#corporate-install-docker-on-your-intranet) | [Manual install](#manual-install-apache--php) |

<p align="right"><a href="#contents">↑ Back to contents</a></p>

---

## Conversations: one place to talk to every model

**Conversation** in the sidebar opens three modes. **Chatbot** is the everyday chat: pick a
provider at the top (Claude, DeepSeek, Gemini, Grok, Kimi, OpenAI…) and switch at any time in the
same conversation. Attach documents (PDF, Word, Excel, PowerPoint), speak instead of typing, reuse a
prompt from your library, and let the model call the tools of your MCP servers. The count above the
chat shows how many are available. You can also create sophisticated workflows by describing them in
plain English, French or Spanish, or attach a document to be used as a layout template.
**Verify Response** has a second provider fact-check each answer,
and **Compare Response** sends the same prompt to two providers and shows their answers side by side.
Every conversation is saved and listed in the sidebar.

![The Chatbot: choose a provider at the top, your saved conversations on the left](images/conversations.png)

<p align="right"><a href="#contents">↑ Back to contents</a></p>

## Workflows: interpret to design, compile to ship

A workflow is drawn on a canvas with nodes and the connections between them.

**Nodes**

- **Start** nodes are the entry points: a user prompt, a schedule (cron) or an event such as a new
  Outlook mail. Once compiled, a workflow can also be started by an HTTP call.
- **Agent** nodes call a model on any provider, with their own tools, MCP servers and skills.
- **Code** nodes run deterministic Python.
- **Ingestion** nodes (loader, splitter, vector store) index your documents; agent and code nodes
  then retrieve passages from the vector store to ground their answers (RAG).
- **Playbook** nodes follow a step-by-step procedure written in prose.

**Connections**

- **Fan-out:** one node connected to several runs them **in parallel**.
- **Fan-in:** several nodes connected to one **merge** their results before it runs.
- **Loop:** a connection from a code node's exit back to an earlier node works like a **while**
  statement. The steps repeat until the code node takes its other exit, up to 200 passes by default.
  Loops compile to one file or one file per agent, not to A2A services or swarms.

**Share and compile**

- **Peer design:** a workflow can be shared with other users, so several people design it together.
- **Compiled to Python applications:** the same canvas compiles into a standalone Python app for
  **LangGraph/LangChain**, **Google ADK**, **Microsoft Agent Framework (MAF)** or **NVIDIA OO Agents
  (NOOA)**.

The example below turns a COBOL application into a web application. It maps the code, designs the
new app, then builds the client and the backend in parallel, while the code node named
*Enumerator* loops over a list and converts each item. From the same toolbar you run it, compile it for one of four
frameworks, promote it to a skill or share it.

![A workflow on the canvas: parallel branches, a loop over each item, and the outputs](images/workflows.png)

### Single harness vs. compiled harness

Most agent platforms are **interpreted, single-harness** systems. The workflow is data that their
engine reads at run time, so it runs only where that engine runs, with the features that engine has.
Debugging means reading that engine's logs, and moving to another framework means starting over.

GPT keeps the interpreter for **design time** and adds a compiler for **run time**:

| | Interpreted single harness | GPT |
|---|---|---|
| **Where the workflow runs** | Only inside the vendor's engine | In GPT's interpreter while you design it; anywhere Python runs once it is compiled |
| **Target frameworks** | One | **Four**: LangGraph, Google ADK, Microsoft Agent Framework, NVIDIA OO Agents |
| **What you ship** | A workflow definition that needs the platform | Plain Python packages, plus requirements, `.env.example`, README and ARCHITECTURE.md |
| **Lock-in** | The workflow is tied to the platform | The code is yours: read it, review it, version it, change frameworks later |
| **Debugging** | Whatever the engine logs | Step through in the editor first, then watch compiled runs live through the same event protocol |
| **Testing before production** | Usually in production, on the engine | Run in the browser interpreter, on the server, or compiled on your machine, and compare |
| **Deployment shapes** | Fixed by the platform | One file, one file per agent, or one A2A service per agent |

### Design and debug in the interpreter

The editor (Drawflow canvas) runs the workflow **node by node** while you build it, so you see each
step before compiling anything:

- **Per-node Input, Output and Logs** for every node of a run, and the branch a dispatcher chose (and
  the ones it skipped) drawn on the canvas.
- **Three ways to run the same canvas**: the browser interpreter, the server (`/workflows/{id}/run-stream`),
  and the compiled code on your machine. Running all three is how you check the compiled code does
  what the design did.
- **Live monitoring** of server and scheduled runs: an overlay follows the events as they happen,
  and the run log keeps them for later.
- **Code nodes are tested in the browser.** Their Python runs in a Pyodide worker against your real
  MCP servers, with a harness that checks the code and refuses unsafe modules. The **code assistant**
  writes a node's code and exits from the MCP servers' own tool docs. You review a diff and accept it.
- **Validation before compiling.** Structured outputs (a JSON Schema per node), playbook validation,
  and the compiler refuses what a target can't do, telling you which node and why.

### The building blocks

- **Start** with a prompt, a **schedule** (cron) or an **event**. An event start is a code component
  such as "new Outlook mail", "new ServiceNow job" or "file dropped in a folder"; its exits become the
  Start node's branches. One workflow per user can be *active*: an event worker watches its source and
  starts a run on each event.
- **Agents** on any provider, with their own tools, MCP servers and skills.
- **Dispatchers** route to **one** branch, not all of them. The router is an LLM or a decision model
  (TypeSafe Jev or OpenAI Decisions), with a confidence floor and a catch-all branch.
- **Playbooks** run a step-by-step procedure, written in prose with `#Action` references, as an
  interpreter loop. It includes **human gates**: forms, approvals and hand-offs that show up in the
  conversation, or end the run cleanly when it is unattended.
- **Code nodes** run deterministic Python `run(input, call_tool)` with named exits; only the exit
  taken runs next. The **Code Library** keeps reusable components (Poll Outlook, mail-drop → PDF →
  SharePoint, ServiceNow jobs…) that many workflows link to.
- **Ingestion** nodes (loader → splitter → vector store) and **realtime audio** nodes.
- **Swarm** orchestration as an alternative to a fixed graph.
- **Output** returns the answer, and can save it as HTML or Markdown.

### Compile to four frameworks

From the toolbar, *Compile workflow* offers **LangGraph**, **ADK (Google)**, **MAF (Microsoft)** and
**NOOA (NVIDIA)**. Each one has Setup, Generate, Run, Display Code, Export (zip) and Architecture.

- **Three layouts per target:** a single file, *agents in separate files* (a package), or
  **A2A**, with one Agent-to-Agent server per node and an orchestrator.
- **Self-contained output.** The generated folder needs nothing from GPT at run time: no database,
  no backend and no app imports. It carries its own MCP client, code-node harness, playbook
  interpreter and decision-model adapters. Per-server URLs and headers come from its `.env`
  (`MCP_URL_<SLUG>`, `MCP_HEADERS_<SLUG>`).
- **Same behaviour on every target.** Code nodes, MCP tools, dispatcher routing, playbook gates,
  skills as pipeline steps, and listening for scheduled or event starts are emitted for each
  framework. Where a target can't do something yet (swarms outside LangGraph, for example), the
  compiler says so instead of producing code that half-works.
- **One run contract.** Every compiled workflow can serve the same event protocol
  ([`run-protocol-v1.json`](backend/schema/run-protocol-v1.json)): SSE, replay, `POST /listen`.
  The editor monitors a compiled run exactly as it monitors an interpreted one.
- **Runs on your machine.** A small local runner (127.0.0.1:8765) installs the frameworks and runs
  the code as *you*, so a workflow can read your files and ask you questions mid-run.
- **Over HTTP:** `GET /api/v1/workflows/{id}/generate-python` (LangGraph), `generate-adk`,
  `generate-maf`, `generate-nooa`, with `?modular=1`, `?a2a=1`, `?format=zip`.

<p align="right"><a href="#contents">↑ Back to contents</a></p>

---

## Model connections

The chatbot and the workflows connect **directly** to every model source: there is no middle layer
between GPT and the provider. Compiled workflows do the same from their own folder.

<p align="center"><img src="images/model-connections.svg" width="850" alt="The chatbot and workflows connect directly to the LLM providers, the decision-model providers and GitHub Copilot"></p>

- **LLM providers:** Claude, OpenAI, Gemini, Grok, DeepSeek, Kimi, GLM and self-hosted
  OpenAI-compatible models (vLLM, Gemma). They answer in conversations, Verify, Compare and agent
  nodes. Keys are set per organisation and per user, and each provider can point at a gateway endpoint.
- **Decision-model providers:** TypeSafe **Jev** and **OpenAI Decisions**. A dispatcher uses one to
  choose its next branch, as an alternative to an LLM router. Their keys are kept with the LLM keys
  (Settings → LLMs and Decision API Keys).
- **GitHub Copilot:** reach the models through a GitHub Copilot plan instead of provider keys, so
  model use is billed and governed by Copilot. The choice is made in the setup wizard or in Settings,
  and covers the whole app and compiled workflows. GPT keeps running the tools; Copilot only answers.

<p align="right"><a href="#contents">↑ Back to contents</a></p>

---

## What else it does

- **One chat API, many providers.** Keys and models are managed in the database (organisation-wide
  plus per user), and an admin or user can point a provider at a gateway endpoint.
  Responses stream over SSE.
- **Compare and verify.** Ask several models at once and compare or merge their answers, or have one
  model check another's.
- **Memory.** User memory is injected into each chat and kept up to date automatically after
  conversations, with history and revert.
- **Attachments.** Word, PowerPoint, Excel and PDF files are converted to Markdown in the browser,
  so any model can read them.
- **Skills.** Folders with a `SKILL.md` and Python scripts, run in the browser (Pyodide/WASM) against
  your local folder. The model picks the right skill from your intent. Skills can be imported from a
  folder, a zip or GitHub, repaired (self-healing) and optimised. Open a skill to edit it in place:
  Markdown shows as a formatted single pane (Show source for the raw text) when it round-trips cleanly,
  otherwise as a Markdown pane with a Why? note; scripts open in a code editor; the SKILL.md header is
  a form; Changes to be saved lists every edit before it is written. The editors load from a CDN:
  Milkdown from esm.sh on first use, CodeMirror 5 from jsDelivr. Another user's public skill opens
  read-only.
- **MCP.** Connect servers for everyone or per user, test their tools from *Libraries → MCP Servers*, sign in to
  accounts (device code or browser), and display MCP Apps in a sandboxed frame.
- **Artifacts.** HTML, Mermaid and SVG render in a side pane next to the chat.
- **Realtime voice.** Hume EVI, Grok realtime and Gemini Live, plus dictation.
- **Automations.** Packages a ServiceNow catalog item and flow with a GPT playbook and workflow, with
  a drift check and a dev/test install.
- **Publishing.** Playbooks can be published to a robot account that runs them unattended.
- **Accounts.** Passkeys, app keys, plans and subscriptions, plus Firebase social login in the
  web-based and corporate packages (the individual package is built without Firebase). The interface
  is in English, French and Spanish.

<p align="right"><a href="#contents">↑ Back to contents</a></p>

---

## Architecture

```mermaid
graph TD
    User(["👤 User"])

    subgraph UI["🗣️ Human-AI Interface · frontend"]
        direction LR
        Chat["Chat UI"]
        Voice["Realtime Voice"]
        Flow["Workflow Editor"]
    end

    subgraph Harness["🧩 Harness · backend /api/v1"]
        direction LR
        Auth["Auth"]
        Resolver["Provider Resolver"]
        Exec["Tools · MCP · Agents · Workflows"]
    end

    subgraph Know["📦 Packaged Know-how"]
        direction LR
        SkillsK["Skills · Python"]
        ToolsK["MCP tool servers"]
        Integ["Integrations"]
    end

    Providers["🤖 Claude · OpenAI · Grok · Gemini<br/>DeepSeek · Kimi · GLM · self-hosted"]
    Store[("🗄️ MySQL · keys, contexts")]
    Secrets["🔑 backend/.env"]
    Runner["🐍 Local runner · 127.0.0.1:8765<br/>runs compiled workflows"]

    User --> UI
    UI -->|"SSE / REST"| Harness
    Harness --> Providers
    Exec --> Know
    Resolver -.->|keys| Store
    Auth -.-> Store
    Harness -.-> Secrets
    Flow -->|"LangGraph · ADK · MAF · NOOA package"| Runner
    Runner --> Providers
```

The harness has three interchangeable implementations behind the same `/api/v1` contract: **PHP**
(the reference), **TypeScript** and **Python**. Compiled workflows do not run in any of them — the
editor writes a self-contained Python package into your local folder and a **local runner** executes
it as your user, which is what lets a workflow read your files and ask you questions mid-run.

Repository layout:

```
gpt/
├── backend/            PHP 8.1+ API (front controller at /api/v1) — the reference implementation
│   ├── src/                controllers, services (LLMProviderResolver, …), AgentTeam, middleware
│   │   ├── AgentTeam/      workflow interpreter (GraphWorkflowRunner) and the compilers:
│   │   │                   LangGraph, ADK, MAF, NOOA + shared runtime, package, A2A,
│   │   │                   playbook and run-server emitters
│   │   ├── Playbook/       playbook interpreter and human gates
│   │   └── CodeComponent/  the Code Library
│   ├── bin/                event worker (active workflows, schedules)
│   ├── config/             ai_config.php (reads backend/.env), load_env.php
│   ├── schema/             chatbot.sql, migrations, run-protocol-v1.json (event contract)
│   └── .env                secrets (gitignored; copy from .env.example)
├── backend_typescript/ Node/TypeScript port of the same API (port 3001)
├── backend_python/     FastAPI port of the same API (port 3002)
├── langchain_runner/   source of the local Python runner; installed into your chosen
│                       folder by the setup wizard, or by `python3 setup.py`
├── frontend/           static HTML/CSS/JS (no build step), served by any web server
│   ├── assets/js/          config.js (gitignored), chat, voice, workflow editor
│   └── voice/              voice PWA + config.json (gitignored)
├── docker/             images and entrypoints for the containers below, and their tests
├── compose.yaml        the Docker stack (individual edition)
├── compose.corporate.yaml  overlay for the corporate edition (admin app, login service)
├── scripts/            maintenance scripts (vendoring Pyodide, cache-buster check)
├── utils/              browser audio helper for voice
├── images/             README illustrations
└── docs/               design specs and plans
```

The Docker stack (`compose.yaml`) runs these containers:

| Container | Role |
|---|---|
| `web` | Apache + PHP: the app, the API and, in corporate, the admin app and login service |
| `db` | MySQL |
| `worker` | the event worker: active workflows and schedules |
| `mcps` | hosts the MCP servers imported in the app (localhost:8790) |
| `collab` | workflow collaboration: who has a workflow open, their cursors and selections (localhost:8791) |
| `tunnel` | optional (`--profile share`): a Cloudflare quick tunnel to `collab`, to design with someone outside |
| `backend-node`, `backend-python` | optional (`--profile node`, `--profile python`): the other two API implementations |

- **LLM provider keys live only in the database** (`system_llm_settings` global, `user_api_keys`
  per‑user), resolved by `LLMProviderResolver` — never in committed files.
- **The Jev key** (TypeSafe's dispatcher router) is stored the same way — the `jev` row of
  `system_llm_settings` (gpt_admin → LLM settings) or per user in Settings → LLMs and Decision API Keys; the
  user's key wins. The backend does not read it from `.env`. Compiled workflows read
  `TYPESAFE_API_KEY` from the runner environment, which the workflow editor fills from the stored key.
- The backend uses **two MySQL connections**: a primary `chatbot` DB (auth, contexts,
  provider settings) and a residual `portfolio_manager` connection inherited from the app this was
  derived from (documented in `docs/HARDENING.md`, which is not published — see *Documentation* below).

<p align="right"><a href="#contents">↑ Back to contents</a></p>

---

## Installation

The individual and corporate installs are the same Docker stack and use the
same setup wizard. They differ in two ways: where the server runs (your own
computer, or a server on your company's intranet), and the **admin app**, which
comes only with the corporate package.

### The setup wizard

The wizard opens over the app on first use. Its steps:

1. **Language.** English, French or Spanish; the rest of the wizard follows it.
2. **Welcome.** A short overview of what comes next.
3. **A local folder.** Everything the app reads or writes lives there
   (`skills/`, `outputs/`, `python/`).
4. **API keys** (individual install only). Enter a key for each provider you want: Claude, OpenAI,
   Gemini, Grok, DeepSeek, Kimi, GLM or a self-hosted model. You pay each provider directly. The
   containers ship without any keys, and chat does nothing until at least one is entered. You can
   change them later in *Settings*.
5. **Install.** Install the app on your computer (PWA), so it opens in its own window.

On a corporate install the admin account is created by the setup wizard of the admin app
(`gpt_admin`) on its first visit, and the admin enters the company's keys there or in *Settings*.
The app's wizard then skips the API-keys step.

### Individual install (Docker)

For one person on their own computer.

**You need:** Docker Desktop, [Rancher Desktop](#using-rancher-desktop) or
Docker Engine + Compose v2, and your own LLM provider keys.

1. **Get the files and start the app.**

   ```bash
   git clone https://github.com/didierphmartin/gpt.git && cd gpt
   docker compose up -d --build
   ```

   Copy `.env.example` to `.env` first if you want a different port, database
   credentials or admin email.

2. **Open it.** Go to **http://localhost:8080/gpt/**. There is no sign-in
   screen: the app signs you in, and only for pages on this computer. It
   listens on localhost only; to reach it from other machines, set
   `GPT_BIND=0.0.0.0` in `.env`. Automatic sign-in then turns off, and you sign
   in as `admin@localhost` with the password from
   `docker compose exec web grep GPT_AUTO_PASSWORD /run/gpt/secrets.env`.

3. **Run the [setup wizard](#the-setup-wizard).** Choose a local folder and enter
   your own keys.

4. **Optional: install the local runner** if you want to run compiled
   workflows. See *First run* below.

MCP servers you import in the Docker app are kept in the named volume `gpt-mcps`
(shown by Docker as `gpt_gpt-mcps`, because compose adds the project name as a prefix) and start by themselves, also after a restart or a rebuild of the stack.

By default they live in that volume. To keep them in a folder
instead, create the folder first (Docker would create a missing one owned by
root, which uid 1000 cannot write), make it writable by uid 1000, and set
`MCPS_STORE` to its absolute path. Only a bare name is taken as a
volume name (a path such as `./x` is a bind mount), and `~` is not expanded, also not in a `.env` file:

```bash
mkdir -p $HOME/Documents/synergyAI/mcps-docker
MCPS_STORE=$HOME/Documents/synergyAI/mcps-docker docker compose up -d
```

Do not point it at the dev app's own `<SynergyAI>/mcps/` folder: its servers
have macOS virtual environments, and the container refuses existing folders.

Servers that read source code (codemap) see it read-only at `/sources` in the
MCP container. By default that is the host folder `~/Documents/synergyAI/sources`;
Docker creates it empty if it is missing. On macOS the folder must be in Docker
Desktop's shared paths (`/Users` is shared by default). To use another folder,
set `CODEMAP_SOURCES` to its absolute path, for example in a `.env` file next to
`compose.yaml` (`~` is not expanded there). Then use container paths in codemap,
e.g. `CODEMAP_PROJECTS=carddemo=/sources/carddemo/app`:

```bash
CODEMAP_SOURCES=/Users/you/code/my-apps docker compose up -d
```

Back up the volume with:

```bash
docker run --rm -v gpt_gpt-mcps:/m -v "$PWD":/b alpine tar czf /b/mcps-backup.tgz -C /m .
```

The `gpt_` prefix is the compose project name (the checkout folder's name, `gpt`
by default); check with `docker volume ls`.

Skills you create or import in the Docker app are kept in the `gpt-skills`
volume (public or private, per person), so they survive a rebuild and need no
local skills folder (runs still write their results to your local folder's
`outputs/`). Exporting a skill together with its Python libraries needs
Python 3 and pip on the server; the Docker image already has them.

### Share a workflow with someone else (individual edition)

Two people can edit one workflow at the same time and see each other's mouse
and changes. On one machine (or a corporate install) it works as soon as both
open the workflow. To invite someone who has their own install, or none:

1. Start the tunnel (a Cloudflare quick tunnel: no account, a random
   `https://….trycloudflare.com` address):

   ```bash
   docker compose --profile share up -d tunnel
   ```

2. Open the workflow, click **Share**, pick how long the link works (1 hour,
   24 hours, 7 days), click **Create link** and send it. The guest opens it in
   a browser and types a name.
3. **Revoke** in the same dialog ends a link at once. Stop sharing with
   `docker compose stop tunnel`.

A guest can move, add, connect and configure nodes of that one workflow. A
guest cannot run it (they follow your runs with Monitoring), save it while you
are away, open your other workflows, or see your keys, passwords and folders.
Your browser saves the guest's changes, so keep the workflow open while you
share it.

The tunnel's address changes each time it starts; open Share again for links
with the new address (existing links keep working with it). To use another
tunnel (Tailscale Funnel, ngrok, a named Cloudflare tunnel), point it at
`127.0.0.1:8791` and paste its address in the Share dialog. **Never point a
tunnel at 8080**: the page there signs anyone in as you.

### Using Rancher Desktop

Rancher Desktop runs both Docker installs above, once it is set up for the
`docker` command:

1. **Windows only, before installing:** Rancher Desktop needs WSL2 and does
   not install it — run `wsl --install` in an admin terminal and reboot first.
2. **Start Rancher Desktop first,** every time, and wait until it has finished
   starting before any `docker compose` command. Otherwise `docker` cannot
   reach the engine.
3. **Engine:** Preferences → **Container Engine** → **dockerd (moby)**, then
   wait for the restart to finish. With **containerd**, `docker compose` fails
   with `unable to get image 'gpt-web'`.
4. **PATH:** Preferences → **Application** → **Environment** (**Path** in some
   versions) → automatic. Rancher's `docker` and `docker compose` live in
   `~/.rd/bin`. Open a new terminal afterwards.
5. **Context:** `docker context ls` should mark `rancher-desktop` with `*`;
   if not, run `docker context use rancher-desktop`.
6. **Check:** `docker info` shows a `Server:` section and
   `docker compose version` prints v2.x. Then run `docker compose up -d --build`.

Kubernetes is not needed (Preferences → **Kubernetes** → off). If the build or
MySQL runs out of memory, give the VM 4 GB or more (Preferences →
**Virtual Machine**, or **WSL** on Windows).

### Corporate install (Docker on your intranet)

For a company. The server runs on your intranet, and your staff use it from
their browsers. The steps are the same as the individual install, plus the
choices a shared server needs.

The corporate package also includes the **admin app** (`gpt_admin`), which is
not part of this repository or the individual package. The people who manage the
installation use it to:
- create and manage user accounts;
- assign roles and control which features each role gets;
- configure LLM providers and settings;
- add MCP servers (connections to external tools) for everyone or for
  particular users;
- follow token usage and costs, per user and for the whole company.

**Sign-in and access.** The corporate package also includes a **login
service** that gives the app and the admin app one shared sign-in:
- **Every user signs in.** Each person gets their own account, and nobody can
  use the app without signing in. That way every conversation, setting and
  token counted belongs to a named user.
- **One account for both apps.** A single sign-in works for the app and the
  admin app, so admins don't need a second password.
- **Only admins reach the admin app.** Other users who sign in get the app
  only.

We send you the admin app and the login service with your corporate package.

**You need:**
- An intranet server (Linux recommended) with Docker Engine + Compose v2.
- Your company's own LLM provider keys.

1. **Get the files and choose your settings.**

   ```bash
   git clone https://github.com/didierphmartin/gpt.git && cd gpt
   cp .env.example .env
   ```

   Edit `.env` before the first start. The database passwords are created
   from it:
   - Replace `MYSQL_PASSWORD` and `MYSQL_ROOT_PASSWORD` with strong passwords.
   - Change `GPT_PORT` if 8080 is already in use on the server.
   - Set `GPT_ADMIN_SRC` and `GPT_LOGIN_SRC` to where you unpacked the admin
     app and the login service from your corporate package.

2. **Build the corporate images and start the app.** The admin app and the
   login service are built into their own images first, then the corporate
   overlay adds them to the stack:

   ```bash
   set -a; . ./.env; set +a
   docker build -t gpt-web-base:latest  -f docker/web/Dockerfile .
   docker build -t gpt-admin-dist:latest -f docker/gptadmin/Dockerfile "$GPT_ADMIN_SRC"
   docker build -t gpt-login-src:latest  -f docker/login/Dockerfile    "$GPT_LOGIN_SRC"
   docker compose -f compose.yaml -f compose.corporate.yaml up -d --build
   ```

   The containers restart on their own when the server reboots.

3. **Open the admin app** (`gpt_admin`) from any machine on the intranet. On
   its first visit, its setup wizard creates the admin account, once. Enter
   the admin's email and a password; this account signs in to both the app
   and `gpt_admin`.

4. **Enter the LLM keys.** In `gpt_admin`, enter the company's own provider
   keys. They apply to every user on the server, and you can see usage in
   `gpt_admin`. Users then open the app at
   `http://<server-name>:8080/gpt/`; its [setup wizard](#the-setup-wizard)
   skips the API-keys step.

5. **Create your staff's accounts.** Sign in to `gpt_admin` with the admin
   account and add one account per person. Only the admin can create
   accounts; nobody can sign themselves up.

6. **Give your staff the address.** Each person signs in with their own
   account from their own browser. Anyone who runs compiled workflows
   installs the local runner on *their own* computer (see *First run* below),
   because workflows run on the user's machine, not on the server.

We recommend putting the server behind your company's HTTPS reverse proxy, so
passwords and conversations are encrypted on the network.

### What the containers leave out, on purpose

These apply to both Docker installs:

- **The local Python runner.** Compiled workflows run as *you*, on *your*
  machine, so they can read your files and ask you questions mid-run. Your
  browser is on the host either way, so it still reaches the runner at
  127.0.0.1:8765 — install it from the app's setup wizard exactly as described
  below in *First run*.
- **Browser Skills.** They execute as Python in your browser against a folder
  you grant. Nothing server-side to package.
- **LLM keys.** Your provider keys are set up in the wizard (or in
  `gpt_admin` on a corporate install) and stored in the database. They never go in an image or an
  environment variable.

**Handy commands**

```bash
docker compose logs -f web            # follow the backend log
docker compose down                   # stop, keep the database
docker compose down -v                # stop and DELETE the database
docker compose --profile node up -d   # also start the TypeScript backend (3001)
docker compose --profile python up -d # also start the FastAPI backend (3002)
```

The `node` and `python` profiles bind-mount `./backend_typescript` and
`./backend_python` respectively, so — unlike the default `db`/`web` stack,
which builds from self-contained images — they do require the clone to live
somewhere Docker Desktop is allowed to share (on macOS, your home directory by
default).

> **The database is seeded only once.** `backend/schema/chatbot.sql` and
> `docker/db/02-seed.sql` are baked into the `db` image at build time (see
> `docker/db/Dockerfile`) and copied into `/docker-entrypoint-initdb.d/`, which
> MySQL only runs on an empty data volume. So editing either file needs
> `docker compose up -d --build` (to rebuild the image with the new file) *and*
> `docker compose down -v` first (to clear the volume so the init scripts run
> again) — either alone will appear to ignore your change.

Run `./docker/tests/run-all.sh` to verify the whole stack end to end after a
change. It runs in its own `gpt-test` compose project on port 18080, so it
never touches a real install's stack or its data -- but it does run
`docker compose down -v` inside that project, so don't point `COMPOSE_PROJECT_NAME`
or `GPT_PORT` at anything you care about when invoking it.

### Manual install (Apache + PHP)

This is how our hosted service runs: directly on Apache + PHP + MySQL, with no
container. Use it to install on a hosted web server, or if you already run
Apache and MySQL and prefer to install the parts yourself.

**Essential setup for skills.** Skills run Python in the browser with
Pyodide, which the app serves itself. Run `scripts/vendor-pyodide.sh` once
after cloning (it fetches `frontend/vendor/pyodide/`, which is not in git).
When you deploy to a web server, upload `frontend/vendor/pyodide/` too.
Exporting a skill with its libraries needs Python 3 and pip on the server.
Without `SKILLS_DIR` skills live in your chosen local folder; the Docker app
sets it to the `gpt-skills` volume.

**Prerequisites**

| | Needed for | Notes |
|---|---|---|
| PHP 8.1+ · Composer · MySQL | the backend | any of the three backends needs MySQL |
| A web server | serving `frontend/` and the PHP backend | see *No Apache?* below |
| Python 3.10+ | compiled workflows (LangGraph / ADK / MAF / NOOA) | optional, installed from the app |
| Node.js 18+ | only for the TypeScript backend | optional |

### No Apache? Install XAMPP

XAMPP bundles Apache, MySQL (MariaDB) and PHP in one installer — the shortest path if you have none of them.

1. Download it from [apachefriends.org](https://www.apachefriends.org/) and install.
2. Start **Apache** and **MySQL** from the XAMPP control panel.
3. Clone this repo into XAMPP's web root so it is served at `/gpt`:

```bash
# macOS
cd /Applications/XAMPP/xamppfiles/htdocs && git clone https://github.com/didierphmartin/gpt.git
# Windows:  C:\xampp\htdocs      Linux:  /opt/lampp/htdocs
```

4. The app is then at `http://localhost/gpt/frontend/index.html`.

Already have Apache/nginx? Serve the repo so the frontend reaches the backend at `/gpt/backend` (that
default lives in `frontend/assets/js/api-config.js`), or point the app at a Node/Python backend instead — see
*Other backends* below.

### 1. Backend dependencies

```bash
cd backend && composer install
```

### 2. Databases

gpt uses **two** MySQL connections. The schema dump creates the first:

```bash
mysql -u <user> -p -e 'CREATE DATABASE netfo587_chatbot'
mysql -u <user> -p netfo587_chatbot < backend/schema/chatbot.sql   # 55 tables
```

- **Contexts DB** (`netfo587_chatbot`) — everything gpt owns: users, agents, workflows, playbooks,
  app keys, `system_llm_settings`.
- **Main DB** — gpt was derived from another product and still reads a few of its tables. That schema
  is not included. Point `DB_*` at that database if you have it; otherwise point it at the contexts DB
  so the app boots, and expect the handful of features reading those tables to be inert.
  See [`backend/schema/README.md`](backend/schema/README.md).

### 3. Backend secrets

```bash
cp backend/.env.example backend/.env
```

`backend/config/load_env.php` **refuses to boot** until these ten are filled in:

```
DB_HOST  DB_NAME  DB_USER  DB_PASS
CTX_DB_HOST  CTX_DB_NAME  CTX_DB_USER  CTX_DB_PASS
JWT_SECRET  APP_KEY_SECRET          # openssl rand -hex 32
```

Everything else in that file is optional and documented inline — blank simply leaves the feature off.

**LLM provider keys do not go here.** They are rows in `system_llm_settings` in the contexts DB, edited
in the app under *Admin → LLM settings*.

### 4. Frontend config

```bash
cp frontend/assets/js/config.example.js frontend/assets/js/config.js
cp frontend/voice/config.example.json   frontend/voice/config.json
```

Fill in the Firebase web config (needed only for social login in this web-based install). Both
files are gitignored. Note that anything placed here is **served to the browser** — it is not a
secret store.

### 5. First run

Open `http://localhost/gpt/frontend/index.html` and sign in. The [setup wizard](#the-setup-wizard) asks for a
**local folder**; enter your provider keys in *Settings*. Everything the app reads or
writes lives in that folder (`skills/`, `outputs/`, `python/`).

The wizard also installs the Python runner into `<your folder>/python/`. To finish it — a browser cannot
create a virtual environment — run once, in that folder:

```bash
cd <your folder>/python
python3 -m venv .venv && ./.venv/bin/pip install -r requirements.txt
```

Then start the runner from the same folder, and leave it running:

```bash
./.venv/bin/python main.py          # NOT bare python3 — the venv holds the frameworks
```

To have it start at login instead (macOS): `python3 setup.py --launchagent` from `langchain_runner/`.

Compiled workflows need that runner: your machine executes them, not the web server. Browser-only
storage (OPFS) therefore cannot host them — chat and browser-side Python skills still work.

### Other backends (optional)

The PHP backend is the reference implementation. Two ports exist and speak the same API; pick one in
*Settings → Account*, which sets the base URL from `frontend/assets/js/api-config.js`.

```bash
# Node.js — http://localhost:3001
cd backend_typescript && npm install && cp .env.example .env && npm run dev

# Python — http://localhost:3002
cd backend_python && python3 -m venv .venv && ./.venv/bin/pip install -r requirements.txt
cp .env.example .env && ./run.sh
```

Both read the same two databases and must share `JWT_SECRET` and `APP_KEY_SECRET` with the PHP backend,
or a session issued by one is rejected by the other.

<p align="right"><a href="#contents">↑ Back to contents</a></p>

---

## Security

The app ships in three packages. They share the same protections, and each package adds its own
rules for who can sign in and where it listens.

### What every package does

- **Every backend call needs a session.** This applies to the PHP, Node.js and Python backends, which
  apply the same rules, so you can switch between them. Only a short list of calls works without a
  session: the sign-in routes of the package, the scheduler and voice (EVI) webhooks (which carry
  their own tokens), the MCP app frame (which needs a ticket) and the health check.
- **MCP apps open with a ticket.** An MCP app runs in an iframe, which cannot send the session
  header. The page first asks `POST /mcp/app-ticket`, which needs the session. It gets a ticket that
  opens one server and one resource for 120 seconds, signed with HMAC under the session secret.
  `GET /mcp/app` refuses a request without a ticket.
- **Provider keys are encrypted in the database.** The LLM and voice keys entered in the app are
  never sent to the page; the backend uses them for you. Voice keys written in
  `frontend/assets/js/config.js` are the exception: the browser reads that file.
  - When `API_KEYS_SECRET` is set, keys are sealed with AES-256-GCM under that secret, which is used
    only for that. This covers the admin's keys (`system_llm_settings`) and each user's own keys.
  - Before this change, admin keys were stored in the clear, and user keys were encrypted (AES-CBC)
    under `JWT_SECRET`, so rotating the session secret made every stored user key unreadable. The two
    secrets are now independent: you can rotate `JWT_SECRET` and keep your keys.
  - Old formats are still read, so keys stored before the change keep working.
  - The PHP, Node.js and Python backends read and write the same format; a shared test vector checks
    it.
- **Other websites cannot call the API.** The app's pages and its PHP API are served from one origin,
  so they need no CORS header, and none is sent: a page on another site cannot read the API's answers.
  - The Node.js and Python backends run on their own ports (3001, 3002). They answer a page on this
    computer (`localhost`, `127.0.0.1`) calling them on this computer, and no other site.
  - To let a partner site call the API from its pages, list its exact origin in
    `CORS_ALLOWED_ORIGINS` (comma-separated, for example `https://partner.example`). All three
    backends read it. Avoid `*`: it lets every site read the answers of a signed-in user's requests.

### Individual package (Docker)

For one person on their own computer. There is no sign-in screen: the app is reachable from this
computer only, and signs you in by itself.

- **Listens on this computer only.** The app is published on `127.0.0.1:8080`, and the optional
  Node.js and Python backends on `127.0.0.1` too. Other machines on your network cannot reach it.
- **Automatic sign-in, for pages on this computer only.** The page gets its session from
  `POST /auth/local-session`. The backend gives one only when the `Host` is a loopback address and the
  browser reports a same-origin request (`Sec-Fetch-Site`) with a matching `Origin`. A program that
  is not a browser can forge those headers. That is why automatic sign-in works only while the port
  is bound to loopback.
- **No credential in the page.** `config.js` holds no password and no token, and the startup log
  says where the password is kept instead of printing it. The session token is kept in the browser
  and sent with every call.
- **No other way in.** The sign-in routes (login, register, Firebase, WebAuthn, setup) answer `404`.
  Only `local-session` and the calls listed above work without a session.
- **No framing by other sites.** The app cannot be framed by another site (`frame-ancestors
  'self'`), and, as in every package, other websites cannot call the API.
- **Published on the network.** Setting `GPT_BIND=0.0.0.0` in `.env` lets other machines reach the
  app. Automatic sign-in then turns off, and you sign in as `admin@localhost` with the password from
  `docker compose exec web grep GPT_AUTO_PASSWORD /run/gpt/secrets.env`.
- **MCP gateway.** The `mcps` container is published on `127.0.0.1:8790` only. It refuses a `Host` or
  `Origin` that is not local, which blocks DNS rebinding and requests other sites could send without
  a preflight. Set `MCPS_ALLOWED_HOSTS` to allow more host names. The MCP servers you import run in
  that container, which mounts only its own token, never the app's secrets.
- **Provider keys.** The container generates `API_KEYS_SECRET` on its first start and keeps it, with
  the other generated secrets, in the `gpt-secrets` volume. At each start,
  `docker/rekey-api-keys.php` re-seals any key still in an old format. It can run any number of
  times, and it leaves alone any key it cannot read.
- **Back up the `gpt-secrets` volume.** Without `API_KEYS_SECRET`, the stored keys cannot be
  decrypted, and you would have to enter them again.

### Corporate package (Docker on your intranet)

For a company's staff, from their own browsers. Everyone signs in, through the corporate login
service.

- **Listens on the network.** The corporate compose file publishes the app on every interface
  (`0.0.0.0`), since staff reach it from their machines. Set `GPT_BIND` to restrict it. Put the server
  behind your company's HTTPS reverse proxy, so passwords, sessions and conversations are encrypted
  on the network.
- **One sign-in, through the login service.** Every session comes from the login service, which
  also signs in to the admin app (`gpt_admin`). The app's own credential routes refuse to issue a
  session (`403`, "This installation signs in through its login service").
- **No self sign-up.** Only an admin creates accounts, in `gpt_admin`. Only admins reach `gpt_admin`;
  other users get the app only. Every conversation, setting and token count belongs to a named user.
- **Other websites cannot call the API.** No other origin is allowed unless you list it in
  `CORS_ALLOWED_ORIGINS` in `.env`; Docker passes it to every backend. The admin app and the
  login service are served from the same origin as the app and need nothing there.
- **MCP gateway and provider keys** work as in the individual package: the gateway listens on the
  server's `127.0.0.1:8790` only, `API_KEYS_SECRET` is generated on first start, and existing keys
  are re-sealed at each start. Back up the `gpt-secrets` volume.

### Web-based package (Apache + PHP)

For a hosted web server, or an Apache and MySQL you already run. This is how our hosted service
runs.

- **Sign-in screen.** Users sign in with email and password, Firebase or a passkey (WebAuthn). On
  our hosted service, registering needs a subscription.
- **You secure the server.** There is no container: serve the app over HTTPS, and keep
  `backend/.env` out of the web root's reach (the repository's `.htaccess` files deny it).
- **Secrets in `backend/.env`.** `JWT_SECRET` and `APP_KEY_SECRET` are required (the backend refuses
  to boot without them). If you run the Node.js or Python backend too, they must share these
  secrets with the PHP backend.
- **Provider keys.** `API_KEYS_SECRET` is optional. Generate one with `openssl rand -hex 32` and add
  it to `backend/.env` (and to the other backends' `.env`).
  - With it, keys are sealed under it from then on. Keys already stored keep working and are
    re-sealed when they are saved again. To re-seal them all at once, run
    `php docker/rekey-api-keys.php` with `MYSQL_HOST`, `MYSQL_DATABASE`, `MYSQL_USER` and
    `MYSQL_PASSWORD` set for the database.
  - Without it, keys are stored as before: admin keys in the clear, user keys under `JWT_SECRET`.
  - Back up `API_KEYS_SECRET` with your other secrets. Without it, sealed keys cannot be decrypted.
- **Other websites cannot call the API.** List a partner site that must call it in
  `CORS_ALLOWED_ORIGINS`, in `backend/.env` and in the `.env` of any Node.js or Python backend you run.
- **No MCP gateway container.** The backend connects to the MCP servers you register by their URL;
  importing a server to run it locally is a Docker feature.

### How skill scripts run: the browser sandbox

![Skill scripts run on your computer, inside the browser sandbox: the backend only passes the tool call on](images/browser-sandbox.svg)

A skill's Python scripts never run on the web server or as a native process on your machine. They run
**in your browser**, in [Pyodide](https://pyodide.org/) 0.27.7: CPython 3.12 compiled to WebAssembly.
Pyodide is served by this app from `frontend/vendor/pyodide/` (`scripts/vendor-pyodide.sh`), not
from a CDN.

When the model calls `run_skill_script`, the backend does not execute anything. It sends a
`client_tool_call` event to the browser. The browser runs the script and sends the result
(stdout, stderr, exit code, output files) back to the model in the next request.

**What the sandbox prevents.** WebAssembly code runs inside the browser's own sandbox, under the
same rules as any web page:

- **No access to the operating system.** The script cannot start processes, load native libraries
  or call the OS. `subprocess`, `os.system` and C extensions that were not compiled to WebAssembly
  do not work.
- **No raw network sockets.** HTTP goes through the browser's `fetch`, so the browser's
  same-origin and CORS rules apply. A skill that declares `fetches_urls: true` in its `SKILL.md`
  has its URL arguments fetched by the backend first, and the script reads a local copy.
- **No disk access beyond what is mounted.** The script sees a virtual file system. The only real
  folders in it are the ones mounted for that run:

  | Path in Python | What it is |
  |---|---|
  | `/skill/<name>` | the running skill's folder (also the working directory) |
  | `/outputs` | your `outputs/` folder, where results are written |
  | `/skills-root` | your skills folder, so a skill such as skill-creator can write a new skill |

  With a local folder, these are mounted through the File System Access API
  (`showDirectoryPicker`). Chromium asks you once for read/write permission on the folder you pick,
  and the script cannot reach anything outside it. In the Docker skill store there is no local
  folder: the skill's files are copied into memory for each run, and only the changes the script
  makes to your own skills are saved back. A robot run gets a read-only copy.

**Dependencies.** Packages listed under `dependencies:` in `SKILL.md` are installed into the
Pyodide instance, not onto your machine. Prebuilt Pyodide packages (numpy, pandas, lxml…) come from
the app's own copy. Other packages are installed by `micropip` from PyPI, unless the skill ships its
own wheels in `.wheels/pyodide/`; skills exported as zips do that, so they run offline.

**Main thread and workers.** A single script call runs in one Pyodide instance on the page's main
thread, and calls are queued one after another. When the model asks for several scripts in one
round, they can run in parallel in a pool of Web Workers (at most 4), each with its own Pyodide.

**What the sandbox does not protect.** The sandbox protects your **machine** from the script. It
does not protect the **app** from the script:

- A script on the main thread runs with the page's permissions. Through Pyodide's `js` module it
  can read what the page can read, including your session token in `localStorage`, and it can
  call the backend's API as you.
- It can read and change everything in the folders mounted for the run, including your other
  skills under `/skills-root`.

So a skill is code you choose to run. Only install skills from sources you trust, the same way you
would install a browser extension. Read a skill's scripts before running it; the skill editor shows
them. Skills imported from GitHub or a zip are not reviewed by the app.

<p align="right"><a href="#contents">↑ Back to contents</a></p>

---

## Documentation

**In this repository**
- [`backend/README.md`](backend/README.md) — structure, installation, API reference, tools & MCP architecture, LLM invocation paths
- [`frontend/README.md`](frontend/README.md) — structure, setup, SSE streaming, browser-side Python skills, workflow editor
- [`backend/schema/README.md`](backend/schema/README.md) — the database schema and the note on the second DB
- [`backend/docs/architecture-chat.md`](backend/docs/architecture-chat.md) · [`backend/docs/agentDesign.md`](backend/docs/agentDesign.md) — backend internals
- [`backend/schema/run-protocol-v1.json`](backend/schema/run-protocol-v1.json) — the run-protocol event contract a compiled workflow server speaks

**Not published.** The deep-dive guides and design notes (auth, MCP, workflows, voice, context
management, i18n, hardening) live in `docs/` in the working tree, which is deliberately kept out of
this repository. Ask the maintainer if you need them.

<p align="right"><a href="#contents">↑ Back to contents</a></p>

---

## Tech stack

- **Backend:** PHP 8.1+, Composer (Guzzle, `firebase/php-jwt`, `nikic/fast-route`, PhpOffice,
  `smalot/pdfparser`, `vlucas/phpdotenv`), MySQL. Two ports of the same API: **TypeScript** (Node 18+,
  tsx/tsc) and **Python** (FastAPI + uvicorn).
- **Compiled workflows:** Python 3.10+ — LangGraph, Google ADK, Microsoft Agent Framework, NVIDIA
  OO Agents (NOOA), A2A (a2a-sdk) — executed by a local FastAPI runner, never by the web server.
- **Frontend:** vanilla HTML/CSS/JS, Tailwind CSS, Marked.js, Highlight.js, Firebase compat SDK
  (web-based and corporate packages only; not in the individual build),
  **Pyodide** (CPython→WebAssembly), File System Access API, Drawflow (workflow editor).

### External services depend on the package

> [!IMPORTANT]
> **The individual package is built without Firebase and calls no external service** other than the
> model connections you set up yourself. Firebase is used only by the web-based and corporate
> packages; the other external services only by the web-based package.

| External service | [Web-based](#web-based-package-apache--php) | [Corporate](#corporate-package-docker-on-your-intranet) | [Individual](#individual-package-docker) |
|---|:---:|:---:|:---:|
| **Firebase** (social login) | ✅ | ✅ | ❌ not in the build |
| **Other external services** | ✅ | ❌ | ❌ |
| **Model connections:** LLM providers, decision-model providers, GitHub Copilot ([details](#model-connections)) | ✅ | ✅ | ✅ |

<p align="right"><a href="#contents">↑ Back to contents</a></p>

## License

**[SynergyAI Software Licence](LICENSE)**. In short:

- **Individual users** may use it free of charge for personal, noncommercial
  purposes, with their own LLM keys or an account with us (subscription or
  credits). They may not sell it, modify it or redistribute it without written
  permission.
- **Corporate users** may run it on their own intranet for their own staff,
  with their own LLM keys or an account with us (subscription or credits).
  Only the corporate package includes the admin app and the login service.
  They may not offer it outside the organisation, sell it, modify it or
  redistribute it without written permission.
- **Containers** (including the PHP backend inside them) may be run, but not
  copied, extracted, modified or reverse engineered.

The source is published so you can see what you're running. This is not open
source. Third-party dependencies keep their own licences. Releases up to and
including commit `3fff3e5` were published under MIT, and copies obtained under
earlier terms keep those terms. The [LICENSE](LICENSE) file is the binding
text; this summary is not.

<p align="right"><a href="#contents">↑ Back to contents</a></p>
