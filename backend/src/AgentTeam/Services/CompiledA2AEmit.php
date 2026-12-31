<?php

declare(strict_types=1);

namespace AgentTeam\Services;

use RuntimeException;

/**
 * The A2A code structure of the ADK, MAF and NOOA targets: LangGraph's A2A design, copied -- one A2A agent
 * server per node (a2a-sdk 1.1, Agent Card at /.well-known/agent-card.json, JSON-RPC at /, gates over
 * INPUT_REQUIRED) and an orchestrator that spawns them (AgentSupervisor), sends each node its input as a task
 * and walks the canvas. The orchestrator is framework-free and the same for the three targets; each server runs
 * its node with the target's own runtime: it imports the package's common.py and agents/ (the "agents in
 * separate files" layout, which the A2A package carries too), so the runtime is not copied into every server.
 * Same scope as LangGraph's A2A: agents, dispatchers (decision models too), playbooks, skills; code nodes and
 * Start options are refused; no listening.
 */
final class CompiledA2AEmit
{
    public const BASE_PORT = 8701;

    /** LangGraph's refusals, word for word: A2A has no code nodes and no Start option (event trigger). */
    public static function refuse(array $analyzed): void
    {
        WorkflowGraphAnalyzer::refuseLoops($analyzed, 'A2A');
        if (($analyzed['triggerNodeId'] ?? null) !== null) {
            throw new RuntimeException('A Start option (an event or schedule trigger) needs the single-file or modular format: '
                . 'compile this workflow as a single file or with agents in separate files.');
        }
        if (!empty($analyzed['code'])) {
            throw new RuntimeException('Code nodes are not supported by the A2A packaging yet. Compile this workflow as a single file'
                . ' or with agents in separate files.');
        }
    }

    /** The A2A version every card and the orchestrator agree on: "<workflow id>-<Ymd>" (LangGraph's). */
    public static function version(array $analyzed): string
    {
        return ((int) ($analyzed['workflow']['id'] ?? 0)) . '-' . date('Ymd');
    }

    /**
     * One server per agent, dispatcher and playbook node, in canvas order: servers/<nid>_<slug>.py on port
     * 8701 + index (A2A_BASE_PORT moves the range).
     *
     * @return array<string, array{display:string, kind:string, file:string, port:int, index:int, menu?:array}>
     */
    public static function layout(array $analyzed): array
    {
        // A target that routes differently passes its own menus (ADK: no playbook branches).
        $menus = $analyzed['dispatchMenus'] ?? WorkflowGraphAnalyzer::dispatchMenus($analyzed)['menus'];
        $out = [];
        $i = 0;
        foreach ((array) ($analyzed['order'] ?? []) as $nid) {
            $nid = (string) $nid;
            if (isset($analyzed['playbooks'][$nid])) {
                $kind = 'playbook';
                $display = (string) $analyzed['playbooks'][$nid]['display'];
            } elseif (isset($analyzed['agents'][$nid])) {
                $kind = isset($menus[$nid]) ? 'dispatcher' : 'agent';
                $display = (string) $analyzed['agents'][$nid]['name'];
            } else {
                continue;
            }
            $ascii = str_replace(["'", '"', '`', '^', '~'], '', iconv('UTF-8', 'ASCII//TRANSLIT//IGNORE', $display) ?: $display);
            $slug = substr(strtolower(trim((string) preg_replace('/[^a-z0-9]+/i', '-', $ascii), '-')) ?: 'node', 0, 40);
            $out[$nid] = ['display' => $display, 'kind' => $kind, 'file' => "servers/{$nid}_{$slug}.py",
                'port' => self::BASE_PORT + $i, 'index' => $i];
            if ($kind === 'dispatcher') {
                $out[$nid]['menu'] = array_map(fn($t) => [(string) $t['id'], (string) $t['name']], $menus[$nid]);
            }
            $i++;
        }
        return $out;
    }

    /** orchestrator.py: the canvas as data, LangGraph's supervisor and remote node runner, the graph walk, the CLI. */
    public static function orchestrator(array $analyzed, string $title): string
    {
        $layout = self::layout($analyzed);
        $startId = (string) ($analyzed['startNodeId'] ?? '');
        $outId = '';
        foreach ((array) $analyzed['byId'] as $id => $node) {
            if (WorkflowGraphAnalyzer::typeOf($node) === 'output') { $outId = (string) $id; break; }
        }
        $eff = function (string $id) use ($analyzed, $layout, $startId): array {
            $keep = [];
            foreach ((array) ($analyzed['parents'][$id] ?? []) as $p) {
                $p = (string) $p;
                if ($p === $startId || isset($layout[$p])) {
                    $keep[] = $p;
                }
            }
            return $keep ?: ($startId !== '' ? [$startId] : []);
        };
        $nodes = [];
        $layers = [];
        foreach (array_values((array) $analyzed['layers']) as $layer) {
            $ids = array_values(array_filter(array_map('strval', (array) $layer), fn($n) => isset($layout[$n])));
            foreach ($ids as $n) {
                $nodes[$n] = ['kind' => $layout[$n]['kind'], 'name' => $layout[$n]['display'], 'parents' => $eff($n)];
                if (isset($analyzed['playbooks'][$n]['exit_targets'])) {   // done / failed exits (MAF sets them)
                    $nodes[$n]['exit_targets'] = $analyzed['playbooks'][$n]['exit_targets'];
                }
            }
            if ($ids) {
                $layers[] = $ids;
            }
        }
        $agents = [];
        foreach ($layout as $nid => $e) {
            $agents[$nid] = ['display' => $e['display'], 'file' => $e['file'], 'kind' => $e['kind'], 'port' => $e['port'], 'index' => $e['index']];
        }
        $graph = ['start' => $startId, 'output' => $outId, 'output_parents' => $outId !== '' ? $eff($outId) : [],
            'sinks' => $outId === '' && $layers ? end($layers) : [], 'layers' => $layers, 'nodes' => (object) $nodes];
        $name = (string) $analyzed['workflow']['name'];
        $endpoints = [];
        foreach ($layout as $nid => $e) {
            $endpoints[] = sprintf('  %-6s %-24s %-36s http://127.0.0.1:%d/   (env A2A_AGENT_%s_URL)', $nid, $e['display'], $e['file'], $e['port'], $nid);
        }
        $q = '"""';
        $L = [];
        $L[] = "{$q}A2A orchestrator for workflow " . json_encode($name, JSON_UNESCAPED_UNICODE) . " -- {$title}.";
        $L[] = '';
        $L[] = 'One A2A agent server per node (servers/, spawned by AgentSupervisor at the first run), each running its';
        $L[] = 'node with the ' . $title . ' runtime in common.py; this file walks the canvas (GRAPH): each layer\'s reached';
        $L[] = 'nodes get their input (the request plus their parents\' outputs) as an A2A task, together; a dispatcher\'s';
        $L[] = 'route decides which of its children run; the Output node merges what reached it.';
        $L[] = '';
        $L[] = 'AGENT ENDPOINTS  (id, name, file, default URL; env override)';
        $L[] = '===============';
        array_push($L, ...$endpoints);
        $L[] = '';
        $L[] = 'TO RUN';
        $L[] = '======';
        $L[] = '  pip install -r requirements.txt';
        $L[] = '  python orchestrator.py "your prompt here"   [--keep-serving] [--no-spawn]';
        $L[] = '  python api.py --port 8000                    # the run server SynergyAI\'s editor talks to';
        $L[] = '  # A2A_BASE_PORT (default 8701) moves the port range; A2A_AGENT_<id>_URL points one agent elsewhere.';
        $L[] = $q;
        $L[] = 'from __future__ import annotations';
        $L[] = '';
        $L[] = 'import argparse, asyncio, contextvars, json, os, subprocess, sys, threading, time, uuid';
        $L[] = 'from typing import Callable';
        $L[] = '';
        $L[] = 'from dotenv import load_dotenv';
        $L[] = '';
        $L[] = '_HERE = os.path.dirname(os.path.abspath(__file__))';
        $L[] = 'load_dotenv(os.path.join(_HERE, ".env"))   # this program folder only, never the runner python/.env';
        $L[] = '';
        $L[] = 'import httpx';
        $L[] = 'from a2a import types as T';
        $L[] = 'from a2a.client import create_client, ClientConfig';
        $L[] = 'from a2a.helpers.proto_helpers import new_data_part, get_data_parts, get_text_parts';
        $L[] = '';
        $L[] = 'WORKFLOW_ID = ' . (int) $analyzed['workflow']['id'];
        $L[] = 'WORKFLOW_NAME = ' . PythonEmitHelpers::pyStr($name);
        $L[] = 'WORKFLOW_VERSION = ' . PythonEmitHelpers::pyStr(self::version($analyzed)) . '   # every agent card must carry it';
        $L[] = 'DEFAULT_PROMPT = ' . PythonEmitHelpers::pyStr((string) ($analyzed['startPrompt'] ?? ''));
        $L[] = 'A2A_BASE_PORT = int(os.environ.get("A2A_BASE_PORT", "' . self::BASE_PORT . '"))';
        $L[] = 'START_DOCUMENTS = ' . PythonEmitHelpers::jsonToPython($analyzed['startDocuments'] ?? []) . '   # the Start\'s documents (start_documents/ in this folder)';
        $L[] = 'OUTPUT_STORAGE_ENABLED = ' . (!empty($analyzed['outputStorageEnabled']) ? 'True' : 'False');
        $folder = $analyzed['outputFolder'] ?? null;
        $L[] = 'OUTPUT_FOLDER = ' . (($folder !== null && $folder !== '') ? PythonEmitHelpers::pyStr((string) $folder) : 'None');
        $L[] = '';
        $L[] = 'AGENTS = ' . PythonEmitHelpers::jsonToPython($agents) . '   # node id -> server file, port, kind';
        $L[] = 'ORDER = ' . PythonEmitHelpers::jsonToPython(array_map('strval', array_keys($layout)));
        $L[] = 'GRAPH = ' . PythonEmitHelpers::jsonToPython($graph) . '   # the canvas: layers, each node\'s kind and parents';
        $L[] = '';
        $L[] = '';
        $L[] = LangGraphRuntime::runEventsBlock();
        $L[] = LangGraphGenerator::contextBuilderBlock();
        $L[] = PythonEmitHelpers::documentConverterBlock();
        $L[] = 'NODE_DURATIONS = {}   # display name -> seconds of A2A round trip';
        $L[] = '';
        $L[] = '';
        // A dispatcher's chosen child is told who routed the request to it (a data part its server reads).
        $remote = LangGraphGenerator::a2aRemoteBlock();
        $anchor = "        pending = req\n";
        if (substr_count($remote, $anchor) !== 1) {
            throw new \LogicException('A2A: the remote node runner no longer matches');
        }
        $L[] = 'ROUTED_BY = contextvars.ContextVar("routed_by", default=None)   # (dispatcher name, notes) of the node being run';
        $L[] = '';
        $L[] = '';
        $L[] = str_replace($anchor, "        routed = ROUTED_BY.get()\n"
            . "        if routed is not None:\n"
            . "            req.message.parts.append(new_data_part({\"routed_from\": routed[0], \"notes\": routed[1]}))\n"
            . $anchor, $remote);
        $L[] = <<<'PY'
# ==============================================================
# THE GRAPH WALK -- each layer's reached nodes run together over A2A
# ==============================================================
def _with_documents(prompt: str) -> str:
    """The prompt with the Start's documents, converted to Markdown, placed before it (as every target does)."""
    parts = []
    for doc in START_DOCUMENTS:
        name, path = doc.get("name", "Document"), doc.get("path", "")
        if path and not os.path.isabs(path):
            path = os.path.join(_HERE, path)   # start_documents/ in this folder
        try:
            parts.append(f"### {name}\n\n{_convert_doc_to_markdown(path)}" if path else f"### {name}\n\n_(no path)_")
        except Exception as e:
            parts.append(f"### {name}\n\n_(conversion failed: {e})_")
    if not parts:
        return prompt
    return "## Attached Documents\n\n" + "\n\n---\n\n".join(parts) + "\n\n---\n\n" + prompt


def _save_output(text: str) -> str | None:
    """The Output node's storage rule: when ON, the answer goes to outputs/ in this folder (SYNERGYAI_OUTPUT_ROOT
    overrides) or the workflow's custom folder; returns the file's path, or None when OFF."""
    if not OUTPUT_STORAGE_ENABLED or not text:
        return None
    import re
    m = re.search(r"(?is)<!doctype html.*?</html\s*>", text) or re.search(r"(?is)<html[\s>].*?</html\s*>", text)
    text, ext = (m.group(0), "html") if m else (text, "md")
    slug = "".join(c if c.isalnum() else "_" for c in WORKFLOW_NAME).strip("_")[:60] or "workflow"
    root = os.environ.get("SYNERGYAI_OUTPUT_ROOT") or os.path.join(_HERE, "outputs")
    folder = os.path.expanduser(OUTPUT_FOLDER) if OUTPUT_FOLDER else os.path.join(root, "workflow")
    folder = folder if os.path.isabs(folder) else os.path.join(root, folder)
    os.makedirs(folder, exist_ok=True)
    out = os.path.join(folder, f"{WORKFLOW_ID}-{slug}_{time.strftime('%Y%m%d-%H%M%S')}.{ext}")
    with open(out, "w", encoding="utf-8") as f:
        f.write(text)
    return os.path.abspath(out)


class DispatcherFailed(RuntimeError):
    """A dispatcher that chose no branch, or whose model or decision model failed: the run fails with its message."""


def node_request(node: dict, prompt: str, parents: list, out: dict) -> str:
    """A node's input: the labelled context; a dispatcher's is its task, as the interpreter words it."""
    if node["kind"] != "dispatcher":
        return build_context(prompt, parents, out)
    parts = [("" if GRAPH["nodes"][p]["kind"] == "entry" else out[p]["source"], out[p]["text"])
             for p in parents if p in out and out[p]["text"]]
    if not any(name for name, _ in parts):   # Start alone, or the entry of a workflow used as a step
        return "\n\n".join(text for _, text in parts) or prompt
    return "Do your job on the following input:\n\n" + "\n\n".join(
        f"## {name}\n{text}" if name else text for name, text in parts)


async def run(user_prompt: str, session: str | None = None) -> str:
    """Run the workflow once on `user_prompt` over the agent servers (already serving). Returns the Output's
    merge, or why a dispatcher did not route when nothing reached the Output."""
    prompt = _with_documents(str(user_prompt or DEFAULT_PROMPT or "Hello"))
    nodes = GRAPH["nodes"]
    out = {}        # node id -> {"source", "text"}: the nodes that ran
    routes = {}     # dispatcher id -> the child ids its route lets run
    notes = {}      # dispatcher id -> the notes of its route
    unrouted = ""

    def reached(nid: str) -> bool:
        return any((p == GRAPH["start"] or p in out) and (p not in routes or nid in routes[p])
                   for p in nodes[nid]["parents"])

    async def run_node(nid: str) -> str:
        nonlocal unrouted
        node = nodes[nid]
        ROUTED_BY.set(next(((nodes[p]["name"], notes.get(p, "")) for p in node["parents"]
                            if p in out and nodes[p]["kind"] == "dispatcher" and nid in routes.get(p, ())), None))
        request = node_request(node, prompt, [p for p in node["parents"] if p != GRAPH["start"]], out)
        res = await _run_remote_node(nid, request)
        if node["kind"] == "dispatcher":
            if res.get("status") == "error":
                raise DispatcherFailed(res["text"])
            notes[nid] = res.get("notes", "")
            routes[nid] = {res["route"]} if res["route"] else set()
            if not res["route"]:
                unrouted = res["text"]
        return res["text"]

    for layer in GRAPH["layers"]:
        ready = [nid for nid in layer if reached(nid)]
        texts = await asyncio.gather(*(run_node(nid) for nid in ready))
        for nid, text in zip(ready, texts):
            out[nid] = {"source": nodes[nid]["name"], "text": text}
    if GRAPH["output"]:
        merge = [p for p in GRAPH["output_parents"] if p in out and (p not in routes or GRAPH["output"] in routes[p])]
    else:
        merge = [p for p in GRAPH["sinks"] if p in out]
    parts = [out[p]["text"] for p in merge if out[p]["text"]]
    merged = parts[0] if len(parts) == 1 else "\n\n---\n\n".join(parts)
    return merged or unrouted


def main() -> None:
    ap = argparse.ArgumentParser(description=f"A2A orchestrator for workflow {WORKFLOW_NAME!r}")
    ap.add_argument("prompt", nargs="*", help="the request (default: the Start node prompt)")
    ap.add_argument("--keep-serving", action="store_true", help="leave the agent servers running after the run")
    ap.add_argument("--no-spawn", action="store_true", help="do not start the agent servers (they already run elsewhere)")
    a = ap.parse_args()
    sup = AgentSupervisor(spawn=not a.no_spawn)
    try:
        sup.start()
        answer = asyncio.run(run(" ".join(a.prompt) or DEFAULT_PROMPT or "Hello"))
        print("\n=== FINAL OUTPUT ===\n" + answer, flush=True)
        saved = _save_output(answer)   # the CLI saves; a served run (api.py) answers without writing a file
        if saved:
            print(f"  Document saved to: {saved}", flush=True)
    except DispatcherFailed as e:
        print(f"[workflow] ERROR: {e}", flush=True)
        sys.exit(1)
    finally:
        if not a.keep_serving:
            sup.stop()


if __name__ == "__main__":
    main()
PY;
        $code = implode("\n", $L) . "\n";
        if (array_filter($nodes, fn($n) => isset($n['exit_targets'])) !== []) {
            // A playbook's exit routes like a dispatcher's choice: only the children on it run.
            $code = str_replace('        return res["text"]' . "\n", '        if "exit_targets" in node:' . "\n"
                . '            routes[nid] = set(node["exit_targets"].get(res["route"], []))' . "\n"
                . '        return res["text"]' . "\n", $code);
        }
        return $code;
    }

    /** api.py: the run server over the orchestrator (LangGraph's A2A api.py: agents start with the first run). */
    public static function api(array $analyzed, string $title): string
    {
        $name = json_encode((string) $analyzed['workflow']['name'], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        return '"""Run server for workflow ' . $name . " (A2A, {$title})\n\n"
            . "Serves the run protocol the SynergyAI frontend speaks over orchestrator.run(); the agent servers start\n"
            . "with the first run (_ensure_agents) and stop with this process. No authentication: bind to 127.0.0.1\n"
            . "or a trusted LAN interface only.\n" . '"""' . "\n"
            . <<<'PY'
from __future__ import annotations

import argparse, asyncio, atexit, json, os, sys, time, uuid

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
import uvicorn

from orchestrator import run as run_workflow, AgentSupervisor, DEFAULT_PROMPT, WORKFLOW_ID, WORKFLOW_NAME, WORKFLOW_VERSION
from orchestrator import set_event_sink, resolve_gate

_SUPERVISOR = None   # the agent servers: started with the first run, stopped with this process


def _ensure_agents() -> None:
    """Start the A2A agent servers once, on the first run (blocking: called through asyncio.to_thread)."""
    global _SUPERVISOR
    if _SUPERVISOR is None:
        _SUPERVISOR = AgentSupervisor(spawn=True)
        atexit.register(_stop_agents)   # before start(): a fleet that half came up is still torn down
        _SUPERVISOR.start()


def _stop_agents() -> None:
    """Shutdown hook: stop the agent servers this process spawned (idempotent, never raises)."""
    global _SUPERVISOR
    sup, _SUPERVISOR = _SUPERVISOR, None
    if sup is None:
        return
    try:
        sup.stop()
    except Exception as exc:   # noqa: BLE001 -- best effort on the way out
        print(f"[supervisor] stop failed: {exc}", flush=True)

PY
            . RunServerEmitter::runtimeBlock();
    }

    /**
     * servers/<nid>_<slug>.py: node `nid` as an A2A agent server. $runNode is the target's
     * `async def run_node(request_text, trace) -> {"text", "route", "notes", "status"}` for this node; the
     * serving code (Agent Card, executor paused at gates, gate bridge, main) is LangGraph's.
     */
    public static function server(array $analyzed, string $nid, string $runNode, string $title): string
    {
        $e = self::layout($analyzed)[$nid];
        $ag = $analyzed['agents'][$nid] ?? [];
        $pb = $analyzed['playbooks'][$nid] ?? [];
        $node = ['id' => $nid, 'kind' => $e['kind'], 'display' => $e['display'],
            'provider' => (string) ($ag['provider'] ?? $pb['provider'] ?? ''),
            'system_prompt' => (string) ($ag['systemPrompt'] ?? $pb['instructions'] ?? '')];
        if (isset($e['menu'])) {
            $node['menu'] = $e['menu'];
        }
        $q = '"""';
        return "{$q}A2A agent server for node {$nid} (" . str_replace([$q, "\n"], ["'''", ' '], $e['display']) . ') of workflow '
            . json_encode((string) $analyzed['workflow']['name'], JSON_UNESCAPED_UNICODE) . " -- {$title}.\n\n"
            . "The orchestrator (orchestrator.py, one folder up) sends this node its input as an A2A task, streams its\n"
            . "status, answers its gates and reads the 'result' artifact (text + route/notes/status). The node runs with\n"
            . "the package's runtime (common.py, agents/).\n{$q}\n"
            . <<<'PY'
from __future__ import annotations

import argparse, asyncio, contextvars, os, sys, time

_PKG = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _PKG)   # common.py, agents/ and workflow.py live one folder up

import workflow as W   # noqa: E402 -- fills the node tables from agents/; the runtime is common.py
from common import *   # noqa: E402,F401,F403
import common as _C    # noqa: E402

import uvicorn  # noqa: E402
from starlette.applications import Starlette  # noqa: E402
from a2a import types as T  # noqa: E402
from a2a.server.agent_execution import AgentExecutor, RequestContext  # noqa: E402
from a2a.server.events import EventQueue  # noqa: E402
from a2a.server.request_handlers import DefaultRequestHandler  # noqa: E402
from a2a.server.tasks import InMemoryTaskStore, TaskUpdater  # noqa: E402
from a2a.server.routes import create_agent_card_routes, create_jsonrpc_routes  # noqa: E402
from a2a.helpers.proto_helpers import new_task_from_user_message, new_data_part, get_data_parts  # noqa: E402

PY
            . 'NODE = ' . PythonEmitHelpers::jsonToPython($node) . "\n\n\n"
            . ($e['kind'] === 'dispatcher' ? self::dispatcherHelpers() . "\n\n\n" : '')
            . "ROUTED_BY = contextvars.ContextVar(\"routed_by\", default=None)   # (dispatcher name, notes): who chose this node\n\n\n"
            . rtrim($runNode, "\n") . "\n\n\n"
            . self::servingBlock() . "\n"
            . "# The shared playbook runtime (common.py) asks GATE_BRIDGE for its gates: over A2A here.\n"
            . "_C.GATE_BRIDGE = _a2a_gate if NODE[\"kind\"] == \"playbook\" else None\n"
            . 'WORKFLOW_NAME = ' . PythonEmitHelpers::pyStr((string) $analyzed['workflow']['name']) . "\n"
            . 'WORKFLOW_VERSION = ' . PythonEmitHelpers::pyStr(self::version($analyzed)) . "\n"
            . "AGENT_CARD = build_agent_card(f\"http://127.0.0.1:{os.environ.get('A2A_PORT', '{$e['port']}')}/\")\n\n"
            . "if __name__ == \"__main__\":\n    main()\n";
    }

    /** LangGraph's serving block, with the data part the orchestrator sends about who routed the request here. */
    private static function servingBlock(): string
    {
        $block = LangGraphGenerator::a2aAgentServerBlock();
        $anchor = "            request_text = context.get_user_input()\n";
        if (substr_count($block, $anchor) !== 1) {
            throw new \LogicException('A2A: the serving block no longer matches');
        }
        return str_replace($anchor, $anchor
            . "            routed = next((p for p in get_data_parts(context.message.parts) if isinstance(p, dict) and \"routed_from\" in p), None)\n"
            . "            ROUTED_BY.set((str(routed[\"routed_from\"]), str(routed.get(\"notes\", \"\"))) if routed else None)   # copied into the run's task below\n",
            $block);
    }

    /** The dispatcher servers' shared helper: asking a decision model. */
    public static function dispatcherHelpers(): string
    {
        return <<<'PY'
async def _a2a_decide(key: str, router, request_text: str, menu: list, question: str, floor: float,
                      unclear_branch: str, name: str) -> tuple:
    """Decision model `key` (Jev...), no LLM turn: (chosen child id | None, this node's text, not_classified).
    Unclear / low confidence goes to the unclear branch when set, else "Not classified"; anything else is an Error."""
    targets = [{"id": c, "name": n, "description": ""} for c, n in menu]
    if router is None:
        res = DecisionResult("unavailable", reason=f"'{key}' is not an available decision provider")
    else:
        try:
            res = await asyncio.wait_for(asyncio.to_thread(router.route, request_text, targets, question, floor),
                                         router.TIMEOUT_S + 1)
        except Exception as e:   # a timeout included: an 'error' outcome (did not route)
            res = DecisionResult("error", reason=f"{type(e).__name__}: no answer within {router.TIMEOUT_S + 1}s"
                                 if isinstance(e, asyncio.TimeoutError) else str(e))
    not_classified = res.outcome in ("unclear", "low_confidence")
    if res.outcome == "routed":
        print(f"[node] {name!r} {key} routed to {res.target['name']!r} (no LLM turn)", flush=True)
        return str(res.target["id"]), request_text, False
    if not_classified and unclear_branch:
        chosen = next((c for c, n in menu if n == unclear_branch), None)
        if chosen is not None:
            return chosen, request_text, False
    msg = (f'{"Not classified" if not_classified else "Error"}: dispatcher "{name}" did not route the request '
           f"({key}: {res.outcome}: {res.reason}).")
    print(f"[node] ⚠ {msg}", flush=True)
    return None, msg, not_classified
PY;
    }

    /**
     * The whole A2A package: the "agents in separate files" package's runtime and node modules (common.py,
     * agents/, workflow.py), one server per node, orchestrator.py, api.py, the package files.
     *
     * @param array $modular [workflow.py, common.py, agents/ files] from the target's packageFiles()
     * @param array<string,string> $runNodes node id => that node's run_node source
     */
    public static function package(array $analyzed, array $modular, array $runNodes, array $packageFiles, string $root, string $title): array
    {
        [$workflowPy, $commonPy, $nodeFiles] = $modular;
        $files = [
            ['path' => 'orchestrator.py', 'code' => self::orchestrator($analyzed, $title)],
            ['path' => 'api.py', 'code' => self::api($analyzed, $title)],
            ['path' => 'workflow.py', 'code' => $workflowPy],
            ['path' => 'common.py', 'code' => $commonPy],
        ];
        $files = array_merge($files, $nodeFiles);
        foreach ($runNodes as $nid => $src) {
            $files[] = ['path' => self::layout($analyzed)[$nid]['file'], 'code' => self::server($analyzed, (string) $nid, $src, $title)];
        }
        return ['root' => $root, 'files' => array_merge($files, $packageFiles)];
    }
}
