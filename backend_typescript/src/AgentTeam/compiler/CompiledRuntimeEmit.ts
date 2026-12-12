import { Kysely } from 'kysely';
import { DB } from '../../db/types';
import {
  JSON_UNESCAPED_SLASHES, JSON_UNESCAPED_UNICODE, array_keys, asciiTranslit, entries, explode, has, implode,
  isEmptyArr, json_encode, keysOf, oarr, preg_match, preg_replace, str_replace, strtolower, strtoupper, strval, substr, toArr,
  toObject, trim, truthy, values,
} from './php';
import { GraphAnalyzer } from './GraphAnalyzer';
import { PythonEmitHelpers } from './PythonEmitHelpers';
import { LangGraphRuntime } from './LangGraphRuntime';
import { CompiledPackage } from './CompiledPackage';
import { DispatcherDecisionFacts } from './DispatcherDecisionFacts';
import { CodeNodeEmit } from '../CodeNodeEmit';
import { StartTriggerFacts } from '../StartTriggerFacts';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

/** frontend/assets/py/code_node_harness.py (PHP: __DIR__ . '/../../../../frontend/...' from backend/src/AgentTeam/Services). */
export const CODE_NODE_HARNESS_PATH = path.resolve(__dirname, '../../../../frontend/assets/py/code_node_harness.py');

/** The analyzer calls analyzeRuntime makes (GraphAnalyzer's instance method; sync or async). */
export interface ServerIndexSource {
  serverIndex(userId?: string | null): any;
}

/** The repository calls DispatcherDecisionFacts makes (AgentRepository.findById). */
export interface AgentLookup {
  findById(id: number): any;
}

/** PHP `$a[$k][$k2] = $v` with $a[$k] maybe unset: the inner keyed array, created on first use. */
function slot(arr: any, k: string): any {
  if (!has(arr, k)) arr[k] = oarr();
  return arr[k];
}

/** isset($a[$k1][$k2]...) over any PHP array shape. */
function isset(v: any, ...ks: string[]): boolean {
  let cur = v;
  for (const k of ks) {
    if (!has(cur, k)) return false;
    cur = cur[k];
  }
  return true;
}

/** $a[$k1][$k2]... ?? null */
function dig(v: any, ...ks: string[]): any {
  let cur = v;
  for (const k of ks) {
    if (!has(cur, k)) return null;
    cur = cur[k];
  }
  return cur;
}

/** iconv('UTF-8', 'ASCII//TRANSLIT//IGNORE', $s) ?: $s, then the marks the real call inserts stripped. */
function asciiOf(display: string): string {
  return str_replace(["'", '"', '`', '^', '~'], '', asciiTranslit(display) || display);
}

/**
 * The framework-free runtime a compiled ADK, MAF or NOOA program carries, emitted once for all of them: the MCP
 * client with each server's headers (MCP_HEADERS_<SLUG>), the code-node harness (a copy of the editor's), the
 * run events (runs/ and GET /live), the package's listener and CLI (LangGraph's cron / watch / listener code,
 * copied) and its common.py. Each target supplies its own graph runtime around it.
 * Mirrors backend/src/AgentTeam/Services/CompiledRuntimeEmit.php.
 */
export class CompiledRuntimeEmit
{
    /**
     * What a compiled program needs beyond WorkflowGraphAnalyzer::analyze() (+ 'playbooks'), read at compile
     * time only: 'code' (each code node's settings), 'serverSlugs' (url => slug, MCP_HEADERS_<SLUG>),
     * 'decisions' (each dispatcher's decision-model routing), and the Start's mode, schedule and trigger.
     * Returns a new array (the argument is not changed, as PHP passes it by value).
     */
    static async analyzeRuntime(analyzedIn: any, analyzer: ServerIndexSource, db: Kysely<DB> | null,
        agentRepo: AgentLookup | null, graphRaw: any, workflowId: number, userId: string | null): Promise<any> {
        const analyzed: any = oarr(entries(analyzedIn));
        const index: any = (await analyzer.serverIndex(userId)) ?? [];   // slug => {url, name}: the user's MCP servers
        // Code nodes (spec 2026-10-04): validated settings, exit -> children, the servers they call.
        const slugToUrl: Record<string, string> = {};
        for (const [slug, s] of entries(index)) slugToUrl[slug] = s['url'];
        const code: any = oarr();
        analyzed['code'] = code;
        const nodeIds = array_keys(toArr(analyzed['byId']));
        for (const nid of values(toArr(analyzed['order']))) {   // analyzeGraph()'s topological order
            const node = dig(analyzed, 'byId', strval(nid));
            if (node !== null && GraphAnalyzer.typeOf(node) === 'code') {
                code[strval(nid)] = CodeNodeEmit.nodeData(node, values(dig(graphRaw, 'edges') ?? []), slugToUrl, nodeIds);
            }
        }

        // MCP_SERVER_SLUGS: every URL this script calls -> its server's slug (MCP_HEADERS_<SLUG>).
        const urlName: any = oarr();
        for (const [surl, meta] of entries(toArr(analyzed['usedServers'] ?? []))) {
            const name = strval(dig(meta, 'name') ?? '');
            slot(urlName, strval(surl))[CodeNodeEmit.slug(name)] = name;
        }
        for (const pd of values(analyzed['playbooks'])) {
            for (const a of values(pd['actions'])) {
                if ((dig(a, 'kind') ?? '') === 'mcp') {
                    const slg = CodeNodeEmit.slug(explode('.', strval(a['target']), 2)[0]);
                    slot(urlName, strval(a['server_url']))[slg] = dig(index, slg, 'name') ?? slg;
                }
            }
        }
        for (const cd of values(code)) {
            for (const slg of values(cd['mcp_servers'])) {
                slot(urlName, strval(index[slg]['url']))[slg] = index[slg]['name'];
            }
        }
        analyzed['serverSlugs'] = CompiledRuntimeEmit.serverSlugs(urlName);
        // Each dispatcher's decision-model routing (Jev...), baked: the program never reads the database.
        const decisions: any = oarr();
        analyzed['decisions'] = decisions;
        for (const did of array_keys(GraphAnalyzer.dispatchMenus(analyzed)['menus'])) {
            decisions[strval(did)] = await DispatcherDecisionFacts.of(db, agentRepo,
                toArr(analyzed['byId'][did]), strval(analyzed['workflow']['name']));
        }
        const ordered = values(toArr(analyzed['order'])).map((id: any) => {
            const n: any = oarr([['id', strval(id)]]);
            for (const [k, v] of entries(toArr(analyzed['byId'][strval(id)]))) {
                if (k !== 'id') n[k] = v;
            }
            return n;
        });
        const slugsPlain: Record<string, string> = {};
        for (const [u, s] of entries(analyzed['serverSlugs'])) slugsPlain[u] = s;
        const start: any = await StartTriggerFacts.of(db, workflowId, ordered, slugsPlain);
        for (const [k, v] of Object.entries(start)) {
            if (!(k in analyzed)) analyzed[k] = v;   // $analyzed += ...: keys already set win
        }
        return analyzed;
    }

    /**
     * ADK's own MCP client (PythonEmitHelpers::mcpClientBlock() stays for MAF and NOOA): per-server
     * headers from MCP_HEADERS_<SLUG>, a moved server from MCP_URL_<SLUG>, and a raw call for code nodes.
     */
    static mcpClientBlock(analyzed: any): string {
        let slugs: any, head: any;
        slugs = toArr((analyzed['serverSlugs'] ?? []));
        head = 'MCP_SERVER_SLUGS = ' + (isEmptyArr(slugs) ? '{}' : PythonEmitHelpers.jsonToPython(slugs, true))
            + '   # registered URL -> slug: MCP_HEADERS_<SLUG> / MCP_URL_<SLUG> in .env\n'
            + 'MCP_SLUGS = {v: k for k, v in MCP_SERVER_SLUGS.items()}   # slug -> URL (a code node\'s call_tool)\n\n';
        return head + `_MCP_BASE_HEADERS = {"Content-Type": "application/json",
                     "Accept": "application/json, text/event-stream, */*"}
_MCP_ENDPOINTS: dict = {}   # registered server URL -> endpoint that accepted the handshake


def _mcp_headers(server_url: str) -> dict:
    """The base headers plus the server's own from MCP_HEADERS_<SLUG> in .env (a JSON object).

    Header values (keys, account ids) never live in this script: the editor's MCP server
    entry holds them, and .env carries them to the compiled run.
    """
    slug = MCP_SERVER_SLUGS.get(server_url, "")
    var = f"MCP_HEADERS_{slug.upper()}"
    raw = os.environ.get(var, "") if slug else ""
    if not raw:
        return dict(_MCP_BASE_HEADERS)
    try:
        extra = json.loads(raw)
    except json.JSONDecodeError:
        raise RuntimeError(f"Environment variable {var} is not valid JSON (expected e.g. {{\\"Header\\": \\"value\\"}})") from None
    if not isinstance(extra, dict):
        raise RuntimeError(f"Environment variable {var} must be a JSON object")
    for k, v in extra.items():
        if not isinstance(v, str) or "\\r" in v or "\\n" in v or "\\r" in str(k) or "\\n" in str(k):
            raise RuntimeError(f"Environment variable {var}: every header value must be a single-line string (check header {str(k)!r})")
    return {**_MCP_BASE_HEADERS, **{str(k): v for k, v in extra.items()}}


def _mcp_live_url(server_url: str) -> str:
    """Where the server answers: MCP_URL_<SLUG> from .env when set (the server moved), else the
    registered URL. The registered URL stays the key for headers and endpoints."""
    slug = MCP_SERVER_SLUGS.get(server_url, "")
    return (os.environ.get(f"MCP_URL_{slug.upper()}", "").strip() if slug else "") or server_url


def _mcp_candidates(url: str) -> list:
    """The endpoints to try, in order: the URL exactly as given, then with /mcp in its path
    (before any query string). A path already ending in /mcp or .php is the endpoint."""
    cut = min([i for i in (url.find("?"), url.find("#")) if i >= 0] or [len(url)])
    path, rest = url[:cut].rstrip("/"), url[cut:]
    if path.endswith("/mcp") or path.endswith(".php"):
        return [url]
    return [url, path + "/mcp" + rest]


def _parse_mcp_response(text: str) -> dict | None:
    """A JSON-RPC response as plain JSON, or the first parsable SSE \`data:\` line."""
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    for line in text.split("\\n"):
        line = line.strip()
        if line.startswith("data:"):
            data = line[5:].strip()
            if data:
                try:
                    return json.loads(data)
                except json.JSONDecodeError:
                    continue
    return None


def _init_mcp_session(server_url: str) -> str | None:
    """The initialize handshake; tries _mcp_candidates(live URL): as given, then with /mcp.
    Returns the endpoint that answered (remembered per server), or None."""
    h = _mcp_headers(server_url)   # outside the try: a bad MCP_HEADERS_<SLUG> stops the run
    init_req = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
                "params": {"protocolVersion": "2024-11-05",
                           "clientInfo": {"name": "ADK-Workflow", "version": "1.0.0"}, "capabilities": {}}}
    candidates = [_MCP_ENDPOINTS[server_url]] if server_url in _MCP_ENDPOINTS else []
    live = _mcp_live_url(server_url)
    for cand in _mcp_candidates(live):
        if cand not in candidates:
            candidates.append(cand)
    last_err = None
    for mcp_url in candidates:
        try:
            with httpx.Client(timeout=30) as c:
                r = c.post(mcp_url, json=init_req, headers=h)
                r.raise_for_status()
                data = _parse_mcp_response(r.text)
                if data is None or "error" in data:
                    last_err = (data or {}).get("error") if data else "invalid response"
                    continue
                c.post(mcp_url, json={"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}, headers=h)
                _MCP_ENDPOINTS[server_url] = mcp_url
                return mcp_url
        except Exception as e:
            last_err = e
    print(f"[warn] MCP init failed for {server_url}: {last_err}")
    return None


def _call_mcp_tool_raw(server_url: str, tool_name: str, arguments: dict) -> dict:
    """tools/call; the raw MCP result {content, structuredContent?, isError?} (code nodes)."""
    mcp_url = _init_mcp_session(server_url) or _mcp_candidates(_mcp_live_url(server_url))[-1]
    request = {"jsonrpc": "2.0", "id": int(time.time()), "method": "tools/call",
               "params": {"name": tool_name, "arguments": arguments or {}}}
    try:
        with httpx.Client(timeout=180) as c:
            r = c.post(mcp_url, json=request, headers=_mcp_headers(server_url))
            r.raise_for_status()
            data = _parse_mcp_response(r.text)
    except Exception as e:   # refused, timed out, HTTP error
        return {"isError": True, "transport_error": True, "content": [{"type": "text", "text": str(e)}]}
    if data is None:
        return {"isError": True, "content": [{"type": "text", "text": "invalid response"}]}
    if "error" in data:
        return {"isError": True, "content": [{"type": "text", "text": data["error"].get("message", "unknown")}]}
    return data.get("result") or {}


def _call_mcp_tool(server_url: str, tool_name: str, arguments: dict) -> str:
    """tools/call for an agent's tool or a playbook #Action: the result's text items joined,
    the raw result as JSON when it has none, {"error": ...} on failure."""
    res = _call_mcp_tool_raw(server_url, tool_name, arguments)
    texts = [c.get("text", "") for c in res.get("content") or [] if isinstance(c, dict) and c.get("type") == "text"]
    if res.get("isError"):
        return json.dumps({"error": "\\n".join(t for t in texts if t) or "tool error"})
    return "\\n".join(t for t in texts if t) or json.dumps(res)[:8000]`;
    }

    /**
     * The code-node contract as the editor runs it (frontend/assets/py/code_node_harness.py): the single
     * file embeds a copy, as LangGraph's single file does; the package imports its own copy, code_harness.py
     * in its folder (ADKPackage). Either way the compiled program reads nothing outside itself.
     */
    static codeHarnessBlock(package_: boolean): string {
        let load: string, src: string;
        if (package_) {
            load = 'import code_harness as CODE_HARNESS   # code_harness.py in this folder\n\n\n';
        } else {
            try {
                src = readFileSync(CODE_NODE_HARNESS_PATH, 'utf8');
            } catch {
                throw new Error('code node harness not found (frontend/assets/py/code_node_harness.py)');
            }
            load = 'import types as types_module   # google.genai\'s `types` already holds the name\n'
                + 'CODE_HARNESS_SOURCE = ' + json_encode(src, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) + '\n'
                + 'CODE_HARNESS = types_module.ModuleType("code_node_harness")\n'
                + 'exec(CODE_HARNESS_SOURCE, CODE_HARNESS.__dict__)\n\n\n';
        }
        return load
            + 'def _code_transport(server: str, tool: str, args: dict) -> dict:\n'
            + '    """call_tool\'s transport: the raw MCP result of server.tool(args)."""\n'
            + '    url = MCP_SLUGS.get(server)\n'
            + '    if not url:\n'
            + '        return {"isError": True, "content": [{"type": "text", "text": f"MCP server {server!r} is not in this workflow"}]}\n'
            + '    return _call_mcp_tool_raw(url, tool, args)\n';
    }

    /**
     * Run events (spec 2026-10-15 §4): each node's start and completion -- its exit for a code node, its
     * route for a dispatcher -- go to GRAPH_RECORDER, the run's recorder, which the package's listener sets
     * (runs/ and GET /live, what the editor's live canvas shows). None (the single file, a served run):
     * nothing is recorded. Agents are recorded through ADK's before/after agent callbacks, a dispatcher
     * by _DispatcherAgent itself (its chooser is not the node: the route is).
     */
    static recordingBlock(analyzed: any, agentCallbacks: boolean = false): string {
        const menus = GraphAnalyzer.dispatchMenus(analyzed)['menus'];
        const routed: any = oarr();
        for (const [did, targets] of entries(menus)) {
            for (const t of values(targets)) {
                if (CompiledRuntimeEmit.menuNestable(analyzed, strval(t['id']))) {
                    routed[strval(did)] = true;   // a _DispatcherAgent stands for this node
                }
            }
        }
        const meta: any = oarr();
        const outputs: string[] = [];
        let start: [string, string] | null = null;
        for (const rawId of values(toArr(analyzed['order'] ?? []))) {
            const id = strval(rawId);
            const type = GraphAnalyzer.typeOf(dig(analyzed, 'byId', id) ?? []);
            const name = CompiledRuntimeEmit.displayName(analyzed, id);
            if (type === 'start') {
                start ??= [id, name === id ? 'Start' : name];
            } else if (isset(analyzed, 'code', id)) {
                meta[`node_${id}`] = [id, 'code', name];
            } else if (isset(analyzed, 'playbooks', id)) {
                meta[`node_${id}`] = [id, 'playbook', name];
            } else if (type === 'output') {
                meta[`node_${id}`] = [id, 'output', name === id ? 'Output' : name];
                outputs.push(`node_${id}`);
            } else if (isset(analyzed, 'agents', id) && !has(routed, id)) {
                meta[`node_${id}`] = [id, 'agent', name];
            }
        }
        const metaPy = isEmptyArr(meta) ? '{}' : PythonEmitHelpers.jsonToPython(meta);
        const startPy = start === null ? 'None' : '[' + PythonEmitHelpers.pyStr(start[0]) + ', ' + PythonEmitHelpers.pyStr(start[1]) + ']';
        const outPy = '[' + outputs.map((o) => PythonEmitHelpers.pyStr(o)).join(', ') + ']';
        const parents: any = oarr();
        for (const rawId of values(toArr(analyzed['order'] ?? []))) {
            parents[strval(rawId)] = values(toArr(dig(analyzed, 'parents', strval(rawId)) ?? [])).map((p: any) => strval(p));
        }
        const parentsPy = isEmptyArr(parents) ? '{}' : PythonEmitHelpers.jsonToPython(parents);
        return `NODE_META = ${metaPy}   # agent name -> [node id, type, canvas name]: the nodes whose runs are recorded\n`
            + `START_NODE = ${startPy}   # [id, name] of the Start node\n`
            + 'DISPATCHER_IDS = [' + keysOf(routed).map((k) => PythonEmitHelpers.pyStr(strval(k))).join(', ')
                + ']   # dispatchers record themselves; their choice is work (not a quiet poll)\n'
            + `OUTPUT_NODE_KEYS = ${outPy}   # the Output nodes: their answers are the workflow's answer\n`
            + `NODE_PARENTS = ${parentsPy}   # node id -> its parents' ids: what a node received, for its run events\n`
            + `GRAPH_RECORDER = None   # the run's RunRecorder (the package's listener sets it); None: nothing is recorded
_RUN = {"ran": [], "routes": {}, "open": {}, "unrouted": "", "outs": {}}   # this run: nodes that ran, code exits,
#   nodes started not completed, why a dispatcher did not route (the answer when nothing reached the Output),
#   and each recorded node's output


def _set_recorder(recorder) -> None:
    """The run's recorder: the listener's run_once sets it for a run and resets it after. A setter, not an
    assignment from outside, so a package that keeps this in common.py still records."""
    global GRAPH_RECORDER
    GRAPH_RECORDER = recorder


def _current_recorder():
    return GRAPH_RECORDER


def _run_reset() -> None:
    _RUN["ran"], _RUN["routes"], _RUN["open"], _RUN["unrouted"], _RUN["outs"] = [], {}, {}, "", {}


def _received(nid: str, seen: frozenset = frozenset()) -> str:
    """What a node received: its parents' outputs on this run, a dispatcher standing for its own parents
    (GraphWorkflowRunner's CodeNodeStep::parents); a parent that did not run is left out."""
    texts = []
    for p in NODE_PARENTS.get(str(nid), []):
        if p in DISPATCHER_IDS:
            if p not in seen:
                texts.append(_received(p, seen | {p}))
        elif _RUN["outs"].get(p):
            texts.append(_RUN["outs"][p])
    return "\\n\\n".join(t for t in texts if t)


def _rec_node_start(nid: str, name: str, ntype: str, input: str | None = None) -> None:
    """node_start with what the node received (\`input\`, else its parents' outputs): the editor's Input tab."""
    _RUN["open"][nid] = (name, ntype)
    if GRAPH_RECORDER is not None:
        GRAPH_RECORDER.node_start(nid, name, ntype, input=_received(nid) if input is None else input)


def _rec_node_complete(nid: str, name: str, ntype: str, output: str = "", **extra) -> None:
    _RUN["open"].pop(nid, None)
    _RUN["ran"].append(nid)
    _RUN["outs"][str(nid)] = str(output or "")
    if "exit" in extra:
        _RUN["routes"][nid] = extra["exit"]
    if GRAPH_RECORDER is not None:
        GRAPH_RECORDER.node_complete(nid, name, ntype, output=str(output or ""), **extra)`
            + (agentCallbacks ? '\n\n\n' + `def _rec_before(callback_context):
    meta = NODE_META.get(callback_context.agent_name)
    if meta:
        _rec_node_start(meta[0], meta[2], meta[1])
    return None


def _rec_after(callback_context):
    meta = NODE_META.get(callback_context.agent_name)
    if meta:
        nid, ntype, name = meta
        extra = {"exit": callback_context.state.get("route_" + nid)} if ntype == "code" else {}
        _rec_node_complete(nid, name, ntype, output=callback_context.state.get("node_" + nid, ""), **extra)
    return None


def _attach_recording(agent) -> None:
    """Every recorded node's agent gets the before/after callbacks, wherever it sits in the tree."""
    if agent.name in NODE_META:
        agent.before_agent_callback = _rec_before
        agent.after_agent_callback = _rec_after
    for sub in getattr(agent, "sub_agents", None) or []:
        _attach_recording(sub)`
            : '');
    }

    /**
     * The package's listener and CLI, as the LangGraph modular package has them: the Start's cron or watch
     * loop (LangGraph's framework-free cron / watch / listener blocks, copied in), each run recorded under
     * RUNS_DIR for GET /live, make_listener() for api.py (POST /listen), and the CLI's modes
     * (prompt: one run; --cron; --watch; --once). The single file keeps its one-prompt __main__.
     */
    /** The CLI hooks of a target whose run_workflow prints the answer and its summary itself (ADK). */
    static readonly CLI_HOOKS_SILENT = `def _cli_begin(prompt: str) -> None:
    """Before a one-off CLI run (not --quiet): run_workflow prints its own banner."""


def _cli_end(output: str) -> None:
    """After a one-off CLI run (not --quiet): run_workflow printed the answer and the RUN SUMMARY."""
`;

    static packageListenBlock(cliHooks: string = CompiledRuntimeEmit.CLI_HOOKS_SILENT): string {
        let head: any, tail: any;
        head = `# ==============================================================
# LISTENER -- the Start's schedule or event trigger
# The cron / watch / listener code below is the LangGraph package's,
# copied in as is: it has no framework in it. Each run is recorded
# under RUNS_DIR (runs/), which api.py streams as GET /live.
# ==============================================================
import argparse, re, signal
from datetime import datetime, timedelta
from typing import Callable

from common import RUN_OUT, NULL_RECORDER, RunRecorder, ConsoleView, is_quiet


class _McpShim:
    """The watch trigger's MCP calls (WatchTrigger.wait), through this program's MCP client."""
    call_tool_raw = staticmethod(_call_mcp_tool_raw)


MCP = _McpShim()

{CLI_HOOKS}`;
        tail = `RUNS_DIR = os.environ.get("RUNS_DIR") or os.path.join(PACKAGE_DIR, "runs")
NODE_TYPES = {meta[0]: meta[1] for meta in NODE_META.values()}   # node id -> type (the quiet rule)
for _did in DISPATCHER_IDS:
    NODE_TYPES[_did] = "agent"   # a dispatcher's choice, routed or not, is work
if START_NODE:
    NODE_TYPES[START_NODE[0]] = "start"


class ErrorExitTaken(Exception):
    """A code node took its error exit: the run failed although nothing raised."""


def _save_output(text: str) -> str | None:
    """The Output node's storage rule: when ON, the answer goes to outputs/ in this folder (SYNERGYAI_OUTPUT_ROOT
    overrides) or the workflow's custom folder; returns the file's path, or None when OFF."""
    if not OUTPUT_STORAGE_ENABLED:
        return None
    m = re.search(r"(?is)<!doctype html.*?</html\\s*>", text) or re.search(r"(?is)<html[\\s>].*?</html\\s*>", text)
    text, ext = (m.group(0), "html") if m else (text, "md")
    slug = "".join(c if c.isalnum() else "_" for c in WORKFLOW_NAME).strip("_")[:60] or "workflow"
    root = os.environ.get("SYNERGYAI_OUTPUT_ROOT") or os.path.join(PACKAGE_DIR, "outputs")
    if OUTPUT_FOLDER:
        cf = os.path.expanduser(OUTPUT_FOLDER)
        save_dir = cf if os.path.isabs(cf) else os.path.join(root, OUTPUT_FOLDER)
    else:
        save_dir = os.path.join(root, "workflow")
    os.makedirs(save_dir, exist_ok=True)
    out = os.path.join(save_dir, f"{WORKFLOW_ID}-{slug}_{time.strftime('%Y%m%d-%H%M%S')}.{ext}")
    with open(out, "w", encoding="utf-8") as f:
        f.write(text)
    return os.path.abspath(out)


def make_run_once(prompt: str, runs: RunLoop, view: ConsoleView, recorder: RunRecorder, *,
                  loop_mode: bool = False) -> Callable[[], str]:
    """One run of the workflow on \`prompt\`, recorded by \`recorder\` (runs/ and \`view\`). Returns the answer
    ('' when no Output node ran). A quiet run (a code node's non-error exit, no agent, playbook or output
    node ran) leaves no run file. Raises ErrorExitTaken when a code node took its error exit."""
    def run_once() -> str:
        ev_loop = runs.loop   # this run's event loop, read once: drain() may give later runs a fresh one
        this_run = recorder.begin()
        _set_recorder(recorder)
        RUN_OUT.begin("hold" if loop_mode else "drop" if view.verbosity == "quiet" else "print")
        try:
            output = ev_loop.run_until_complete(run_workflow(prompt))
            kinds = {nid: {"kind": t} for nid, t in NODE_TYPES.items()}
            if is_quiet(NODE_TYPES, _RUN["routes"], kinds, _RUN["ran"]):
                view.discard()
                RUN_OUT.release(False)
                recorder.end(quiet=True)
                return ""
            RUN_OUT.release(loop_mode and view.verbosity == "verbose")
            if output:
                saved = _save_output(output)
                if saved:
                    print(f"  Document saved to: {saved}", flush=True)
            failed = [nid for nid, ex in _RUN["routes"].items() if ex == "error"]
            if failed:
                raise ErrorExitTaken(f"code node {failed[0]} took its error exit")
        except BaseException as e:
            RUN_OUT.release(loop_mode and view.verbosity == "verbose")
            recorder.complete(success=False, error=f"{type(e).__name__}: {e}" if str(e) else type(e).__name__)
            recorder.end(quiet=False)
            raise
        finally:
            # Back to no recorder -- only while this run still owns it: a run abandoned at the cap that
            # ends late must not reset the run that replaced it.
            if _current_recorder() is recorder and recorder.run_id == this_run:
                RUN_OUT.begin("print")
                _set_recorder(NULL_RECORDER)
        recorder.complete(success=True, output=output)
        recorder.end(quiet=False)
        return output
    return run_once


def _refuse(message: str):
    """make_listener's parser error: a usage error becomes a ValueError instead of an exit."""
    raise ValueError(message)


def make_listener(state: LoopState) -> Listener | None:
    """The Start's cron or watch loop for api.py (POST /listen), not yet started; None when the Start
    takes a prompt. ValueError: the Start's schedule or trigger is missing or bad."""
    if START_MODE not in ("cron", "watch"):
        return None
    ap = argparse.ArgumentParser()
    ap.error = _refuse
    cron = CronExpression.from_cli(ap, "" if START_MODE == "cron" else None, DEFAULT_CRON)
    watch = WatchTrigger.from_cli(ap, "" if START_MODE == "watch" else None, DEFAULT_WATCH)
    runs = RunLoop()
    view = ConsoleView("quiet")
    recorder = RunRecorder(RUNS_DIR, WORKFLOW_ID, WORKFLOW_NAME, listeners=[view])
    run_once = make_run_once(DEFAULT_PROMPT or "Hello", runs, view, recorder, loop_mode=True)
    drains = "code" in NODE_TYPES.values()
    return Listener(START_MODE, run_once, drains=drains, loop=runs, cron_expr=cron, trigger=watch, state=state,
                    lock_path=os.path.join(PACKAGE_DIR, ".run.lock"))


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=f"ADK workflow {WORKFLOW_NAME!r}", allow_abbrev=False)
    ap.add_argument("prompt", nargs="*", help="the request (default: the Start node prompt)")
    when = ap.add_mutually_exclusive_group()
    when.add_argument("--once", action="store_true", help="run once, even when the Start listens or is scheduled")
    when.add_argument("--cron", nargs="?", const="", default=None, metavar="EXPR",
                      help="run on a cron schedule until Ctrl-C (default: the Start node's schedule)")
    when.add_argument("--watch", nargs="?", const="", default=None, metavar="TRIGGER",
                      help="run whenever an MCP tool says something new arrived, until Ctrl-C "
                           "(default: the Start option's trigger; or 'server.tool {json args}')")
    talk = ap.add_mutually_exclusive_group()
    talk.add_argument("--quiet", action="store_true", help="print only each run's done / failed line")
    talk.add_argument("--verbose", action="store_true", help="also print each node's output")
    a = ap.parse_args()
    mode = choose_mode(a, START_MODE)
    prompt = " ".join(a.prompt) or DEFAULT_PROMPT or "Hello"
    runs = RunLoop()
    view = ConsoleView("quiet" if a.quiet else "verbose" if a.verbose else "normal")
    recorder = RunRecorder(RUNS_DIR, WORKFLOW_ID, WORKFLOW_NAME, listeners=[view])
    run_once = make_run_once(prompt, runs, view, recorder, loop_mode=mode != "once")
    cron = CronExpression.from_cli(ap, a.cron if a.cron is not None else ("" if mode == "cron" else None), DEFAULT_CRON)
    watch = WatchTrigger.from_cli(ap, a.watch if a.watch is not None else ("" if mode == "watch" else None), DEFAULT_WATCH)
    if mode == "once":
        if not a.quiet:
            _cli_begin(prompt)
        try:
            output = run_once()
        except ErrorExitTaken as e:
            sys.exit(1 if a.quiet else f"[error] {e}")
        if not a.quiet:
            _cli_end(output)
    else:
        Listener(mode, run_once, drains="code" in NODE_TYPES.values(), loop=runs, cron_expr=cron, trigger=watch,
                 state=LoopState(), lock_path=os.path.join(PACKAGE_DIR, ".run.lock"),
                 verbosity=view.verbosity).run_blocking()`;
        return str_replace('{CLI_HOOKS}', cliHooks, head) + LangGraphRuntime.cronBlock() + '\n\n' + LangGraphRuntime.watchBlock() + '\n\n'
            + LangGraphRuntime.listenerBlock() + '\n\n' + tail;
    }

    /**
     * "Agents in separate files": one module per node a target defines on its own (agent, dispatcher, playbook,
     * code), named as LangGraph's modularLayout() names them -- the display name slugged to an identifier, else
     * node_<id>_<slug> (also on a clash, or with common / workflow / agents).
     *
     * @return array<string, array{name:string, file:string, module:string, display:string}> node id => module
     */
    static moduleLayout(analyzed: any): any {
        const used: Record<string, boolean> = { common: true, workflow: true, agents: true };
        const out: any = oarr();
        for (const rawNid of values(toArr(analyzed['order'] ?? []))) {
            const nid = strval(rawNid);
            const display = dig(analyzed, 'code', nid, 'display') ?? dig(analyzed, 'playbooks', nid, 'display')
                ?? dig(analyzed, 'agents', nid, 'name') ?? null;
            if (display === null) {
                continue;
            }
            const ascii = asciiOf(strval(display));
            const slug = strtolower(trim(strval(preg_replace('/[^a-z0-9]+/i', '-', ascii)), '-'));
            let name = str_replace('-', '_', substr(slug !== '' ? slug : 'node', 0, 40));
            if (!preg_match('/^[a-z_][a-z0-9_]*$/', name) || Object.hasOwn(used, name)) {
                name = `node_${nid}_${name}`;
            }
            used[name] = true;
            out[nid] = { name: name, file: `agents/${name}.py`, module: `agents.${name}`, display: strval(display) };
        }
        return out;
    }

    /**
     * Agents in separate files, for a target whose runtime reads node tables (MAF, NOOA): [workflow.py,
     * common.py, agents/ files]. common.py is the runtime with empty tables plus the run server's shared pieces;
     * agents/<name>.py holds one node's entries ($tables: VAR => [TABLE, literals by id]), after its $preludes
     * source when it has one (NOOA's Agent class); workflow.py fills the tables from them, then the $assembly.
     */
    static tablePackage(analyzed: any, common: any, assembly: any, tables: any, preludes: any,
        title: string, nodeRole: string, runtimeRole: string): [string, string, Array<{ path: string; code: string }>] {
        const layout = CompiledRuntimeEmit.moduleLayout(analyzed);
        const wfName = json_encode(strval(analyzed['workflow']['name']), JSON_UNESCAPED_UNICODE);
        const q = '"""';
        const files: Array<{ path: string; code: string }> = [{ path: 'agents/__init__.py', code: `${q}The workflow's nodes, one module each (imported by workflow.py).${q}\n` }];
        const imports: string[] = [];
        const fills: any = oarr();
        for (const [nid, m] of entries(layout)) {
            const body: string[] = has(preludes, nid) ? [preludes[nid]] : [];
            for (const [var_, pair] of entries(tables)) {
                const [table, literals] = values(pair);
                if (has(literals, nid)) {
                    body.push(`${var_} = ` + strval(literals[nid]) + `   # ${table}["${nid}"]`);
                    if (!has(fills, table)) fills[table] = [];
                    fills[table].push('    ' + PythonEmitHelpers.pyStr(strval(nid)) + `: _node_${nid}.${var_},`);
                }
            }
            if (body.length === 0) {
                continue;
            }
            const display = str_replace([q, '\n'], ["'''", ' '], m['display']);
            files.push({ path: m['file'], code: `${q}Node ${nid} (${display}) of the workflow ${wfName}: ${nodeRole}.\n\n`
                + `Imported by workflow.py. To change the node, edit the workflow in the editor and re-generate.${q}\n`
                + 'from common import *  # noqa: F401,F403 -- the runtime\n\n\n'
                + body.join('\n\n\n') + '\n' });
            // Under a private alias: a node named like a module (time, json, re...) must not shadow it here.
            imports.push(`from agents import ${m['name']} as _node_${nid}  # ${display}`);
        }
        let fill = '';
        for (const [table, lines] of entries(fills)) {
            fill += `${table}.update({\n` + implode('\n', lines) + '\n})\n';
        }
        const workflow = `${q}Workflow ${wfName} -- ${title}, agents in separate files.\n\n`
            + `common.py holds the runtime (${runtimeRole}), agents/ one module per node; this file fills the node\n`
            + `tables, then builds and runs the workflow: run_workflow(), the Start's listener and the CLI.\n${q}\n`
            + 'from common import *  # noqa: F401,F403 -- the runtime\n'
            + imports.join('\n') + '\n\n'
            + fill + '\n\n'
            + implode('\n\n', assembly) + '\n';
        return [workflow, CompiledRuntimeEmit.packageCommonWithRuntime(common), files];
    }

    /**
     * The package's common.py when the target's runtime lives there too (agents in separate files): the
     * runtime's first part (its docstring and imports) first, then the run server's shared pieces
     * (packageCommonBlock), then the rest of the runtime, then __all__ so `from common import *` brings every
     * name, the _-prefixed ones included.
     */
    static packageCommonWithRuntime(runtimeParts: any): string {
        const parts = values<string>(runtimeParts);
        const head = parts.length > 0 ? strval(parts[0]) : '';
        const rest = parts.slice(1);
        const server = preg_replace('/\\A"""[^\\n]*"""\\n/', '', CompiledRuntimeEmit.packageCommonBlock());   // its docstring: the runtime's comes first
        return head + '\n' + server + '\n' + implode('\n', rest) + '\n\n'
            + '__all__ = [n for n in dir() if not n.startswith("__")]   # agents/ and workflow.py import it all (_ names too)\n';
    }

    /** The package's common.py: the run server's event sink, and the run records, live feed and console view (LangGraph's, copied). */
    static packageCommonBlock(): string {
        return '"""Shared by workflow.py and api.py: the event sink, run records (runs/), the live feed (GET /live), the console view."""\n'
            + 'import json, os, re, threading, time, uuid\n'
            + 'from datetime import datetime\n'
            + 'from typing import Callable\n\n'
            + PythonEmitHelpers.eventSinkBlock() + '\n\n'
            + LangGraphRuntime.runRecordBlock() + '\n\n'
            + LangGraphRuntime.liveFeedBlock() + '\n\n'
            + LangGraphRuntime.consoleBlock() + '\n';
    }

    /** @param urlName url => [slug => name]; returns url => slug */
    static serverSlugs(urlName: any): any {
        const out: any = oarr();
        const owner: Record<string, string> = {};
        for (const [url, allNames] of entries(urlName)) {
            const names = entries(allNames).filter(([s]) => s !== '');
            if (names.length === 0) {
                continue;
            }
            if (names.length > 1) {
                throw new Error('MCP servers "' + strval(names[0][1]) + '" and "' + strval(names[1][1]) + '" share the URL ' + url
                    + '; a compiled script supports one connection per MCP URL. For a second mailbox (or account), run a second'
                    + ' server instance on its own URL and register that.');
            }
            const slug = names[0][0];
            if (Object.hasOwn(owner, slug) && owner[slug] !== url) {
                throw new Error('Two MCP servers both map to MCP_HEADERS_' + strtoupper(slug)
                    + '; rename one so each server has its own header variable.');
            }
            owner[slug] = url;
            out[url] = slug;
        }
        return out;
    }

    /** Display name of a node: a code node's, an agent's, a playbook's, else its canvas name, else its id. */
    static displayName(analyzed: any, id: string): string {
        const cfg = toArr(dig(analyzed, 'byId', id, 'config') ?? []);
        const own = trim(strval(dig(cfg, 'name') ?? dig(cfg, 'agent_name') ?? ''));
        return strval(dig(analyzed, 'code', id, 'display') ?? dig(analyzed, 'agents', id, 'name')
            ?? dig(analyzed, 'playbooks', id, 'display') ?? (own !== '' ? own : id));
    }

    /** A dispatcher menu child this target nests under the dispatcher: an agent or a code node. */
    static menuNestable(analyzed: any, cid: string): boolean {
        return isset(analyzed, 'agents', cid) || isset(analyzed, 'code', cid);
    }

    /** CODE_NODES = {id: {display, exits, mcp_servers, timeout_s, exit_targets, args, arg_decls, source | source_file}}. */
    /** Each code node's CODE_NODES entry as a Python dict literal, by node id (agents in separate files). */
    static codeNodeLiterals(analyzed: any): any {
        const out: any = oarr();
        for (const [id, cd] of entries(toArr(analyzed['code'] ?? []))) {
            out[strval(id)] = PythonEmitHelpers.jsonToPython(CompiledRuntimeEmit.codeNodeEntry(analyzed, strval(id), cd));
        }
        return out;
    }

    /** One CODE_NODES entry: display, exits, MCP servers, timeout, exit targets, arguments and their declarations, the code or its file. */
    private static codeNodeEntry(analyzed: any, id: string, cd: any): any {
        const exitTargets: any = oarr();
        for (const [x, ids] of entries(cd['exit_targets'])) exitTargets[x] = values(ids).map((v) => strval(v));
        const entry: any = { display: cd['display'], exits: cd['exits'], mcp_servers: cd['mcp_servers'],
            timeout_s: cd['timeout_s'],
            exit_targets: toObject(exitTargets),
            args: toObject(dig(cd, 'args') ?? []), arg_decls: values(dig(cd, 'arg_decls') ?? []) };
        if (truthy(dig(analyzed, 'package'))) {
            entry['source_file'] = CompiledPackage.codePath(analyzed, id);   // code/<file>, read at each run
        } else {
            entry['source'] = cd['source'];
        }
        return entry;
    }

    static codeNodesLiteral(analyzed: any): string {
        const out: any = oarr();
        for (const [id, cd] of entries(toArr(analyzed['code']))) {
            out[strval(id)] = CompiledRuntimeEmit.codeNodeEntry(analyzed, strval(id), cd);
        }
        if (truthy(dig(analyzed, 'split'))) {
            return 'CODE_NODES = {}   # node id -> settings and code, filled by workflow.py from agents/';
        }
        return 'CODE_NODES = ' + PythonEmitHelpers.jsonToPython(out);
    }

    /** DecisionResult, the decision adapters (copied), DECISIONS and the routing-mode rule. */
    static decisionBlock(analyzed: any): string {
        const protocols: any = oarr();
        const decisions: any = oarr();
        for (const [did, d] of entries(toArr(analyzed['decisions'] ?? []))) {
            for (const c of values(d['decision'])) {
                protocols[strval(c['protocol'])] = true;
            }
            decisions[strval(did)] = d;
        }
        const adapterKeys = keysOf(LangGraphRuntime.ADAPTER_CLASSES);
        const known = keysOf(protocols).filter((p) => adapterKeys.includes(p));
        return 'from dataclasses import dataclass, field\nfrom functools import cached_property\n\n'
            + LangGraphRuntime.decisionAdaptersBlock(known) + '\n\n'
            + 'DECISIONS = ' + (truthy(dig(analyzed, 'split')) ? '{}   # dispatcher id -> decision routing, filled by workflow.py from agents/'
                : (isEmptyArr(decisions) ? '{}' : PythonEmitHelpers.jsonToPython(decisions))) + '\n\n\n'
            + `def _decision_router(dec: dict, provider: str):
    """The decision adapter for one compiled provider, None when it was not compiled in or has no adapter."""
    c = next((c for c in dec.get("decision", []) if c["provider"] == provider), None)
    cls = DECISION_ADAPTERS.get(c["protocol"]) if c else None
    return cls(key_env=c["key_env"], url_env=c["url_env"], url=c["url"], model=c["model"]) if cls else None


def _decision_mode(dec: dict) -> str:
    """"llm", or the decision provider this run routes with (GraphWorkflowRunner's rule): a key routes with that
    provider only (no model fallback); unset takes the first compiled provider whose key is set."""
    if dec.get("routing_mode"):
        return dec["routing_mode"]
    for c in dec.get("decision", []):
        r = _decision_router(dec, c["provider"])
        if r is not None and r.available():
            return c["provider"]
    return "llm"`;
    }

    /** _rec_start / _rec_done: run events by node id, for a target whose own runtime records its nodes (MAF, NOOA). */
    static idRecordingHelpers(): string {
        return `def _rec_start(nid: str) -> None:
    """node_start for a node NODE_META knows (an agent, code, playbook or output node)."""
    meta = NODE_META.get("node_" + str(nid))
    if meta:
        _rec_node_start(meta[0], meta[2], meta[1])


def _rec_done(nid: str, output: str, **extra) -> None:
    """node_complete for a node NODE_META knows."""
    meta = NODE_META.get("node_" + str(nid))
    if meta:
        _rec_node_complete(meta[0], meta[2], meta[1], output=output, **extra)`;
    }

    /**
     * The node output contract as plain Python (stdlib only): a node passes on text, data (a JSON object) and
     * files (by reference); the file contents travel beside the envelope, {ref: bytes}, never inside it. A 1:1
     * port of frontend/assets/js/node-envelope.js and node-output.js (and the staging of code-node.js), shared
     * by every compiled runtime: the LangGraph single file and package embed it, the other targets port it.
     */
    static handoffBlock(): string {
        return `import json
import os
import re
import tempfile
import urllib.parse

PROTOCOLS = ("mcp-resource", "node-output")
DATA_LIMIT = 262144
INPUT_ROOT = "/scratch/input"

# Sent once to a node whose instructions say to call pass_on and whose reply ended without it.
PASS_ON_REMINDER = ("You ended your turn without calling pass_on, so nothing reaches the next node. If your task "
                    "succeeded, call pass_on now with the text and data your instructions ask for, then reply with the same lines. "
                    "If it failed, reply with your STOP line instead.")
INSTRUCTION_LINE = "Only what you pass with pass_on(text, data, files) reaches the next node; your reply alone is passed as text. pass_on(forward: true) passes on everything this node received (text, data, files) unchanged."

PASS_ON_TOOL = {
    "name": "pass_on",
    "description": ("Pass this node's result to the next node. Three optional parts: text (Markdown string), "
                    "data (JSON object, at most 256 KB), files (array of {name, ref, type}: name is a relative path, "
                    "ref points to the content, type is the media type). A ref uses one of two protocols: "
                    "\\"mcp-resource://<server name, URI-encoded>/<resource uri>\\" or \\"node-output:/<path>\\" (a file this node declared)."),
    "input_schema": {
        "type": "object",
        "properties": {
            "forward": {"type": "boolean", "description": "true: pass on everything this node received (text, data and files) unchanged, as a passthrough; text or data given with it replace the received ones."},
            "text": {"type": "string", "description": "Markdown text for the next node."},
            "data": {"type": "object", "description": "JSON object (at most 256 KB serialized)."},
            "files": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string", "description": "Relative file name, e.g. \\"model.json\\"."},
                        "ref": {"type": "string", "description": "mcp-resource://<server>/<uri> or node-output:/<path>"},
                        "type": {"type": "string", "description": "Media type, e.g. application/json."},
                    },
                    "required": ["name", "ref", "type"],
                },
            },
        },
    },
}


def _json(v) -> str:
    """JSON.stringify: compact, non-ASCII kept."""
    return json.dumps(v, separators=(",", ":"), ensure_ascii=False)


def safe_name(name) -> str:
    """A sender's name as a folder name (NodeOutput.safeName). A character outside the BMP is two UTF-16 units there."""
    s = str(name or "node")
    s = "".join("__" if ord(c) > 0xFFFF else c for c in s)
    return re.sub(r"[^A-Za-z0-9._-]", "_", s)


def parse_ref(ref) -> dict:
    """A file ref as {protocol, path} (node-output) or {protocol, server, uri} (mcp-resource); {error} when it is neither."""
    s = "" if ref is None else str(ref)
    m = re.match(r"^([A-Za-z][A-Za-z0-9+.-]*):", s)
    proto = m.group(1) if m else ""
    if proto not in PROTOCOLS:
        return {"error": f'unsupported protocol "{proto}" (allowed: {", ".join(PROTOCOLS)})'}
    if proto == "node-output":
        if not s.startswith("node-output:/") or len(s) <= len("node-output:/"):
            return {"error": f'invalid node-output ref "{s}"'}
        return {"protocol": "node-output", "path": s[len("node-output:/"):]}
    rest = s[len("mcp-resource://"):]
    i = rest.find("/")
    if not s.startswith("mcp-resource://") or i <= 0 or i == len(rest) - 1:
        return {"error": f'invalid mcp-resource ref "{s}"'}
    raw = rest[:i]
    if re.search(r"%(?![0-9A-Fa-f]{2})", raw):
        return {"error": f'invalid mcp-resource ref "{s}"'}
    try:
        server = urllib.parse.unquote(raw, errors="strict")
    except UnicodeDecodeError:
        return {"error": f'invalid mcp-resource ref "{s}"'}
    return {"protocol": "mcp-resource", "server": server, "uri": rest[i + 1:]}


def _valid_name(n) -> bool:
    if not isinstance(n, str) or not n or n.startswith("/") or "\\\\" in n:
        return False
    return all(seg != "" and seg != ".." for seg in n.split("/"))


def validate(args) -> dict:
    """pass_on arguments -> {"ok": True, "envelope": ...} | {"ok": False, "error": ...}."""
    a = args if isinstance(args, dict) else {}
    env = {}
    if "forward" in a:
        if not isinstance(a["forward"], bool):
            return {"ok": False, "error": "forward must be true or false"}
        if a["forward"]:
            env["forward"] = True
    if "text" in a:
        if not isinstance(a["text"], str):
            return {"ok": False, "error": "text must be a string"}
        env["text"] = a["text"]
    if "data" in a:
        if not isinstance(a["data"], dict):
            return {"ok": False, "error": "data must be a JSON object"}
        if len(_json(a["data"])) > DATA_LIMIT:
            return {"ok": False, "error": "data is larger than 256 KB"}
        env["data"] = a["data"]
    if "files" in a:
        if not isinstance(a["files"], list):
            return {"ok": False, "error": "files must be an array of {name, ref, type}"}
        env["files"] = []
        for f in a["files"]:
            if not isinstance(f, dict):
                return {"ok": False, "error": "each file must be {name, ref, type}"}
            if not _valid_name(f.get("name")):
                return {"ok": False, "error": f'invalid name "{f.get("name")}" (relative path, no "..", no empty segment, no leading "/", no "\\\\")'}
            # staging writes \`data\` to <sender>/data.json: a file of that name would overwrite it or be overwritten.
            if f["name"] == "data.json":
                return {"ok": False, "error": 'the file name "data.json" is reserved for data (pass it as data, or rename the file)'}
            r = parse_ref(f.get("ref"))
            if "error" in r:
                return {"ok": False, "error": r["error"]}
            env["files"].append({"name": f["name"], "ref": str(f["ref"]), "type": str(f.get("type") or "")})
    return {"ok": True, "envelope": env}


def _file_type(path: str) -> str:
    if re.search(r"\\.json$", path, re.I):
        return "application/json"
    if re.search(r"\\.(md|txt)$", path, re.I):
        return "text/plain"
    return "application/octet-stream"


def _from_declared(declared) -> dict:
    """A declared result {summary, files: {path: content}, refs?: {path: ref}} as envelope parts (no contents)."""
    d = declared or {}
    refs = d.get("refs") or {}
    files = [{"name": p, "ref": refs.get(p) or f"node-output:/{p}", "type": _file_type(p)} for p in (d.get("files") or {})]
    return {"text": d.get("summary") or "", "files": files}


def _entry(f: dict) -> dict:
    """A file entry without its content: that travels beside the envelope."""
    return {k: v for k, v in f.items() if k != "content"}


def merge(declared, passed, reply) -> dict:
    """What a node passes on: its declared result merged with its last pass_on; without either, the reply as text.
    With either, the reply is never passed on (only what pass_on passes reaches the next node)."""
    if declared is None and passed is None:
        return {"text": "" if reply is None else str(reply)}
    d = _from_declared(declared)
    p = passed or {}
    env = {"text": p["text"] if p.get("text") not in (None, "") else d["text"]}
    files = p["files"] if p.get("files") else d["files"]
    env["files"] = [_entry(f) for f in files]
    if p.get("data") is not None:
        env["data"] = p["data"]
    if not env["text"]:
        del env["text"]
    if not env["files"]:
        del env["files"]
    return env


def forward(envelopes) -> dict:
    """A passthrough: everything the node received. A name received twice keeps the last sender's file; texts are
    joined, data objects merged (the later wins)."""
    got = [e for e in envelopes if e]
    env = {}
    files = {}
    for e in got:
        for f in e.get("files") or []:
            files[f["name"]] = _entry(f)
    texts = [e["text"] for e in got if isinstance(e.get("text"), str) and e["text"] != ""]
    if texts:
        env["text"] = "\\n\\n".join(texts)
    datas = [e["data"] for e in got if isinstance(e.get("data"), dict)]
    if datas:
        env["data"] = {}
        for d in datas:
            env["data"].update(d)
    if files:
        env["files"] = list(files.values())
    return env


def carries_parts(env) -> bool:
    """True when the envelope has data or files: the receiver then reads it as an explicit block."""
    return bool(env) and (env.get("data") is not None or bool(env.get("files")))


def _kb(n: int) -> str:
    return f"{n} B" if n < 1024 else f"{int(n / 1024 + 0.5)} KB"


def input_block(sender, env, sizes) -> str:
    """The receiving node's input text for one sender; sizes maps a file name to its byte size."""
    e = env or {}
    folder = f"{INPUT_ROOT}/{safe_name(sender)}"
    lines = [f'Input from node "{sender}":']
    if e.get("text"):
        lines.append(e["text"])
    if e.get("data") is not None:
        lines.append(f"data: {_json(e['data'])} (also in {folder}/data.json)")
    if e.get("files"):
        lst = ", ".join(f"{f['name']} ({f.get('type') or 'unknown'}, {_kb((sizes or {}).get(f['name'], 0))})" for f in e["files"])
        lines.append(f"files (in {folder}/): {lst}")
    return "\\n".join(lines)


def _bytes_of(v) -> bytes:
    if v is None:
        return b""
    return v.encode("utf-8") if isinstance(v, str) else bytes(v)


def is_stop(text):
    """The reply's last non-empty line when it starts with \`STOP:\`, else None (NodeEnvelope.isStop): the node failed."""
    lines = [ln.strip() for ln in str(text or "").split("\\n") if ln.strip()]
    return lines[-1] if lines and lines[-1].startswith("STOP:") else None


def write_staged(path, content: bytes) -> None:
    """Write a staged input file so that a script reading it never sees it half written: nothing when it already
    holds \`content\`, else a temp file in its folder renamed over it (two passes may stage the same sender's files
    while each other's scripts read them)."""
    folder = os.path.dirname(path) or "."
    os.makedirs(folder, exist_ok=True)
    try:
        with open(path, "rb") as fh:
            if fh.read() == content:
                return
    except OSError:
        pass
    fd, tmp = tempfile.mkstemp(dir=folder, prefix=".staging-")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(content)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def stage_for_agent(scratch, senders) -> dict:
    """Files and data.json of each sender at the virtual paths an agent's skill scripts read (/scratch/input/<sender>/...),
    as SkillRuntime._stage_inputs takes them (it remaps /scratch to its own scratch dir, so \`scratch\` is not used here).
    Every value is bytes, written as is. The last sender with a name wins."""
    out = {}
    for name, env, contents in senders:
        e = env or {}
        base = f"{INPUT_ROOT}/{safe_name(name)}"
        for f in e.get("files") or []:
            out[f"{base}/{f['name']}"] = _bytes_of((contents or {}).get(f.get("ref")))
        if e.get("data") is not None:
            out[f"{base}/data.json"] = _json(e["data"]).encode("utf-8")
    return out


def stage_for_code(scratch, sender, sender_id, env, contents, taken) -> list:
    """One sender's files written under <scratch>/input/<folder>/ (no data.json); the entries a code node reads:
    {name, ref, type, path}. A sender whose name is already in \`taken\` (two senders with the same name) goes to
    <name>_<sender id>/, so neither overwrites the other."""
    files = (env or {}).get("files") or []
    folder = safe_name(sender)
    if files and sender_id is not None and folder in taken:
        folder = f"{folder}_{safe_name(str(sender_id))}"
    out = []
    for f in files:
        path = os.path.join(scratch, "input", folder, f["name"])
        write_staged(path, _bytes_of((contents or {}).get(f.get("ref"))))
        out.append({"name": f["name"], "ref": f["ref"], "type": f.get("type", ""), "path": path})
    if files:
        taken.add(folder)
    return out`;
    }

    /**
     * The browser runner's scheduling rules as plain Python (stdlib only): which nodes run, when, and how often -- a
     * port of the run loop of workflow-editor.js (executeWorkflowInBrowser) and of workflow-loops.js. Every compiled
     * runtime embeds it next to handoffBlock(); its plan is WorkflowGraphAnalyzer::flowPlan(). Deliberate differences
     * from the editor: a code node linked to itself (closing node = head) is not rearmed when it takes its exit out,
     * so it ends there; a loop head that never ran (skipped) does not hold back a child another parent feeds.
     */
    static flowBlock(): string {
        return `import threading


class Flow:
    """The editor runner's scheduling rules (workflow-editor.js executeWorkflowInBrowser, workflow-loops.js).

    A node is ready when every parent is done (the link closing a loop is not waited for) and a loop head parent
    routed to it. finish() returns the ids that become ready, each once per arming; a loop's nodes are armed again
    after its closing node passes. One lock guards all state: nodes may finish on several threads at once.
    """

    _DONE = ("passed", "failed", "skipped")

    def __init__(self, plan):
        """plan: {start, nodes, loops, closing}, as WorkflowGraphAnalyzer::flowPlan() bakes it."""
        self.nodes = plan.get("nodes") or {}
        self.start_ids = [s for s in plan.get("start") or [] if s in self.nodes]
        self.closing = set(plan.get("closing") or [])
        self.loops = list(plan.get("loops") or [])
        self.heads = {lp["head"]: lp for lp in self.loops}
        self._lock = threading.Lock()
        self._state = {nid: "waiting" for nid in self.nodes}   # waiting | running | passed | failed | skipped
        self._routed = {}      # node id -> the children its last pass routed to
        self._envelopes = {}   # node id -> what its last pass passed on (None when it failed)
        self._runs = {}        # loop head id -> its passes begun this run
        self._progress = {}    # loop head id -> its last pass's progress, when that pass went into the loop
        self._failed = []      # (node id, error), in finish order

    @staticmethod
    def limit_error(head_name, n, exit):
        """The editor's text when a loop head reaches its Max loop runs (workflow-loops.js limitError)."""
        return (f'Loop stopped: "{head_name}" ran {n} times, its Max loop runs. '
                + f'A loop ends when its code node takes the exit out of it (here {exit}), or, for a node that loops on itself, '
                + "on the first pass with no output. Check why it did not end (the last pass's input and output are in the node's window), "
                + "or raise Max loop runs in the node's Settings if the work really needs more passes.")

    def start(self):
        """The Start node ids: the first nodes to run."""
        with self._lock:
            out = [s for s in self.start_ids if self._state[s] == "waiting"]
            for s in out:
                self._state[s] = "running"
            return out

    def begin(self, nid):
        """Count a loop head's pass; past its Max loop runs return the limit error instead: the node must not run,
        and the caller finishes it with ok=False and that error. None for any other node."""
        with self._lock:
            head = self.heads.get(nid)
            if head is None:
                return None
            n, runs = self._max(nid), self._runs.get(nid, 0)
            if runs >= n:
                return self.limit_error(self.nodes[nid]["name"], n, head["exit_out"])
            self._runs[nid] = runs + 1
            return None

    def finish(self, nid, *, ok, chosen=None, envelope=None, error=""):
        """Record a pass of nid and return the ids that become ready. chosen: the children on the exit taken or the
        dispatcher's choice (unchosen ones, and what only they feed, are skipped), None for all children. A failed
        node skips everything after it and the run fails."""
        with self._lock:
            if self._state.get(nid) != "running":
                return []   # not released (or already finished): a caller bug, nothing becomes ready
            node = self.nodes[nid]
            kids = node["children"]
            self._state[nid] = "passed" if ok else "failed"
            self._envelopes[nid] = envelope if ok else None
            self._progress[nid] = None
            if not ok:
                self._routed[nid] = set()
                self._failed.append((nid, error))
                self._stop_after(nid)
                return self._release()
            routed = set(kids) if chosen is None else {str(c) for c in chosen}
            self._routed[nid] = routed
            head = self.heads.get(nid)
            if head is not None and routed and routed <= set(head["members"]):
                # Into the loop: nothing is skipped, the exit out still waits (WorkflowLoops.skipsNothing).
                self._progress[nid] = self._pass_progress((envelope or {}).get("data"), self._runs.get(nid, 0))
            else:
                self._skip({c for c in kids if c not in routed}, nid)
            loop = next((lp for lp in self.loops if lp["from"] == nid), None)
            # The loop runs again (WorkflowLoops.rearm), except a node linked to itself that took its exit out.
            if loop is not None and (loop["from"] != loop["head"] or loop["head"] in routed):
                for m in loop["members"]:
                    if self._state.get(m) != "running":
                        self._state[m] = "waiting"
            return self._release()

    def envelope_of(self, nid):
        """What nid's last pass passed on, or None."""
        with self._lock:
            return self._envelopes.get(nid)

    def loop_value(self, nid):
        """LOOP for loop head nid: what its loop's closing node last passed on; None on the first pass and for any
        other node."""
        with self._lock:
            head = self.heads.get(nid)
            return None if head is None else self._envelopes.get(head["from"])

    def reached_parents(self, nid):
        """nid's parents that passed, the loop link's sender left out (it arrives as LOOP)."""
        with self._lock:
            return [p for p in self.nodes[nid]["parents"]
                    if f"{p}>{nid}" not in self.closing and self._state.get(p) == "passed"]

    def skipped(self):
        """The ids skipped so far (an exit or a choice not taken, or a failure before them)."""
        with self._lock:
            return [nid for nid, st in self._state.items() if st == "skipped"]

    def failed(self):
        """[(node id, error)] of the failed passes: the run failed when it is not empty."""
        with self._lock:
            return list(self._failed)

    def progress(self, nid):
        """{pass, position, count, label} when nid's last pass went into its loop, else None."""
        with self._lock:
            return self._progress.get(nid)

    def waiting(self):
        """The ids still armed and never released: when the run ends with some, it did not finish (runSucceeded)."""
        with self._lock:
            return [nid for nid, st in self._state.items() if st == "waiting"]

    def guard_limit(self):
        """Safety cap on scheduling rounds, as the editor's maxRounds: 100 + each head's Max loop runs x its loop's
        size (WorkflowLoops.guardLimit). A compiled program uses it as LangGraph's recursion_limit (supersteps)."""
        return 100 + sum(self._max(h) * len(lp["members"]) for h, lp in self.heads.items())

    def _max(self, nid):
        return int(self.nodes[nid].get("max_loop_runs") or 200)

    @staticmethod
    def _pass_progress(data, n):
        # WorkflowLoops.progress: position (from 0) and count from the pass's data, else the pass number alone.
        d = data if isinstance(data, dict) else {}
        pos, cnt, label = d.get("position"), d.get("count"), d.get("label")

        def whole(v):
            return isinstance(v, (int, float)) and not isinstance(v, bool) and float(v).is_integer()
        known = whole(pos) and whole(cnt) and 0 <= pos < cnt
        return {"pass": n, "position": int(pos) + 1 if known else None, "count": int(cnt) if known else None,
                "label": " ".join(label.split())[:80] if isinstance(label, str) else ""}

    def _ready(self, nid):
        for p in self.nodes[nid]["parents"]:
            if f"{p}>{nid}" in self.closing:
                continue
            st = self._state.get(p)
            if st not in self._DONE:
                return False
            if st == "passed" and p in self.heads and nid not in self._routed.get(p, ()):
                return False   # a loop head's child waits for the head to choose it
        return True

    def _release(self):
        out = [nid for nid, st in self._state.items() if st == "waiting" and self._ready(nid)]
        for nid in out:
            self._state[nid] = "running"
        return out

    def _skip(self, unchosen, frm):
        # The editor's _wfSkipSet: the unchosen children, then every node all of whose parents this call skipped
        # (loop links left out; nodes skipped by an earlier call do not count); a node another live parent feeds runs.
        dead, grew = set(), True
        while grew:
            grew = False
            for nid, node in self.nodes.items():
                if nid in dead:
                    continue
                ups = [p for p in node["parents"] if f"{p}>{nid}" not in self.closing]
                if ups and all(p in dead or (p == frm and nid in unchosen) for p in ups):
                    dead.add(nid)
                    grew = True
        for nid in dead:
            if self._state[nid] == "waiting":
                self._state[nid] = "skipped"

    def _stop_after(self, nid):
        # The editor's _wfStopAfter: everything reachable from a failed node, not yet run, is skipped.
        seen, todo = {nid}, list(self.nodes[nid]["children"])
        while todo:
            s = todo.pop()
            if s in seen:
                continue
            seen.add(s)
            todo += self.nodes[s]["children"]
            if self._state[s] == "waiting":
                self._state[s] = "skipped"`;
    }
}
